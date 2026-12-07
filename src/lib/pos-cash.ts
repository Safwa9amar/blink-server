// Cash drawer sessions (routes/pos/cash). Pure: summary validation, the difference, row -> API mappers.
// The summary is what the till computed; the server stores it as sent after checking it is well formed.

export const CASH_REASONS = ["change", "supplier", "expense", "bank", "owner", "other"] as const;
export type CashReason = (typeof CASH_REASONS)[number];

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Largest money amount accepted anywhere in a session (numeric(12,2) holds 10^10). */
export const MAX_CASH = 9_999_999_999;

/** The summary fields, in order. `expected_cash` alone may be negative; `*_count` fields are whole numbers. */
export const SUMMARY_MONEY = [
  "opening_float",
  "cash_sales",
  "credit_deposits",
  "debt_payments",
  "cash_in",
  "cash_out",
  "refunds_cash",
  "card_sales",
  "credit_sales",
  "expected_cash",
] as const;
export const SUMMARY_COUNTS = ["cash_sales_count", "sales_count"] as const;

export type CashSummary = Record<(typeof SUMMARY_MONEY)[number] | (typeof SUMMARY_COUNTS)[number], number>;

/**
 * A well-formed summary, money rounded to 2 decimals, or null. Every field must be a finite number; all >= 0 except
 * `expected_cash`; counts are non-negative integers; nothing beyond the known fields is kept.
 */
export function normalizeSummary(raw: unknown): CashSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const k of SUMMARY_MONEY) {
    const v = r[k];
    if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > MAX_CASH) return null;
    if (k !== "expected_cash" && v < 0) return null;
    out[k] = round2(v);
  }
  for (const k of SUMMARY_COUNTS) {
    const v = r[k];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 1_000_000_000) return null;
    out[k] = v;
  }
  return out as CashSummary;
}

/** counted - expected, rounded to 2 decimals (positive = surplus, negative = shortage). */
export const difference = (counted: number, expected: number) => round2(counted - expected);

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export interface CashSessionRow {
  id: string;
  store_id?: string;
  device_id: string | null;
  opened_at: string;
  opened_by_staff_id: string | null;
  opened_by_name: string | null;
  opening_float: number | string;
  open_note: string | null;
  closed_at: string | null;
  closed_by_staff_id: string | null;
  closed_by_name: string | null;
  counted_cash: number | string | null;
  expected_cash: number | string | null;
  difference: number | string | null;
  summary: unknown;
  close_note: string | null;
}

export interface CashMovementRow {
  id: string;
  session_id: string;
  kind: "in" | "out";
  amount: number | string;
  reason: CashReason;
  note: string | null;
  staff_id: string | null;
  staff_name: string | null;
  created_at: string;
}

export const SESSION_COLUMNS =
  "id, device_id, opened_at, opened_by_staff_id, opened_by_name, opening_float, open_note, closed_at, closed_by_staff_id, closed_by_name, counted_cash, expected_cash, difference, summary, close_note";
export const MOVEMENT_COLUMNS = "id, session_id, kind, amount, reason, note, staff_id, staff_name, created_at";

export function toSession(r: CashSessionRow) {
  return {
    id: r.id,
    device_id: r.device_id ?? null,
    opened_at: r.opened_at,
    opened_by_staff_id: r.opened_by_staff_id ?? null,
    opened_by_name: r.opened_by_name ?? null,
    opening_float: Number(r.opening_float),
    open_note: r.open_note ?? null,
    closed_at: r.closed_at ?? null,
    closed_by_staff_id: r.closed_by_staff_id ?? null,
    closed_by_name: r.closed_by_name ?? null,
    counted_cash: num(r.counted_cash),
    expected_cash: num(r.expected_cash),
    difference: num(r.difference),
    summary: r.summary && typeof r.summary === "object" && !Array.isArray(r.summary) ? (r.summary as Record<string, number>) : null,
    close_note: r.close_note ?? null,
  };
}

export function toMovement(r: CashMovementRow) {
  return {
    id: r.id,
    session_id: r.session_id,
    kind: r.kind,
    amount: Number(r.amount),
    reason: r.reason,
    note: r.note ?? null,
    staff_id: r.staff_id ?? null,
    staff_name: r.staff_name ?? null,
    created_at: r.created_at,
  };
}

/** Total cash in and out of a list of movements (history rows). */
export function movementTotals(rows: { kind: string; amount: number | string }[]) {
  let cash_in = 0;
  let cash_out = 0;
  for (const m of rows) {
    if (m.kind === "in") cash_in += Number(m.amount);
    else if (m.kind === "out") cash_out += Number(m.amount);
  }
  return { cash_in: round2(cash_in), cash_out: round2(cash_out) };
}

type PgErr = { code?: string; message?: string } | null | undefined;
/** The table is not there yet (migration not applied): Postgres 42P01 / PostgREST "relation ... does not exist" or schema-cache miss. */
export const isMissingTable = (e: PgErr) =>
  !!e && (e.code === "42P01" || e.code === "PGRST205" || /relation .* does not exist|could not find the table/i.test(e.message ?? ""));
/** A unique violation (23505), optionally of the named constraint / index. */
export const isUniqueViolation = (e: PgErr, name?: string) =>
  !!e && (e.code === "23505" || /duplicate key/i.test(e.message ?? "")) && (!name || (e.message ?? "").includes(name));

export const ONE_OPEN_INDEX = "uq_pos_cash_sessions_one_open";
export const SESSION_PKEY = "pos_cash_sessions_pkey";
export const MOVEMENT_PKEY = "pos_cash_movements_pkey";
