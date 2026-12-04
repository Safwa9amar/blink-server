// Shared by the staff console route (routes/app-preferences/admin.ts) and the
// staff MCP tools: reads and the write cores for app text drafts and releases.
// Each core returns an outcome instead of an HTTP response so both callers map
// it their own way; the writes (and cache invalidation) are identical.
import {
  APP_TEXT_LANGS,
  pendingChanges,
  textProblem,
  type AppTextEntry,
  type AppTextLang,
  type CatalogRow,
  type OverrideRow,
  type TextProblem,
} from "./app-text";
import { invalidateLiveText, readLiveRelease } from "./app-text-live";
import { supabaseAdmin } from "./supabase";

export const CATALOG_COLS = "key, en, ar, fr, ch, removed_at";
export const OVERRIDE_COLS = "key, lang, value, base_value, updated_at, updated_by";
const PAGE = 1000; // PostgREST caps a response at 1000 rows

export async function readAll<T>(table: string, cols: string, order: string[]): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    let q = supabaseAdmin.from(table).select(cols);
    for (const o of order) q = q.order(o);
    const { data, error } = await q.range(from, from + PAGE - 1);
    if (error) throw new Error(`[app-text] ${table} read failed: ${error.message}`);
    out.push(...((data ?? []) as T[]));
    if ((data ?? []).length < PAGE) return out;
  }
}

export const readCatalog = () => readAll<CatalogRow>("app_text_catalog", CATALOG_COLS, ["key"]);
export const readOverrides = () => readAll<OverrideRow>("app_text_overrides", OVERRIDE_COLS, ["key", "lang"]);

