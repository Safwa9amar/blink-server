// Staff console for the app's text (tag admin-app-preferences → excluded from
// the mobile client by orval). super_admin only: this text includes prices, PIN
// and legal wording. Rules: src/lib/app-text.ts.
import {
  APP_TEXT_LANGS,
  isMissing,
  pendingChanges,
  textProblem,
  type AppTextEntry,
  type AppTextLang,
  type CatalogRow,
  type OverrideRow,
} from "../../lib/app-text";
import { searchTexts } from "../../lib/app-text-search";
import { invalidateLiveText, readLiveRelease } from "../../lib/app-text-live";
import { supabaseAdmin } from "../../lib/supabase";
import { requireStaffRole } from "../../middleware/staff-roles";
import { bearer, createRoute, ErrorSchema, errorResponses, json, router } from "../../openapi";
import {
  AppTextChangesResponse,
  AppTextInvalid,
  AppTextPublishInvalid,
  AppTextReleaseResponse,
  AppTextRowResponse,
  AppTextStale,
  AppTextVersionParam,
  ListAppTextQuery,
  ListAppTextReleasesQuery,
  ListAppTextReleasesResponse,
  ListAppTextResponse,
  PublishAppTextBody,
  ResetAppTextBody,
  RestoreAppTextBody,
  SaveAppTextBody,
} from "../../validators/app-preferences";

const app = router();

const staffOnly = requireStaffRole(); // super_admin

const common = { tags: ["admin-app-preferences"], security: bearer, middleware: staffOnly };

const CATALOG_COLS = "key, en, ar, fr, ch, removed_at";
const OVERRIDE_COLS = "key, lang, value, base_value, updated_at, updated_by";
const PAGE = 1000; // PostgREST caps a response at 1000 rows

