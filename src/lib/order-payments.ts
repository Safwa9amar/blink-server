// Paying orders with Blink Cash (docs/superpowers/specs/2026-12-11-blink-cash-order-payments-design.md).
//
// Lifecycle of a Blink Cash order (orders.payment_method = 'blink_cash'):
//   1. PLACED     planOrderPayment() refuses (nothing is created) or approves; after the order row exists
//                 holdOrderPayments() reserves its total on the customer wallet (blink_cash_order_hold,
//                 all-or-nothing for a batch). payment_status = held.
//   2. DELIVERED  settleOrderPayment() -> blink_cash_order_capture: customer debit, rider credit and store
//                 credit in ONE transaction (see supabase/migrations/20261220120000_blink_cash_order_payments.sql).
//   3. CANCELED / merchant_rejected / no-rider timeout / staff cancel
//                 settleOrderPayment() -> blink_cash_order_release: the hold is freed in full.
// Capture and release are idempotent and safe to call twice; every status write that ends an order calls
// settleOrderPayment, and POST /cron/order-payments + a pg_cron job sweep whatever was missed
// (blink_cash_order_settle_pending). `order_payments_enabled` gates ONLY planOrderPayment: a hold already
// taken still captures / releases with the switch off.
//
// The functions in this file marked "pure" hold the money rules the SQL implements and are unit-tested in
// order-payments.test.ts; the SQL stays the authority.
import { getBlinkCashSettings } from "./blink-cash-settings";
import { checkPin, pinFailureBody, type PinUser } from "./pin";
import { supabaseAdmin } from "./supabase";
import { customerWalletState } from "./wallet";

type Row = Record<string, any>;

export type PaymentMethod = "cash" | "blink_cash";

/** Is this order paid with Blink Cash? (pure; a missing field is a cash order.) */
export const isBlinkCash = (o: { payment_method?: string | null } | null | undefined): boolean =>
  o?.payment_method === "blink_cash";

// ─── Pure money rules ────────────────────────────────────────────────

/** Integer cents of a DZD amount (the columns are numeric(…, 2)). */
const toCents = (n: unknown): bigint => {
  const v = Number(n ?? 0);
  return BigInt(Number.isFinite(v) ? Math.round(v * 100) : 0);
};

/** Half-up integer division (Postgres numeric `round`, for the non-negative amounts here). */
const roundDiv = (num: bigint, den: bigint): bigint => (den === 0n ? 0n : (2n * num + den) / (2n * den));

export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Blink's commission on a store order's subtotal, at the rate snapshotted on the order:
 * round(subtotal * rate, 2) — the very figure the merchant dues use (src/lib/merchant-dues.ts).
 * A missing rate is 0 (store orders always snapshot one).
 */
export function storeCommission(subtotal: number, rate: number | null | undefined): number {
  const rateE4 = BigInt(Math.round(Number(rate ?? 0) * 10_000));
  // cents * (rate * 10_000) / 10_000, rounded to a whole cent.
  return Number(roundDiv(toCents(subtotal) * rateE4, 10_000n)) / 100;
}

/**
 * What the store owner's merchant wallet is credited when the order is delivered: the goods' subtotal
 * minus Blink's commission (taken at source). When the store's own driver delivers, the delivery fee is
 * the store's too. Nothing for orders that are not a store's (shopper, ride, courier). The coupon discount
 * does not reduce it (the store is paid on the full subtotal, as in cash accounting).
 */
export function storeCredit(o: {
  type?: string | null;
  store_id?: string | null;
  subtotal?: unknown;
  delivery_fee?: unknown;
  delivery_mode?: string | null;
  merchant_commission_rate?: unknown;
}): number {
  if (o.type !== "merchant" || !o.store_id) return 0;
  const subtotal = Number(o.subtotal ?? 0);
  const net = subtotal - storeCommission(subtotal, o.merchant_commission_rate == null ? null : Number(o.merchant_commission_rate));
  const own = o.delivery_mode === "own" ? Number(o.delivery_fee ?? 0) : 0;
  return Math.max(0, round2(net + own));
}

/**
 * One order's share of a checkout trip's net payout. ONE trip pays the whole multi-store checkout, so its
 * `netPayout` is split on the orders' delivery fees with cumulative rounding (largest-remainder style):
 * share_i = round(net * cum_i / total) - round(net * cum_{i-1} / total), orders sorted by (created_at, id).
 * The shares are whole dinars and add up to `netPayout` exactly. A single order (no siblings) gets it all.
 */