export async function namesById(ids: (string | null)[]) {
  const unique = [...new Set(ids.filter((i): i is string => !!i))];
  const map = new Map<string, string | null>();
  if (!unique.length) return map;
  const { data } = await supabaseAdmin.from("users").select("id, first_name, last_name").in("id", unique);
  for (const u of data ?? []) {
    map.set(u.id as string, [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || null);
  }
  return map;
}

export const textId = (key: string, lang: string) => `${lang}\n${key}`;
export const byId = (rows: OverrideRow[]) => new Map(rows.map((o) => [textId(o.key, o.lang), o]));
export const liveById = (entries: AppTextEntry[]) => new Map(entries.map((e) => [textId(e.key, e.lang), e.value]));

export function rowView(
  row: CatalogRow,
  drafts: Map<string, OverrideRow>,
  live: Map<string, string>,
  names: Map<string, string | null>
) {
  const cellFor = (lang: AppTextLang) => {
    const draft = drafts.get(textId(row.key, lang)) ?? null;
    const liveValue = live.get(textId(row.key, lang)) ?? null;
    return {
      built_in: row[lang],
      draft: draft && {
        value: draft.value,
        base_value: draft.base_value,
        updated_at: draft.updated_at,
        updated_by: draft.updated_by ? names.get(draft.updated_by) ?? null : null,
      },
      live: liveValue,
      unpublished: !row.removed_at && (draft?.value ?? null) !== liveValue,
      built_in_changed: !!draft && draft.base_value !== row[lang],
    };
  };
  return {
    key: row.key,
    removed: !!row.removed_at,
    langs: { en: cellFor("en"), ar: cellFor("ar"), fr: cellFor("fr"), ch: cellFor("ch") },
  };
}

export async function findRow(key: string): Promise<CatalogRow | undefined> {
  const { data, error } = await supabaseAdmin.from("app_text_catalog").select(CATALOG_COLS).eq("key", key).maybeSingle();
  if (error) throw new Error(`[app-text] catalog read failed: ${error.message}`);
  return (data as CatalogRow | null) ?? undefined;
}

/** The draft of one key + language, null when there is none. */
export async function findDraft(key: string, lang: AppTextLang): Promise<OverrideRow | null> {
  const { data, error } = await supabaseAdmin
    .from("app_text_overrides")
    .select(OVERRIDE_COLS)
    .eq("key", key)
    .eq("lang", lang)
    .maybeSingle();
  if (error) throw new Error(`[app-text] overrides read failed: ${error.message}`);
  return (data as OverrideRow | null) ?? null;
}

export async function loadPending() {
  const [catalog, overrides, live] = await Promise.all([readCatalog(), readOverrides(), readLiveRelease()]);
  return { live, changes: pendingChanges(new Map(catalog.map((r) => [r.key, r])), overrides, live.entries), catalog, overrides };
}

// ─── Drafts ──────────────────────────────────────────────────────────

export type SaveDraftOutcome =
  | { kind: "ok"; row: CatalogRow }
  | { kind: "stale"; row: CatalogRow }
  | { kind: "not_found" }
  | { kind: "invalid"; problem: TextProblem };

/** Create/update/clear one draft. `expectedUpdatedAt` null = "I believe there is no draft yet". */
export async function saveAppTextDraft(input: {
  key: string;
  lang: AppTextLang;
  value: string;
  expectedUpdatedAt: string | null;
  actorId: string;
}): Promise<SaveDraftOutcome> {
  const { key, lang, value, expectedUpdatedAt, actorId } = input;
  const row = await findRow(key);
  if (!row) return { kind: "not_found" };
  const problem = textProblem(row, lang, value);
  if (problem) return { kind: "invalid", problem };
  const builtIn = row[lang] as string;
  const stale = (): SaveDraftOutcome => ({ kind: "stale", row });
  const ok = (): SaveDraftOutcome => ({ kind: "ok", row });

  if (value === builtIn) {
    // Back to the built-in text: no override needed.
    if (expectedUpdatedAt === null) return (await findDraft(key, lang)) ? stale() : ok();
    const { data, error } = await supabaseAdmin
      .from("app_text_overrides")
      .delete()
      .eq("key", key)
      .eq("lang", lang)
      .eq("updated_at", expectedUpdatedAt)
      .select("key");
    if (error) throw new Error(`[app-text] reset failed: ${error.message}`);
    return data?.length ? ok() : stale();
  }

  if (expectedUpdatedAt === null) {
    const { error } = await supabaseAdmin
      .from("app_text_overrides")
      .insert({ key, lang, value, base_value: builtIn, updated_by: actorId });
    if (error?.code === "23505") return stale();
    if (error) throw new Error(`[app-text] save failed: ${error.message}`);
    return ok();
  }

  const { data, error } = await supabaseAdmin
    .from("app_text_overrides")
    .update({ value, base_value: builtIn, updated_by: actorId })
    .eq("key", key)
    .eq("lang", lang)
    .eq("updated_at", expectedUpdatedAt)
    .select("key");
  if (error) throw new Error(`[app-text] save failed: ${error.message}`);
  return data?.length ? ok() : stale();
}

export type ResetDraftOutcome = { kind: "ok" | "stale"; row: CatalogRow } | { kind: "not_found" };

/** Discard one draft (back to the built-in text, or to what is live once published). */
export async function resetAppTextDraft(input: {
  key: string;
  lang: AppTextLang;
  expectedUpdatedAt: string;
}): Promise<ResetDraftOutcome> {
  const row = await findRow(input.key);
  if (!row) return { kind: "not_found" };
  const { data, error } = await supabaseAdmin
    .from("app_text_overrides")
    .delete()
    .eq("key", input.key)
    .eq("lang", input.lang)
    .eq("updated_at", input.expectedUpdatedAt)
    .select("key");
  if (error) throw new Error(`[app-text] reset failed: ${error.message}`);
  return { kind: data?.length ? "ok" : "stale", row };
}

// ─── Publish / restore ───────────────────────────────────────────────

export type PublishProblem = { key: string; lang: AppTextLang; problem: TextProblem };

/** Every draft is re-checked, not only the new ones: the built-in text may have gained a placeholder. */
export function publishProblems(catalog: CatalogRow[], overrides: OverrideRow[]): PublishProblem[] {
  const rows = new Map(catalog.map((r) => [r.key, r]));
  return overrides
    .filter((o) => !rows.get(o.key)?.removed_at)
    .map((o) => ({ key: o.key, lang: o.lang, problem: textProblem(rows.get(o.key), o.lang, o.value) }))
    .filter((p): p is PublishProblem => p.problem !== null);
}

export type PublishOutcome =
  | { kind: "ok"; version: number }
  | { kind: "stale" }
  | { kind: "invalid"; problems: PublishProblem[] }
  | { kind: "nothing" };

export async function publishAppText(input: {
  expectedVersion: number;
  note: string | null;
  actorId: string;
}): Promise<PublishOutcome> {
  const { live, changes, catalog, overrides } = await loadPending();
  if (live.version !== input.expectedVersion) return { kind: "stale" };
  const problems = publishProblems(catalog, overrides);
  if (problems.length) return { kind: "invalid", problems };
  if (!changes.length) return { kind: "nothing" };

  const { data, error } = await supabaseAdmin.rpc("app_text_publish", {
    p_expected_version: input.expectedVersion,
    p_note: input.note || null,
    p_actor: input.actorId,
  });
  if (error?.message.includes("app_text_stale")) return { kind: "stale" };
  if (error) throw new Error(`[app-text] publish failed: ${error.message}`);
  invalidateLiveText();
  return { kind: "ok", version: data as number };
}

export type RestoreOutcome = { kind: "ok"; version: number } | { kind: "stale" } | { kind: "not_found" };

export async function restoreAppTextRelease(input: {
  version: number;
  expectedVersion: number;
  actorId: string;
}): Promise<RestoreOutcome> {
  const { data, error } = await supabaseAdmin.rpc("app_text_restore", {
    p_version: input.version,
    p_expected_version: input.expectedVersion,
    p_actor: input.actorId,
  });
  if (error?.message.includes("app_text_stale")) return { kind: "stale" };
  if (error?.message.includes("app_text_release_not_found")) return { kind: "not_found" };
  if (error) throw new Error(`[app-text] restore failed: ${error.message}`);
  invalidateLiveText();
  return { kind: "ok", version: data as number };
}

export { APP_TEXT_LANGS };