async function readAll<T>(table: string, cols: string, order: string[]): Promise<T[]> {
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

const readCatalog = () => readAll<CatalogRow>("app_text_catalog", CATALOG_COLS, ["key"]);

/** The list is read page by page while scrolling and on every search; the catalog
 *  only changes when i18n:catalog runs, so the list may serve a copy up to a minute
 *  old. Saves and publishes always read it fresh. */
const CATALOG_TTL_MS = 60_000;
let catalogCache: { value: Promise<CatalogRow[]>; expires: number } | null = null;
function listCatalog(): Promise<CatalogRow[]> {
  if (catalogCache && Date.now() < catalogCache.expires) return catalogCache.value;
  const entry = { value: readCatalog(), expires: Date.now() + CATALOG_TTL_MS };
  catalogCache = entry;
  entry.value.catch(() => {
    if (catalogCache === entry) catalogCache = null;
  });
  return entry.value;
}
const readOverrides = () => readAll<OverrideRow>("app_text_overrides", OVERRIDE_COLS, ["key", "lang"]);

async function namesById(ids: (string | null)[]) {
  const unique = [...new Set(ids.filter((i): i is string => !!i))];
  const map = new Map<string, string | null>();
  if (!unique.length) return map;
  const { data } = await supabaseAdmin.from("users").select("id, first_name, last_name").in("id", unique);
  for (const u of data ?? []) {
    map.set(u.id as string, [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || null);
  }
  return map;
}

const id = (key: string, lang: string) => `${lang}\n${key}`;

function rowView(
  row: CatalogRow,
  drafts: Map<string, OverrideRow>,
  live: Map<string, string>,
  names: Map<string, string | null>
) {
  const cellFor = (lang: AppTextLang) => {
    const draft = drafts.get(id(row.key, lang)) ?? null;
    const liveValue = live.get(id(row.key, lang)) ?? null;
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

const byId = (rows: OverrideRow[]) => new Map(rows.map((o) => [id(o.key, o.lang), o]));
const liveById = (entries: AppTextEntry[]) => new Map(entries.map((e) => [id(e.key, e.lang), e.value]));

async function findRow(key: string): Promise<CatalogRow | undefined> {
  const { data, error } = await supabaseAdmin.from("app_text_catalog").select(CATALOG_COLS).eq("key", key).maybeSingle();
  if (error) throw new Error(`[app-text] catalog read failed: ${error.message}`);
  return (data as CatalogRow | null) ?? undefined;
}

async function currentRow(row: CatalogRow) {
  const { data, error } = await supabaseAdmin.from("app_text_overrides").select(OVERRIDE_COLS).eq("key", row.key);
  if (error) throw new Error(`[app-text] overrides read failed: ${error.message}`);
  const drafts = (data ?? []) as OverrideRow[];
  const live = await readLiveRelease();
  return rowView(row, byId(drafts), liveById(live.entries), await namesById(drafts.map((d) => d.updated_by)));
}

// ─── GET /app-preferences/admin/translations ─────────────────────────
app.openapi(
  createRoute({
    ...common,
    method: "get",
    path: "/admin/translations",
    operationId: "listAppTextAdmin",
    request: { query: ListAppTextQuery },
    responses: {
      200: json(ListAppTextResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
    },
  }),
  async (c) => {
    const q = c.req.valid("query");
    const [catalog, overrides, live] = await Promise.all([listCatalog(), readOverrides(), readLiveRelease()]);
    const drafts = byId(overrides);
    const liveMap = liveById(live.entries);
    const names = await namesById(overrides.map((o) => o.updated_by));
    const touched = new Set([...overrides, ...live.entries].map((e) => e.key));
    const scope = catalog.filter(
      (row) => (!row.removed_at || touched.has(row.key)) && (!q.section || row.key.split(".")[0] === q.section)
    );
    const { items: matches, fuzzy } = searchTexts(
      scope.map((row) => ({
        item: row,
        key: row.key,
        texts: APP_TEXT_LANGS.flatMap((l) => [row[l] ?? "", drafts.get(id(row.key, l))?.value ?? ""]).filter(Boolean),
      })),
      q.search
    );

    const views = matches
      .map((row) => ({ row, view: touched.has(row.key) || q.status === "all" || q.status === "missing" ? rowView(row, drafts, liveMap, names) : null }))
      .filter(({ row, view }) => {
        if (q.status === "all") return true;
        if (q.status === "missing") return isMissing(row);
        if (!view) return false;
        const cells = Object.values(view.langs);
        if (q.status === "changed") return cells.some((x) => x.draft || x.live !== null);
        if (q.status === "unpublished") return cells.some((x) => x.unpublished);
        return cells.some((x) => x.built_in_changed);
      })
      .map(({ view }) => view!);

    const from = (q.page - 1) * q.limit;
    const catalogMap = new Map(catalog.map((r) => [r.key, r]));
    return c.json(
      {
        rows: views.slice(from, from + q.limit),
        sections: [...new Set(catalog.filter((r) => !r.removed_at).map((r) => r.key.split(".")[0]))].sort(),
        live_version: live.version,
        fuzzy,
        unpublished_count: pendingChanges(catalogMap, overrides, live.entries).length,
        pagination: { page: q.page, limit: q.limit, total: views.length },
      },
      200
    );
  }
);

// ─── PUT /app-preferences/admin/translations ─────────────────────────
app.openapi(
  createRoute({
    ...common,
    method: "put",
    path: "/admin/translations",
    operationId: "saveAppTextAdmin",
    request: { body: { ...json(SaveAppTextBody), required: true } },
    responses: {
      200: json(AppTextRowResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
      409: json(AppTextStale, "Someone changed it since you loaded it"),
      422: json(AppTextInvalid, "The text breaks a rule"),
    },
  }),
  async (c) => {
    const { key, lang, value, expected_updated_at } = c.req.valid("json");
    const staff = c.get("user");
    const row = await findRow(key);
    if (!row) return c.json({ error: "Unknown text" }, 404);
    const problem = textProblem(row, lang, value);
    if (problem) return c.json({ error: "Invalid text", code: "invalid" as const, problem }, 422);
    const builtIn = row[lang] as string;
    const stale = async () =>
      c.json({ error: "Changed by someone else", code: "stale" as const, row: await currentRow(row) }, 409);

    if (value === builtIn) {
      // Back to the built-in text: no override needed.
      if (expected_updated_at === null) {
        const now = await currentRow(row);
        return now.langs[lang].draft ? stale() : c.json({ row: now }, 200);
      }
      const { data, error } = await supabaseAdmin
        .from("app_text_overrides")
        .delete()
        .eq("key", key)
        .eq("lang", lang)
        .eq("updated_at", expected_updated_at)
        .select("key");
      if (error) throw new Error(`[app-text] reset failed: ${error.message}`);
      return data?.length ? c.json({ row: await currentRow(row) }, 200) : stale();
    }

    if (expected_updated_at === null) {
      const { error } = await supabaseAdmin
        .from("app_text_overrides")
        .insert({ key, lang, value, base_value: builtIn, updated_by: staff.id });
      if (error?.code === "23505") return stale();
      if (error) throw new Error(`[app-text] save failed: ${error.message}`);
      return c.json({ row: await currentRow(row) }, 200);
    }

    const { data, error } = await supabaseAdmin
      .from("app_text_overrides")
      .update({ value, base_value: builtIn, updated_by: staff.id })
      .eq("key", key)
      .eq("lang", lang)
      .eq("updated_at", expected_updated_at)
      .select("key");
    if (error) throw new Error(`[app-text] save failed: ${error.message}`);
    return data?.length ? c.json({ row: await currentRow(row) }, 200) : stale();
  }
);

// ─── DELETE /app-preferences/admin/translations ──────────────────────
app.openapi(
  createRoute({
    ...common,
    method: "delete",
    path: "/admin/translations",
    operationId: "resetAppTextAdmin",
    request: { body: { ...json(ResetAppTextBody), required: true } },
    responses: {
      200: json(AppTextRowResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
      409: json(AppTextStale, "Someone changed it since you loaded it"),
    },
  }),
  async (c) => {
    const { key, lang, expected_updated_at } = c.req.valid("json");
    const row = await findRow(key);
    if (!row) return c.json({ error: "Unknown text" }, 404);
    const { data, error } = await supabaseAdmin
      .from("app_text_overrides")
      .delete()
      .eq("key", key)
      .eq("lang", lang)
      .eq("updated_at", expected_updated_at)
      .select("key");
    if (error) throw new Error(`[app-text] reset failed: ${error.message}`);
    const now = await currentRow(row);
    if (!data?.length) return c.json({ error: "Changed by someone else", code: "stale" as const, row: now }, 409);
    return c.json({ row: now }, 200);
  }
);

// ─── GET /app-preferences/admin/changes ──────────────────────────────
async function loadPending() {
  const [catalog, overrides, live] = await Promise.all([readCatalog(), readOverrides(), readLiveRelease()]);
  return { live, changes: pendingChanges(new Map(catalog.map((r) => [r.key, r])), overrides, live.entries), catalog, overrides };
}

app.openapi(
  createRoute({
    ...common,
    method: "get",
    path: "/admin/changes",
    operationId: "listAppTextChangesAdmin",
    responses: { 200: json(AppTextChangesResponse), 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { live, changes } = await loadPending();
    return c.json({ live_version: live.version, changes }, 200);
  }
);

// ─── Releases ────────────────────────────────────────────────────────
type ReleaseRow = {
  version: number;
  entries: AppTextEntry[];
  note: string | null;
  restored_from: number | null;
  published_by: string | null;
  published_at: string;
};
const RELEASE_COLS = "version, entries, note, restored_from, published_by, published_at";

const releaseView = (r: ReleaseRow, names: Map<string, string | null>) => ({
  version: r.version,
  note: r.note,
  restored_from: r.restored_from,
  published_at: r.published_at,
  published_by: r.published_by ? names.get(r.published_by) ?? null : null,
  entry_count: r.entries.length,
});

async function releaseByVersion(version: number) {
  const { data, error } = await supabaseAdmin.from("app_text_releases").select(RELEASE_COLS).eq("version", version).single();
  if (error) throw new Error(`[app-text] release read failed: ${error.message}`);
  const r = data as ReleaseRow;
  return releaseView(r, await namesById([r.published_by]));
}

const STALE = { error: "Another release was published meanwhile", code: "stale" };

app.openapi(
  createRoute({
    ...common,
    method: "post",
    path: "/admin/publish",
    operationId: "publishAppTextAdmin",
    request: { body: { ...json(PublishAppTextBody), required: true } },
    responses: {
      200: json(AppTextReleaseResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      409: errorResponses[409],
      422: json(AppTextPublishInvalid, "Some texts break a rule"),
    },
  }),
  async (c) => {
    const { expected_version, note } = c.req.valid("json");
    const { live, changes, catalog, overrides } = await loadPending();
    if (live.version !== expected_version) return c.json(STALE, 409);

    // Every draft is re-checked, not only the new ones: the built-in text may
    // have gained a placeholder since a text went live.
    const rows = new Map(catalog.map((r) => [r.key, r]));
    const problems = overrides
      .filter((o) => !rows.get(o.key)?.removed_at)
      .map((o) => ({ key: o.key, lang: o.lang, problem: textProblem(rows.get(o.key), o.lang, o.value) }))
      .filter((p): p is typeof p & { problem: NonNullable<typeof p.problem> } => p.problem !== null);
    if (problems.length) return c.json({ error: "Some texts need fixing", code: "invalid" as const, problems }, 422);
    if (!changes.length) return c.json({ error: "Nothing to publish", code: "nothing_to_publish" }, 400);

    const { data, error } = await supabaseAdmin.rpc("app_text_publish", {
      p_expected_version: expected_version,
      p_note: note || null,
      p_actor: c.get("user").id,
    });
    if (error?.message.includes("app_text_stale")) return c.json(STALE, 409);
    if (error) throw new Error(`[app-text] publish failed: ${error.message}`);
    invalidateLiveText();
    return c.json({ release: await releaseByVersion(data as number) }, 200);
  }
);

app.openapi(
  createRoute({
    ...common,
    method: "get",
    path: "/admin/releases",
    operationId: "listAppTextReleasesAdmin",
    request: { query: ListAppTextReleasesQuery },
    responses: {
      200: json(ListAppTextReleasesResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
    },
  }),
  async (c) => {
    const { page, limit } = c.req.valid("query");
    const from = (page - 1) * limit;
    const [list, live] = await Promise.all([
      supabaseAdmin
        .from("app_text_releases")
        .select(RELEASE_COLS, { count: "exact" })
        .order("version", { ascending: false })
        .range(from, from + limit - 1),
      readLiveRelease(),
    ]);
    if (list.error) throw new Error(`[app-text] releases read failed: ${list.error.message}`);
    const rows = (list.data ?? []) as ReleaseRow[];
    const names = await namesById(rows.map((r) => r.published_by));
    return c.json(
      {
        releases: rows.map((r) => releaseView(r, names)),
        live_version: live.version,
        pagination: { page, limit, total: list.count ?? 0 },
      },
      200
    );
  }
);

app.openapi(
  createRoute({
    ...common,
    method: "post",
    path: "/admin/releases/{version}/restore",
    operationId: "restoreAppTextAdmin",
    request: { params: AppTextVersionParam, body: { ...json(RestoreAppTextBody), required: true } },
    responses: {
      200: json(AppTextReleaseResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: json(ErrorSchema, "No such release"),
      409: errorResponses[409],
    },
  }),
  async (c) => {
    const { version } = c.req.valid("param");
    const { data, error } = await supabaseAdmin.rpc("app_text_restore", {
      p_version: version,
      p_expected_version: c.req.valid("json").expected_version,
      p_actor: c.get("user").id,
    });
    if (error?.message.includes("app_text_stale")) return c.json(STALE, 409);
    if (error?.message.includes("app_text_release_not_found")) return c.json({ error: "Release not found" }, 404);
    if (error) throw new Error(`[app-text] restore failed: ${error.message}`);
    invalidateLiveText();
    return c.json({ release: await releaseByVersion(data as number) }, 200);
  }
);

export default app;
