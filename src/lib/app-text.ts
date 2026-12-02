// Rules for app text edited from the dashboard (App preferences). Pure, so the
// routes, the catalog script and the tests share them.
// Spec: blink/docs/superpowers/specs/2026-12-02-app-preferences-translations-design.md

export const APP_TEXT_LANGS = ["en", "ar", "fr", "ch"] as const;
export type AppTextLang = (typeof APP_TEXT_LANGS)[number];

export const APP_TEXT_MAX = 2000;

export type AppTextEntry = { key: string; lang: AppTextLang; value: string; base_value: string };

export type CatalogRow = { key: string; removed_at: string | null } & Record<AppTextLang, string | null>;

export type OverrideRow = AppTextEntry & { updated_at: string; updated_by: string | null };

export type TextProblem = {
  code: "unknown_key" | "removed_key" | "no_built_in" | "blank" | "too_long" | "nesting" | "placeholders";
  missing?: string[];
  extra?: string[];
};

/** Names used in `{{…}}`, without any format ("{{n, number}}" → "n"), sorted and unique. */
export function placeholders(text: string): string[] {
  const names = new Set<string>();
  for (const m of text.matchAll(/\{\{\s*-?\s*([^},]+?)\s*(?:,[^}]*)?\}\}/g)) names.add(m[1]);
  return [...names].sort();
}

/** Why `value` can't replace the built-in text of this key + language; null when it can. */
export function textProblem(row: CatalogRow | undefined, lang: AppTextLang, value: string): TextProblem | null {
  if (!row) return { code: "unknown_key" };
  if (row.removed_at) return { code: "removed_key" };
  const builtIn = row[lang];
  if (builtIn === null) return { code: "no_built_in" };
  if (!value.trim()) return { code: "blank" };
  if (value.length > APP_TEXT_MAX) return { code: "too_long" };
  if (value.includes("$t(")) return { code: "nesting" };
  const want = placeholders(builtIn);
  const got = placeholders(value);
  const missing = want.filter((p) => !got.includes(p));
  const extra = got.filter((p) => !want.includes(p));
  // An unclosed "{{name" would print as-is: the braces must all belong to placeholders.
  const strayBraces = /\{\{|\}\}/.test(value.replace(/\{\{[^{}]*\}\}/g, ""));
  if (missing.length || extra.length || strayBraces) return { code: "placeholders", missing, extra };
  return null;
}

/** The public payload: every language present, so the app can replace its copy whole. */
export function entriesByLang(entries: AppTextEntry[]): Record<AppTextLang, Record<string, string>> {
  const out: Record<AppTextLang, Record<string, string>> = { en: {}, ar: {}, fr: {}, ch: {} };
  for (const e of entries) out[e.lang][e.key] = e.value;
  return out;
}

const id = (key: string, lang: string) => `${lang}\n${key}`;

export type TextChange = {
  key: string;
  lang: AppTextLang;
  before: string;
  after: string;
  reset: boolean;
  built_in: string;
  problem: TextProblem | null;
};

/** What the next publish changes for users: working set vs the live release. */
export function pendingChanges(
  catalog: Map<string, CatalogRow>,
  drafts: OverrideRow[],
  live: AppTextEntry[]
): TextChange[] {
  const liveBy = new Map(live.map((e) => [id(e.key, e.lang), e.value]));
  const changes: TextChange[] = [];
  const kept = new Set<string>();
  for (const d of drafts) {
    const row = catalog.get(d.key);
    // A key no longer in the app is left out of the release: nothing to publish.
    if (!row || row.removed_at) continue;
    kept.add(id(d.key, d.lang));
    const builtIn = row[d.lang] ?? d.base_value;
    const before = liveBy.get(id(d.key, d.lang));
    if (before === d.value) continue;
    changes.push({
      key: d.key,
      lang: d.lang,
      before: before ?? builtIn,
      after: d.value,
      reset: false,
      built_in: builtIn,
      problem: textProblem(row, d.lang, d.value),
    });
  }
  for (const e of live) {
    if (kept.has(id(e.key, e.lang))) continue;
    const row = catalog.get(e.key);
    const builtIn = row?.[e.lang];
    if (!row || row.removed_at || builtIn == null) continue;
    changes.push({ key: e.key, lang: e.lang, before: e.value, after: builtIn, reset: true, built_in: builtIn, problem: null });
  }
  return changes.sort((a, b) => a.key.localeCompare(b.key) || a.lang.localeCompare(b.lang));
}

const PLURAL = /_(zero|one|two|few|many|other)$/;

/** A key some language lacks. Plural forms differ by language, so they never count. */
export function isMissing(row: CatalogRow): boolean {
  if (row.removed_at || PLURAL.test(row.key)) return false;
  return APP_TEXT_LANGS.some((l) => row[l] === null);
}

/** Nested locale JSON → { "a.b.c": "text" }. */
export function flattenLocale(node: unknown, prefix = "", out: Record<string, string> = {}): Record<string, string> {
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object") flattenLocale(v, key, out);
    else out[key] = String(v);
  }
  return out;
}

export function buildCatalog(locales: Record<AppTextLang, Record<string, string>>): Map<string, CatalogRow> {
  const rows = new Map<string, CatalogRow>();
  for (const lang of APP_TEXT_LANGS) {
    for (const [key, text] of Object.entries(locales[lang])) {
      const row = rows.get(key) ?? { key, removed_at: null, en: null, ar: null, fr: null, ch: null };
      row[lang] = text;
      rows.set(key, row);
    }
  }
  return rows;
}

export type CatalogDiff = { added: string[]; changed: string[]; removed: string[]; returned: string[]; tooManyRemoved: boolean };

/** More than this share of the live keys disappearing looks like a bad checkout, not a cleanup. */
export const MAX_REMOVED_SHARE = 0.1;

export function diffCatalog(next: Map<string, CatalogRow>, current: Map<string, CatalogRow>): CatalogDiff {
  const added: string[] = [];
  const changed: string[] = [];
  const returned: string[] = [];
  for (const [key, row] of next) {
    const old = current.get(key);
    if (!old) added.push(key);
    else if (old.removed_at) returned.push(key);
    else if (APP_TEXT_LANGS.some((l) => old[l] !== row[l])) changed.push(key);
  }
  const live = [...current.values()].filter((r) => !r.removed_at);
  const removed = live.filter((r) => !next.has(r.key)).map((r) => r.key);
  return { added, changed, removed, returned, tooManyRemoved: removed.length > live.length * MAX_REMOVED_SHARE };
}