export function checkoutRiderShares(
  netPayout: number,
  orders: readonly { id: string; delivery_fee: unknown; created_at?: string | null }[]
): Map<string, number> {
  const sorted = [...orders].sort((a, b) =>
    (a.created_at ?? "") < (b.created_at ?? "") ? -1 : (a.created_at ?? "") > (b.created_at ?? "") ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  );
  const net = toCents(netPayout);
  const total = sorted.reduce((t, o) => t + toCents(o.delivery_fee), 0n);
  const out = new Map<string, number>();
  let before = 0n;
  let paid = 0n;
  for (const o of sorted) {
    const fee = toCents(o.delivery_fee);
    const cum = before + fee;
    // net (cents) * cum / total, to whole dinars: divide by 100 more.
    const upTo = total === 0n ? 0n : roundDiv(net * cum, total * 100n);
    out.set(o.id, Number(upTo - paid));
    paid = upTo;
    before = cum;
  }
  return out;
}

/**
 * What the rider is credited for one delivered order: its share of the trip's net payout; a shopper order
 * (a Blink rider bought the items) also gets the items' price back. A store's own driver has no Blink trip
 * and is paid by the store; an order with no live trip pays the rider nothing here.
 */
export function riderCredit(o: { type?: string | null; subtotal?: unknown; delivery_mode?: string | null; rider_id?: string | null }, tripShare: number | null): number {
  if (!o.rider_id || o.delivery_mode === "own" || tripShare == null) return 0;
  return Math.max(0, tripShare + (o.type === "shopper" ? Number(o.subtotal ?? 0) : 0));
}

/** The three postings of a capture, in DZD (the customer's is the held amount). Blink keeps the rest. */
export function captureAmounts(
  order: { total?: unknown } & Parameters<typeof storeCredit>[0] & Parameters<typeof riderCredit>[0],
  tripShare: number | null
) {
  return { customer: Number(order.total ?? 0), rider: riderCredit(order, tripShare), store: storeCredit(order) };
}

/**
 * The cash the rider collects on a job's orders: nothing for a Blink Cash order, `total` for a cash one.
 * (A checkout is one job: the sum over its orders.)
 */
export function cashToCollect(orders: readonly { total?: unknown; payment_method?: string | null }[]): number {
  return orders.reduce((n, o) => n + (isBlinkCash(o) ? 0 : Number(o.total ?? 0)), 0);
}

/** The job's payment method: Blink Cash when its (lead) order is. A checkout's orders all share one method. */
export const jobPaymentMethod = (orders: readonly { payment_method?: string | null }[]): PaymentMethod =>
  orders.length > 0 && orders.every(isBlinkCash) ? "blink_cash" : "cash";

/** Does this delivered store order add to the merchant's dues? A Blink Cash order's commission was taken at source. */
export const owesMerchantDues = (o: { payment_method?: string | null }): boolean => !isBlinkCash(o);

/** Does a trip's completion debit Blink's commission from the rider? Not when the order was paid with Blink Cash. */
export const chargesRiderCommission = (o: { payment_method?: string | null } | null | undefined): boolean => !isBlinkCash(o);

/** The method a new order is stored with: Blink Cash only when asked for AND there is something to pay. */
export const effectiveMethod = (requested: string | null | undefined, total: number): PaymentMethod =>
  requested === "blink_cash" && total > 0 ? "blink_cash" : "cash";

// ─── Placing an order ────────────────────────────────────────────────

export type PaymentRefusal = {
  status: 400 | 403;
  body: {
    error: string;
    code?: "order_payments_disabled" | "pin_required" | "pin_not_set" | "insufficient_funds" | "wallet_frozen" | "pin_locked" | "payment_method_mismatch";
    attempts_left?: number;
    retry_after?: number;
  };
};

/**
 * The cheap refusals of a Blink Cash payment, in the order the customer should hear them (pure): the
 * switch, the PIN, the wallet. The PIN itself is verified afterwards (it costs an attempt).
 */
export function paymentRefusal(input: {
  enabled: boolean;
  pin: string | undefined;
  total: number;
  wallet: { available: number; frozen: boolean };
}): PaymentRefusal | null {
  if (!input.enabled) return { status: 400, body: { error: "Paying with Blink Cash isn't available yet", code: "order_payments_disabled" } };
  if (!input.pin) return { status: 400, body: { error: "Your PIN is required to pay with Blink Cash", code: "pin_required" } };
  if (input.wallet.frozen) {
    return { status: 403, body: { error: "Your Blink Cash wallet is frozen. Please contact support.", code: "wallet_frozen" } };
  }
  if (round2(input.wallet.available) < round2(input.total)) {
    return { status: 400, body: { error: "Insufficient Blink Cash balance", code: "insufficient_funds" } };
  }
  return null;
}

