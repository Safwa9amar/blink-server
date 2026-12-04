// Pure helpers for the POS / Flexy MCP tools (no I/O) — unit-tested in src/lib/mcp-pos.test.ts.
import { z } from "zod";
import { FLEXY_STATUSES } from "../../db/schema/flexy";

export { FLEXY_STATUSES };

/** Same bound as the rider adjust tool (finance-actions.ts MAX_AMOUNT). */
export const MAX_ADJUST_AMOUNT = 10_000_000;
export const adjustAmountSchema = z
  .number()
  .finite()
  .refine((n) => n !== 0, "Amount must not be 0")
  .refine((n) => Math.abs(n) <= MAX_ADJUST_AMOUNT, "Amount too large");

/** Why a wallet adjustment must be refused up front (null = fine). */
export const frozenAdjustRefusal = (frozen: boolean): string | null => (frozen ? "The merchant wallet is frozen; unfreeze it before adjusting" : null);

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => Number(v ?? 0);

/** key -> { count, amount } */
export function sumBy<T>(rows: readonly T[], key: (r: T) => string, amount: (r: T) => number) {
  const out: Record<string, { count: number; amount: number }> = {};
  for (const r of rows) {
    const e = (out[key(r)] ??= { count: 0, amount: 0 });
    e.count += 1;
    e.amount = r2(e.amount + amount(r));
  }
  return out;
}

// ─── POS stores ──────────────────────────────────────────────────────

export interface PosStoreAgg {
  store_id: string;
  staff_active: number;
  staff_by_role: Record<string, number>;
  sessions: number;
  last_active_at: string | null;
}

/** One entry per store that has till staff or sessions, most recently active first (never-active last). */
export function aggregatePosStores(
  staff: readonly { store_id: string; role: string; is_active: boolean }[],
  sessions: readonly { store_id: string; last_used_at: string | null; created_at: string }[]
): PosStoreAgg[] {
  const m = new Map<string, PosStoreAgg>();
  const get = (id: string) => {
    let e = m.get(id);
    if (!e) m.set(id, (e = { store_id: id, staff_active: 0, staff_by_role: {}, sessions: 0, last_active_at: null }));
    return e;
  };
  for (const s of staff) {
    const e = get(s.store_id);
    if (s.is_active) {
      e.staff_active += 1;
      e.staff_by_role[s.role] = (e.staff_by_role[s.role] ?? 0) + 1;
    }
  }
  for (const s of sessions) {
    const e = get(s.store_id);
    e.sessions += 1;
    const t = s.last_used_at ?? s.created_at;
    if (!e.last_active_at || Date.parse(t) > Date.parse(e.last_active_at)) e.last_active_at = t;
  }
  return [...m.values()].sort((a, b) => {
    if (!a.last_active_at && !b.last_active_at) return a.store_id.localeCompare(b.store_id);
    if (!a.last_active_at) return 1;
    if (!b.last_active_at) return -1;
    return Date.parse(b.last_active_at) - Date.parse(a.last_active_at);
  });
}

// ─── POS sales ───────────────────────────────────────────────────────

export interface PosSaleRow {
  store_id?: string;
  total_amount: number | string;
  discount?: number | string | null;
  payment_type: string;
  cancelled_at: string | null;
  refund_cash?: number | string | null;
  refund_credit?: number | string | null;
  [k: string]: unknown;
}

/** Active sales count as takings; cancelled ones are counted apart with their refunds. */
export function posSalesSummary(rows: readonly PosSaleRow[]) {
  const active = rows.filter((r) => !r.cancelled_at);
  const cancelled = rows.filter((r) => r.cancelled_at);
  const by = sumBy(active, (r) => r.payment_type, (r) => num(r.total_amount));
  return {
    sales: active.length,
    sales_amount: r2(active.reduce((s, r) => s + num(r.total_amount), 0)),
    discounts: r2(active.reduce((s, r) => s + num(r.discount), 0)),
    by_payment_type: by,
    cancelled: cancelled.length,
    cancelled_amount: r2(cancelled.reduce((s, r) => s + num(r.total_amount), 0)),
    refunded_cash: r2(cancelled.reduce((s, r) => s + num(r.refund_cash), 0)),
    refunded_credit: r2(cancelled.reduce((s, r) => s + num(r.refund_credit), 0)),
    stores: new Set(rows.map((r) => r.store_id).filter(Boolean)).size,
  };
}

