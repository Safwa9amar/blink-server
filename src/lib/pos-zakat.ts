// Blink POS — zakat on trade (zakat al-tijara / عروض التجارة). Pure rules, no I/O.
//
// What the POS computes, on the store's zakat date (the hawl):
//   zakatable = trade stock (valued at cost or at the till price)
//             + cash in hand / bank + Blink wallet + money customers owe (collectible)
//             + other zakatable business assets
//   net       = zakatable − debts due now (suppliers, other short-term debts)
//   due       = net × 2.5 % when net ≥ nisab (85 g of gold), else 0
// Shop fittings / equipment are never zakatable. A solar (Gregorian) year is
// 11 days longer than a lunar one, so its rate is scaled up to 2.577 %.
// The Algerian Ministry of Religious Affairs publishes the nisab each Hijri
// year: 1447 AH → 85 g × 27,000 DA (AGENOR gram price) = 2,295,000 DA.

export type ZakatCalendar = "hijri" | "gregorian";
export type ZakatValuation = "cost" | "retail";

export const NISAB_GOLD_GRAMS = 85;
export const ZAKAT_RATES: Record<ZakatCalendar, number> = { hijri: 0.025, gregorian: 0.02577 };

/** Blink's default gram price (DZD); ZAKAT_GOLD_PRICE_DZD overrides it without a release. */
export const DEFAULT_GOLD_PRICE_DZD = 27_000;
export const DEFAULT_GOLD_PRICE_SOURCE = "Ministry of Religious Affairs and Awqaf — nisab 1447 AH: 85 g × 27,000 DA = 2,295,000 DA";

export function defaultGoldPrice(env: string | undefined = process.env.ZAKAT_GOLD_PRICE_DZD): number {
  const n = Number(env);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_GOLD_PRICE_DZD;
}

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export interface ZakatInputs {
  inventory_value: number;
  cash: number;
  wallet: number;
  receivables: number;
  other_assets: number;
  debts: number;
  gold_price: number;
  calendar: ZakatCalendar;
}

export interface ZakatResult {
  zakatable_assets: number;
  net_wealth: number;
  nisab: number;
  rate: number;
  meets_nisab: boolean;
  zakat_due: number;
}

const pos = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

export function computeZakat(i: ZakatInputs): ZakatResult {
  const assets = round2(pos(i.inventory_value) + pos(i.cash) + pos(i.wallet) + pos(i.receivables) + pos(i.other_assets));
  const net = round2(Math.max(0, assets - pos(i.debts)));
  const nisab = round2(pos(i.gold_price) * NISAB_GOLD_GRAMS);
  const rate = ZAKAT_RATES[i.calendar] ?? ZAKAT_RATES.hijri;
  const meets = nisab > 0 && net >= nisab;
  return { zakatable_assets: assets, net_wealth: net, nisab, rate, meets_nisab: meets, zakat_due: meets ? round2(net * rate) : 0 };
}

// ─── Dates (YYYY-MM-DD, calendar days, no time zone) ─────────────────
const DAY = 86_400_000;
const parse = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (d: string, n: number) => fmt(parse(d) + n * DAY);
export const daysBetween = (from: string, to: string) => Math.round((parse(to) - parse(from)) / DAY);

const hijriFmt = (() => {
  try {
    return new Intl.DateTimeFormat("en-u-ca-islamic-umalqura-nu-latn", { timeZone: "UTC", day: "numeric", month: "numeric", year: "numeric" });
  } catch {
    return null;
  }
})();

/** Hijri {y, m, d} (Umm al-Qura) of a YYYY-MM-DD, or null when ICU lacks the calendar. */
export function hijriParts(d: string): { y: number; m: number; d: number } | null {
  if (!hijriFmt) return null;
  const parts = hijriFmt.formatToParts(new Date(parse(d)));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const out = { y: get("year"), m: get("month"), d: get("day") };
  return Number.isFinite(out.y) && Number.isFinite(out.m) && Number.isFinite(out.d) ? out : null;
}

/**
 * The same date one zakat year later. Hijri: the same Hijri day next year
 * (354 or 355 days; a 30th that doesn't exist falls on the month's last day);
 * Gregorian: the same day next year (29 Feb → 28 Feb).
 */
export function nextHawl(d: string, calendar: ZakatCalendar): string {
  if (calendar === "gregorian") {
    const y = +d.slice(0, 4) + 1;
    const m = +d.slice(5, 7);
    const day = Math.min(+d.slice(8, 10), new Date(Date.UTC(y, m, 0)).getUTCDate());
    return `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }
  const h = hijriParts(d);
  if (!h) return addDays(d, 354);
  let best: string | null = null;
  for (let n = 350; n <= 358; n++) {
    const c = addDays(d, n);
    const p = hijriParts(c);
    if (!p || p.y !== h.y + 1 || p.m !== h.m) continue;
    if (p.d === h.d) return c;
    if (p.d < h.d) best = c; // the month is shorter: keep its last day
  }
  return best ?? addDays(d, 354);
}

/** Today's calendar date in Algeria. */
export function todayAlgiers(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Algiers" }).format(now);
}