/** The refusal for a failed PIN check: the PIN codes of /auth/pin/verify (+ pin_not_set for an account with none). */
export function pinRefusal(f: ReturnType<typeof pinFailureBody>): PaymentRefusal {
  if (f.status === 400) return { status: 400, body: { error: "Set up your PIN to pay with Blink Cash", code: "pin_not_set" } };
  return { status: 403, body: f.body };
}

export type PaymentPlan = { ok: true; method: PaymentMethod } | ({ ok: false } & PaymentRefusal);

/**
 * Decide how a new order is paid BEFORE the order row exists, so a refused payment leaves nothing behind.
 * Cash (the default, and what old apps send) passes through untouched. Blink Cash needs the setting on, the
 * PIN (verified with the same attempt reservation and lockout as POST /auth/pin/verify; never logged), an
 * active wallet and an available balance covering `total` (the sum of every order it is paying). The hold
 * itself re-checks all of that under the wallet lock (holdOrderPayments).
 */
export async function planOrderPayment(
  user: PinUser,
  requested: { payment_method?: string | null; pin?: string | undefined },
  total: number
): Promise<PaymentPlan> {
  if (requested.payment_method !== "blink_cash") return { ok: true, method: "cash" };
  const settings = await getBlinkCashSettings();
  const refusal = paymentRefusal({
    enabled: settings.order_payments_enabled,
    pin: requested.pin,
    total,
    wallet: await customerWalletState(user.id),
  });
  if (refusal) return { ok: false, ...refusal };
  // Nothing to pay (a 100 % coupon): a cash order with nothing to collect. Decided after the switch is
  // checked so a disabled feature is still refused, but before the PIN costs an attempt.
  if (effectiveMethod("blink_cash", total) === "cash") return { ok: true, method: "cash" };
  const pin = await checkPin(user, requested.pin as string);
  if (!pin.ok) return { ok: false, ...pinRefusal(pinFailureBody(pin)) };
  return { ok: true, method: "blink_cash" };
}

/** A Blink Cash payment error raised by the hold function, as the refusal the customer sees. */
export function holdRefusal(error: { message?: string; code?: string } | null | undefined): PaymentRefusal | null {
  if (!error || (error.code && error.code !== "P0001")) return null;
  const message = (error.message ?? "").trim();
  if (message === "insufficient_funds") return { status: 400, body: { error: "Insufficient Blink Cash balance", code: "insufficient_funds" } };
  if (message === "wallet_frozen") {
    return { status: 403, body: { error: "Your Blink Cash wallet is frozen. Please contact support.", code: "wallet_frozen" } };
  }
  return null;
}

/**
 * Reserve the totals of `orderIds` (all of one customer, already inserted as blink_cash orders) on the
 * customer wallet: every order or none, under the wallet lock. `refusal` is set for a payment refusal
 * (balance / frozen); any other failure is `failed` (the caller deletes the orders and answers 400/500).
 */
export async function holdOrderPayments(
  orderIds: string[]
): Promise<{ ok: true } | { ok: false; refusal: PaymentRefusal | null; message: string }> {
  const { error } = await supabaseAdmin.rpc("blink_cash_order_hold", { p_orders: orderIds });
  if (!error) return { ok: true };
  return { ok: false, refusal: holdRefusal(error), message: error.message };
}

/** Did the customer already place an order of this checkout with another payment method? (a checkout is paid one way) */
export async function checkoutMethodMismatch(customerId: string, checkoutId: string | null | undefined, method: PaymentMethod): Promise<boolean> {
  if (!checkoutId) return false;
  const { data } = await supabaseAdmin
    .from("orders")
    .select("payment_method")
    .eq("customer_id", customerId)
    .eq("checkout_id", checkoutId)
    .not("status", "in", "(canceled,merchant_rejected)")
    .limit(20);
  return (data ?? []).some((r) => r.payment_method !== method);
}

/**
 * A payment was refused while placing one order of a multi-store checkout: the checkout's other orders that
 * were already placed with Blink Cash are canceled, so the checkout holds all its orders or none. They are
 * still `processing` (no rider yet), their holds are released through settleOrderPayment.
 */
