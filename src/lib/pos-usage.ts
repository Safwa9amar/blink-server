// Blink POS usage statistics: pure rules (validation window, key shape, mapping of the report). Routes: routes/pos/usage.ts, routes/pos-usage/admin.ts.
export const USAGE_MAX_EVENTS = 500;
export const USAGE_MAX_AGE_DAYS = 7;
export const USAGE_KEY_RE = /^[a-z0-9/_\-.:[\]]{1,80}$/;
export const USAGE_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const USAGE_REPORT_DEFAULT_DAYS = 30;
export const USAGE_REPORT_MAX_DAYS = 366;

export type UsageEvent = { kind: "page" | "feature"; key: string; day: string; count: number };

const DAY_MS = 86_400_000;
/** "YYYY-MM-DD" as UTC midnight ms, or null when it is not a real calendar day. */
export function dayMs(day: string): number | null {
  if (!USAGE_DAY_RE.test(day)) return null;
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== day ? null : ms;
}
export const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Events whose day is within [today - 7 days, today + 1 day] (UTC today; the +1 absorbs time zones); the rest are dropped. */
export function keepRecent(events: UsageEvent[], now: number = Date.now()): UsageEvent[] {
  const today = dayMs(isoDay(now))!;
  return events.filter((e) => {
    const d = dayMs(e.day);
    return d !== null && d >= today - USAGE_MAX_AGE_DAYS * DAY_MS && d <= today + DAY_MS;
  });
}

/** Missing table / function (migration not applied yet): the endpoint answers "nothing recorded", not an error. */
export const isUsageMissing = (err: { code?: string | null; message?: string | null } | null | undefined): boolean =>
  !!err && (["42P01", "42883", "PGRST202", "PGRST205"].includes(err.code ?? "") || /(pos_usage_(daily|add|report)).*(does not exist|schema cache)/i.test(err.message ?? ""));

/** The report range: default the last 30 days ending `today`; from > to swaps; clamped to 366 days. Null when a date is invalid. */
export function resolveRange(from: string | undefined, to: string | undefined, today: string): { from: string; to: string } | null {
  const t = to ? dayMs(to) : dayMs(today);
  if (t === null) return null;
  let f = from ? dayMs(from) : t - (USAGE_REPORT_DEFAULT_DAYS - 1) * DAY_MS;
  if (f === null) return null;
  let tt = t;
  if (f > tt) [f, tt] = [tt, f];
  if ((tt - f) / DAY_MS + 1 > USAGE_REPORT_MAX_DAYS) f = tt - (USAGE_REPORT_MAX_DAYS - 1) * DAY_MS;
  return { from: isoDay(f), to: isoDay(tt) };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);
const rows = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);

/** The jsonb of pos_usage_report as the API response (defensive: every missing part becomes empty / 0). */
export function toUsageReport(raw: unknown, range: { from: string; to: string }) {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const t = (r.totals && typeof r.totals === "object" ? r.totals : {}) as Record<string, unknown>;
  const ranked = (v: unknown, k: string) => rows(v).map((x) => ({ [k]: String(x[k] ?? ""), count: num(x.count), stores: num(x.stores) }));
  return {
    range,
    totals: { page_views: num(t.page_views), feature_uses: num(t.feature_uses), active_stores: num(t.active_stores), active_days: num(t.active_days) },
    pages: ranked(r.pages, "key") as { key: string; count: number; stores: number }[],
    features: ranked(r.features, "key") as { key: string; count: number; stores: number }[],
    daily: rows(r.daily).map((x) => ({ day: String(x.day ?? ""), page_views: num(x.page_views), feature_uses: num(x.feature_uses), active_stores: num(x.active_stores) })),
    stores: rows(r.stores).map((x) => ({
      store_id: String(x.store_id ?? ""),
      name: String(x.name ?? ""),
      page_views: num(x.page_views),
      feature_uses: num(x.feature_uses),
      last_day: x.last_day ? String(x.last_day) : null,
    })),
    operations: ranked(r.operations, "kind") as { kind: string; count: number; stores: number }[],
  };
}