/** Allowlisted shape of a pos_sales row. */
export function posSaleView(s: Record<string, any>) {
  return {
    id: s.id,
    store_id: s.store_id,
    receipt_no: s.receipt_no,
    status: s.cancelled_at ? "cancelled" : "active",
    total_amount: num(s.total_amount),
    discount: num(s.discount),
    payment_type: s.payment_type,
    amount_paid: num(s.amount_paid),
    sale_date: s.sale_date,
    due_date: s.due_date ?? null,
    cancelled_at: s.cancelled_at ?? null,
    cancelled_by: s.cancelled_by_name ?? null,
    cancel_reason: s.cancel_reason ?? null,
    refund_cash: s.refund_cash == null ? null : num(s.refund_cash),
    refund_credit: s.refund_credit == null ? null : num(s.refund_credit),
  };
}

// ─── Flexy ───────────────────────────────────────────────────────────

export interface FlexyRow {
  id: string;
  merchant_id: string;
  store_id: string;
  kind: string;
  operator: string | null;
  status: string;
  face_value: number | string;
  price: number | string;
  provider_amount: number | string | null;
  provider_payload?: Record<string, unknown> | null;
  [k: string]: unknown;
}

const FAILED = new Set(["failed", "rejected", "expired", "refunded"]);
const OPEN = new Set(["pending", "unknown"]);

/**
 * Counts by status/kind/operator, delivered volume and Blink margin (price - Chargily cost, only where the
 * cost is known), failure_rate = failed|rejected|expired|refunded over orders that are no longer open.
 */
export function flexySummary(rows: readonly Pick<FlexyRow, "status" | "kind" | "operator" | "face_value" | "price" | "provider_amount">[]) {
  const sent = rows.filter((r) => r.status === "sent");
  const failed = rows.filter((r) => FAILED.has(r.status)).length;
  const open = rows.filter((r) => OPEN.has(r.status)).length;
  const closed = rows.length - open;
  let margin = 0;
  let cost = 0;
  for (const r of sent) {
    if (r.provider_amount != null) {
      cost += num(r.provider_amount);
      margin += num(r.price) - num(r.provider_amount);
    }
  }
  return {
    orders: rows.length,
    by_status: sumBy(rows, (r) => r.status, (r) => num(r.price)),
    by_kind: sumBy(rows, (r) => r.kind, (r) => num(r.price)),
    by_operator: sumBy(sent, (r) => r.operator ?? "unknown", (r) => num(r.face_value)),
    open,
    failed,
    failure_rate: closed > 0 ? Math.round((failed / closed) * 10000) / 10000 : 0,
    sent_count: sent.length,
    sent_face_value: r2(sent.reduce((s, r) => s + num(r.face_value), 0)),
    sent_merchant_price: r2(sent.reduce((s, r) => s + num(r.price), 0)),
    sent_provider_cost: r2(cost),
    blink_margin: r2(margin),
  };
}

/** Allowlisted flexy_orders shape: never the phone, serial, key or the raw provider payload. */
export function flexyOrderView(o: Record<string, any>) {
  const queueId = o.provider_payload && typeof o.provider_payload === "object" ? (o.provider_payload as Record<string, unknown>).queue_id : null;
  return {
    id: o.id,
    request_number: o.id,
    created_at: o.created_at,
    updated_at: o.updated_at ?? null,
    settled_at: o.settled_at ?? null,
    merchant_id: o.merchant_id,
    store_id: o.store_id,
    staff_id: o.staff_id ?? null,
    kind: o.kind,
    operator: o.operator,
    mode: o.mode ?? null,
    voucher_name: o.voucher_name ?? null,
    voucher_category: o.voucher_category ?? null,
    quantity: o.quantity == null ? 1 : num(o.quantity),
    face_value: num(o.face_value),
    price: num(o.price),
    commission_pct: o.commission_pct == null ? null : num(o.commission_pct),
    provider_amount: o.provider_amount == null ? null : num(o.provider_amount),
    status: o.status,
    provider_status: o.provider_status ?? null,
    chargily_queue_id: typeof queueId === "string" || typeof queueId === "number" ? queueId : null,
    error_code: o.error_code ?? null,
    error_message: o.error_message ?? null,
  };
}