export async function abortCheckoutPayment(customerId: string, checkoutId: string | null | undefined): Promise<void> {
  if (!checkoutId) return;
  try {
    const { data } = await supabaseAdmin
      .from("orders")
      .update({
        status: "canceled",
        canceled_at: new Date().toISOString(),
        canceled_by: "system",
        cancel_reason: "payment_failed",
      })
      .eq("customer_id", customerId)
      .eq("checkout_id", checkoutId)
      .eq("payment_method", "blink_cash")
      .in("status", ["processing", "searching"])
      .is("rider_id", null)
      .select("id");
    await Promise.all((data ?? []).map((o) => settleOrderPayment(o.id as string)));
  } catch (e) {
    console.error("[order-payments] aborting checkout", checkoutId, "failed:", (e as Error).message);
  }
}

/**
 * Remove the order rows just inserted for a payment that could not be held. They have no hold, so nothing
 * is owed; if a row cannot be deleted (a rider already accepted it and a trip points at it) it is canceled
 * instead, so no Blink Cash order is ever left alive without its hold.
 */
export async function discardUnpaidOrders(orderIds: string[]): Promise<void> {
  const { error } = await supabaseAdmin.from("orders").delete().in("id", orderIds).is("payment_status", null);
  if (!error) return;
  console.error("[order-payments] could not delete unpaid orders, canceling them", orderIds.join(","), error.message);
  const { error: e2 } = await supabaseAdmin
    .from("orders")
    .update({ status: "canceled", canceled_at: new Date().toISOString(), canceled_by: "system", cancel_reason: "payment_failed" })
    .in("id", orderIds)
    .is("payment_status", null);
  if (e2) console.error("[order-payments] ALERT could not cancel unpaid orders", orderIds.join(","), e2.message);
}

// ─── Capture / release ───────────────────────────────────────────────

export type SettleResult =
  | { action: "none" }
  | { action: "capture" | "release"; status: string; result?: Row }
  | { action: "capture" | "release"; error: string };

/**
 * Settle the payment of an order whose status just changed: delivered -> capture, canceled /
 * merchant_rejected -> release. Any other status, a cash order or an order with no hold is a no-op.
 * Idempotent and never throws: a failure is logged and the sweep (blink_cash_order_settle_pending)
 * retries it, so delivery / cancellation is never blocked by the ledger. `known` skips the read when the
 * caller already has the order row.
 */
export async function settleOrderPayment(
  orderId: string,
  known?: { status?: string | null; payment_method?: string | null }
): Promise<SettleResult> {
  try {
    let o = known && known.status != null && known.payment_method != null ? known : null;
    if (!o) {
      const { data } = await supabaseAdmin.from("orders").select("status, payment_method").eq("id", orderId).maybeSingle();
      o = data;
    }
    if (!o || !isBlinkCash(o)) return { action: "none" };
    const action = o.status === "delivered" ? "capture" : o.status === "canceled" || o.status === "merchant_rejected" ? "release" : null;
    if (!action) return { action: "none" };
    const { data, error } = await supabaseAdmin.rpc(action === "capture" ? "blink_cash_order_capture" : "blink_cash_order_release", {
      p_order: orderId,
    });
    if (error) {
      console.error(`[order-payments] ${action} of order ${orderId} failed (the sweep will retry):`, error.message);
      return { action, error: error.message };
    }
    const result = (data ?? {}) as Row;
    if (action === "capture" && Number(result.store_unpaid) > 0) {
      console.error(`[order-payments] ALERT order ${orderId}: store share ${result.store_unpaid} not credited (no store owner)`);
    }
    return { action, status: String(result.status ?? ""), result };
  } catch (e) {
    console.error(`[order-payments] settling order ${orderId} failed (the sweep will retry):`, (e as Error).message);
    return { action: "none" };
  }
}

/** settleOrderPayment for several orders (a checkout delivered / canceled together). */
export async function settleOrderPayments(orderIds: readonly string[]): Promise<void> {
  for (const id of orderIds) await settleOrderPayment(id);
}

/**
 * Safety net: capture / release every active hold whose order already reached a final status (see
 * blink_cash_order_settle_pending). Returns how many holds were settled; never throws.
 */
export async function sweepOrderPayments(limit = 100): Promise<{ settled: number; error?: string }> {
  try {
    const { data, error } = await supabaseAdmin.rpc("blink_cash_order_settle_pending", { p_limit: limit });
    if (error) {
      console.error("[order-payments] sweep failed:", error.message);
      return { settled: 0, error: error.message };
    }
    return { settled: Number(data ?? 0) };
  } catch (e) {
    return { settled: 0, error: (e as Error).message };
  }
}
