// Blink Cash wallet ledger: wrappers over the blink_* SQL functions
// (supabase/migrations/20261016120000_blink_cash_full.sql), the error-code →
// HTTP mapping, and the best-effort postings from trips and challenges.
//
// The functions lock the wallet and transaction rows and raise P0001 with a
// code as the message; walletError() turns that into the response a route
// returns. Postings from other flows (trip completed, challenge won) are
// idempotent by key and NEVER break the calling flow: a failure is logged and
// the reconciliation report shows the drift.
import { AGENT_SCAN_LOCK_SECONDS } from "./blink-cash-rules";
import type { WalletRole } from "./blink-cash-role";
import { cashJobCredit, tripWalletDelta } from "./cash-jobs";
import { supabaseAdmin } from "./supabase";

type Row = Record<string, any>;

export const WALLET_ERROR_CODES = [
  "insufficient_funds",
  "wallet_frozen",
  "not_pending",
  "expired",
  "wrong_agent",
  "not_found",
  "not_completed",
  "not_in_review",
  "invalid_amount",
  "limit_daily",
  "limit_monthly",
  "own_transaction",
  "agent_limit_reached",
  "agent_processing",
  "stale_backfill",
] as const;
export type WalletErrorCode = (typeof WALLET_ERROR_CODES)[number];

/** HTTP status + message each database code answers with. */
export const WALLET_ERROR_HTTP: Record<WalletErrorCode, { status: 400 | 403 | 404 | 409 | 410; message: string }> = {
  insufficient_funds: { status: 400, message: "Insufficient Blink Cash balance" },
  wallet_frozen: { status: 403, message: "Your Blink Cash wallet is frozen. Please contact support." },
  not_pending: { status: 409, message: "Transaction not found or already processed" },
  expired: { status: 410, message: "This request has expired" },
  wrong_agent: { status: 403, message: "This request was sent to another agent" },
  not_found: { status: 404, message: "Transaction not found" },
  not_completed: { status: 409, message: "Only a completed transaction can be reversed" },
  not_in_review: { status: 409, message: "This request is not awaiting review" },
  invalid_amount: { status: 400, message: "Invalid amount" },
  limit_daily: { status: 400, message: "Amount outside your Blink Cash limits" },
  limit_monthly: { status: 400, message: "Amount outside your Blink Cash limits" },
  own_transaction: { status: 403, message: "You can't process your own operation" },
  agent_limit_reached: { status: 409, message: "You've reached your cash limit. Pay your dues to Blink first." },
  agent_processing: { status: 409, message: "An agent is processing this request" },
  stale_backfill: { status: 409, message: "The wallet changed while it was being backfilled" },
};

/** The numbers a function attaches to an error (RAISE ... USING DETAIL = json): limit / used, total_dues, retry_after. */
export interface WalletErrorExtras {
  limit?: number;
  used?: number;
  total_dues?: number;
  retry_after?: number;
}

/** The numeric fields of a function error's JSON `details` (PostgREST puts the DETAIL there); {} when absent / not JSON. */
export function walletErrorExtras(error: { details?: string | null } | null | undefined): WalletErrorExtras {
  if (!error?.details) return {};
  try {
    const parsed = JSON.parse(error.details);
    const out: WalletErrorExtras = {};
    for (const k of ["limit", "used", "total_dues", "retry_after"] as const) {
      if (parsed && typeof parsed === "object" && Number.isFinite(Number(parsed[k])) && parsed[k] !== null) out[k] = Number(parsed[k]);
    }
    return out;
  } catch {
    return {};
  }
}

/** The wallet code in a Postgres / PostgREST error (raised with P0001), or null for any other error. */
export function walletErrorCode(error: { message?: string; code?: string } | null | undefined): WalletErrorCode | null {
  if (!error) return null;
  const message = (error.message ?? "").trim();
  if (error.code && error.code !== "P0001") return null;
  return (WALLET_ERROR_CODES as readonly string[]).includes(message) ? (message as WalletErrorCode) : null;
}

/** The `{ status, body }` a route answers with for a wallet function error, or null if it is not one. */
export function walletError(error: { message?: string; code?: string; details?: string | null } | null | undefined) {
  const code = walletErrorCode(error);
  if (!code) return null;
  const { status, message } = WALLET_ERROR_HTTP[code];
  const body: { error: string; code: WalletErrorCode } & WalletErrorExtras = { error: message, code, ...walletErrorExtras(error) };
  return { status, body };
}

const asRow = (data: unknown): Row | null => (data && typeof data === "object" ? (data as Row) : null);

export interface CompleteArgs {
  /** The platform share + tax the operation settles under: written with the status change (and the fallback for older rows in the dues check). */
  rates?: { platform: number; tax: number } | null;
  /** The agent's cash limit: when set, a deposit that would take their dues past it raises agent_limit_reached (re-checked under a per-agent lock). */
  agentLimit?: number | null;
}

/**
 * Agent confirms a pending request: status, money, offer bonus and rate
 * snapshot in one DB transaction. Confirms of one agent are serialised by a
 * per-agent advisory lock so the cash-limit check cannot race.
 */
export async function completeTransaction(txnId: string, agentId: string, shopId: string | null, a: CompleteArgs = {}) {
  const { data, error } = await supabaseAdmin.rpc("blink_cash_complete", {
    p_txn: txnId,
    p_agent: agentId,
    p_shop: shopId,
    p_platform_rate: a.rates?.platform ?? null,
    p_tax_rate: a.rates?.tax ?? null,
    p_agent_limit: a.agentLimit ?? null,
  });
  return { data: asRow(data), error };
}

export type CancelReason = "rider" | "agent" | "expired" | "staff" | "rejected";

/**
 * Cancels a pending / in-review request and releases its hold. `byRider`: the
 * rider is the caller, so a request an agent scanned in the last
 * AGENT_SCAN_LOCK_SECONDS is refused (agent_processing, checked under the row lock).
 */
export async function cancelTransaction(txnId: string, reason: CancelReason, actorId: string | null, byRider = false) {
  const { data, error } = await supabaseAdmin.rpc("blink_cash_cancel", {
    p_txn: txnId,
    p_reason: reason,
    p_actor: actorId,
    p_by_rider: byRider,
    p_scan_lock_seconds: AGENT_SCAN_LOCK_SECONDS,
  });
  return { data: asRow(data), error };
}

export interface CreateWithdrawalArgs {
  userId: string;
  amount: number;
  fees: number;
  method: "agent" | "electronic";
  agentId: string | null;
  shopId: string | null;
  status: "pending" | "review";
  expiresAt: string | null;
  clientRef: string | null;
  payoutAccount: Row | null;
  pendingId: string | null;
  /** The rate the fee was priced at (written with the row). */
  feeRate: number;
  /** The wallet the request moves (the caller's active role); locked and recorded on the row. */
  walletRole: WalletRole;
  /** Algiers day / month start + the limits: the usage is re-checked in SQL under the wallet lock. */
  usage: UsageWindow;
}

/** What the create functions need to enforce the daily / monthly limits atomically. */
export interface UsageWindow {
  dayStart: string;
  monthStart: string;
  dailyLimit: number;
  monthlyLimit: number;
}

const usageParams = (u: UsageWindow) => ({
  p_day_start: u.dayStart,
  p_month_start: u.monthStart,
  p_daily_limit: u.dailyLimit,
  p_monthly_limit: u.monthlyLimit,
});

/** The withdrawal row and its hold, atomically (limits re-checked under the wallet lock). */
export async function createWithdrawal(a: CreateWithdrawalArgs) {
  const { data, error } = await supabaseAdmin.rpc("blink_cash_create_withdrawal", {
    p_user: a.userId,
    p_amount: a.amount,
    p_fees: a.fees,
    p_method: a.method,
    p_agent: a.agentId,
    p_shop: a.shopId,
    p_status: a.status,
    p_expires_at: a.expiresAt,
    p_client_ref: a.clientRef,
    p_payout_account: a.payoutAccount,
    p_pending_id: a.pendingId,
    p_fee_rate: a.feeRate,
    p_wallet_role: a.walletRole,
    ...usageParams(a.usage),
  });
  return { data: asRow(data), error };
}

export interface CreateDepositArgs {
  userId: string;
  amount: number;
  fees: number;
  feeRate: number;
  total: number;
  method: "agent" | "electronic" | "online";
  agentId: string | null;
  shopId: string | null;
  status: "pending" | "review";
  expiresAt: string | null;
  clientRef: string | null;
  pendingId: string | null;
  offerId: string | null;
  reference: string | null;
  receiptUrl: string | null;
  /** The wallet the request moves (the caller's active role); locked and recorded on the row. */
  walletRole: WalletRole;
  usage: UsageWindow;
}

/** The deposit row, inserted under the wallet lock of `walletRole` after the daily / monthly usage is re-checked. */
export async function createDeposit(a: CreateDepositArgs) {
  const { data, error } = await supabaseAdmin.rpc("blink_cash_create_deposit", {
    p_user: a.userId,
    p_amount: a.amount,
    p_fees: a.fees,
    p_fee_rate: a.feeRate,
    p_total: a.total,
    p_method: a.method,
    p_agent: a.agentId,
    p_shop: a.shopId,
    p_status: a.status,
    p_expires_at: a.expiresAt,
    p_client_ref: a.clientRef,
    p_pending_id: a.pendingId,
    p_offer_id: a.offerId,
    p_reference: a.reference,
    p_receipt_url: a.receiptUrl,
    p_wallet_role: a.walletRole,
    ...usageParams(a.usage),
  });
  return { data: asRow(data), error };
}

/**
 * Cancels the lapsed pending requests (all of them, or those where `userId` is
 * the owner or the agent). Lazy backstop for the pg_cron job; never throws.
 */
export async function expirePending(userId?: string): Promise<void> {
  const { error } = await supabaseAdmin.rpc(
    "blink_cash_expire_pending",
    userId ? { p_user: userId } : {}
  );
  if (error) console.error("[wallet] expire pending failed", error.message);
}

export interface PostArgs {
  userId: string;
  amount: number;
  kind: "trip" | "challenge_reward" | "adjustment" | "offer_bonus" | "opening_balance";
  idem: string;
  refType?: string;
  refId?: string;
  memo?: string;
  actorId?: string | null;
  allowNegative?: boolean;
  /** Wallet owner's role; defaults to rider. */
  role?: "rider" | "merchant";
}

/** One idempotent ledger entry on the user's wallet (rider unless `role` says otherwise). */
export async function postToWallet(a: PostArgs) {
  const { data, error } = await supabaseAdmin.rpc("blink_wallet_post", {
    p_user: a.userId,
    p_role: a.role ?? "rider",
    p_amount: a.amount,
    p_kind: a.kind,
    p_idem: a.idem,
    p_ref_type: a.refType ?? null,
    p_ref_id: a.refId ?? null,
    p_memo: a.memo ?? null,
    p_actor: a.actorId ?? null,
    p_allow_negative: a.allowNegative ?? false,
  });
  return { data: asRow(data), error };
}

/** Like postToWallet but logs instead of failing: for postings beside another flow. */
async function postQuietly(what: string, a: PostArgs) {
  try {
    const { error } = await postToWallet(a);
    if (error) console.error(`[wallet] ${what} not posted (${a.idem})`, error.message);
  } catch (e) {
    console.error(`[wallet] ${what} not posted (${a.idem})`, (e as Error).message);
  }
}

/** A delivered cash job's credit: the coupon discount Blink funds minus the service fee + VAT the rider collected for Blink (0 for anything else). */
export async function fundedDiscountForOrder(orderId: string | null | undefined): Promise<number> {
  if (!orderId) return 0;
  const { data } = await supabaseAdmin
    .from("orders")
    .select("type, discount, delivery_fee, service_fee, vat_amount")
    .eq("id", orderId)
    .maybeSingle();
  return cashJobCredit(data);
}

/** Was this order paid with Blink Cash? (false for no order, a cash order or a failed read: the cash behaviour is the default.) */
export async function isBlinkCashOrder(orderId: string | null | undefined): Promise<boolean> {
  if (!orderId) return false;
  const { data } = await supabaseAdmin.from("orders").select("payment_method").eq("id", orderId).maybeSingle();
  return data?.payment_method === "blink_cash";
}

/**
 * Post a trip that just completed: Blink's commission minus the discount it
 * funds, exactly as riderWalletDerived counts it. Idempotent (`trip:<id>`),
 * skips zero, never throws. A trip whose order was paid with Blink Cash posts no
 * commission (the capture at delivery already paid the rider the net payout): see
 * tripWalletDelta.
 */
export async function postTripToLedger(trip: Row | null | undefined, fundedDiscount = 0) {
  if (!trip?.id || !trip.rider_id) return;
  const delta = tripWalletDelta(trip, fundedDiscount, await isBlinkCashOrder(trip.order_id));
  if (!delta) return;
  await postQuietly("trip", {
    userId: trip.rider_id,
    amount: delta,
    kind: "trip",
    idem: `trip:${trip.id}`,
    refType: "trip",
    refId: trip.id,
    allowNegative: true,
  });
}

/** Post the penalty charged for a job the rider dropped (derived balance counts it whatever the status). */
export async function postTripPenalty(tripId: string, riderId: string, penalty: number) {
  if (!penalty) return;
  await postQuietly("trip penalty", {
    userId: riderId,
    amount: -Math.abs(penalty),
    kind: "trip",
    idem: `penalty:${tripId}`,
    refType: "trip",
    refId: tripId,
    memo: "penalty",
    allowNegative: true,
  });
}

/**
 * Post a challenge reward (`challenge:<challenge_id>:<rider_id>`), idempotent on
 * that key. Unlike the quiet postings it THROWS when the ledger write fails, so
 * the caller can leave the challenge unsettled and retry (the key makes a retry
 * safe: the reward is never paid twice).
 */
export async function postChallengeReward(
  challengeId: string,
  riderId: string,
  reward: number,
  role: "rider" | "merchant" = "rider"
) {
  if (!reward) return;
  const { error } = await postToWallet({
    userId: riderId,
    role,
    amount: reward,
    kind: "challenge_reward",
    idem: role === "rider" ? `challenge:${challengeId}:${riderId}` : `challenge:${role}:${challengeId}:${riderId}`,
    refType: "challenge",
    refId: challengeId,
    allowNegative: true,
  });
  if (error) throw new Error(`challenge reward not posted: ${error.message}`);
}

/** The rider's ledger balance when the wallet exists and was backfilled; null → use the derived path. */
export async function ledgerWallet(userId: string) {
  const { data } = await supabaseAdmin
    .from("blink_wallets")
    .select("balance, held, backfilled_at")
    .eq("user_id", userId)
    .eq("role", "rider")
    .maybeSingle();
  if (!data?.backfilled_at) return null;
  const total = Number(data.balance ?? 0);
  const held = Number(data.held ?? 0);
  return { total, available: total - held, pending: held, currency: "DZD" };
}

/**
 * The customer's Blink Cash wallet: straight from the ledger, no trips / penalties / derived path.
 * A customer with no wallet row (never transacted) has zero balances. `available` = balance − held,
 * so pending withdrawals reduce it exactly like the rider's.
 */
export async function customerLedgerWallet(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("blink_wallets")
    .select("balance, held")
    .eq("user_id", userId)
    .eq("role", "customer")
    .maybeSingle();
  // Never report a zero balance because a read failed.
  if (error) throw new Error(`[wallet] customer wallet read failed: ${error.message}`);
  const total = Number(data?.balance ?? 0);
  const held = Number(data?.held ?? 0);
  return { total, available: total - held, pending: held, currency: "DZD" };
}

/** A customer wallet's raw state for a payment pre-check (a customer who never used Blink Cash has no row). */
export async function customerWalletState(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("blink_wallets")
    .select("balance, held, status")
    .eq("user_id", userId)
    .eq("role", "customer")
    .maybeSingle();
  if (error) throw new Error(`[wallet] customer wallet read failed: ${error.message}`);
  const balance = Number(data?.balance ?? 0);
  const held = Number(data?.held ?? 0);
  return { available: balance - held, frozen: data?.status === "frozen" };
}

/**
 * A merchant's Blink Cash wallet (order credits, Flexy / POS movements, withdrawals): straight from the
 * ledger, like the customer's. No wallet row yet reads zero; pending withdrawals (held) reduce `available`.
 */
export async function merchantLedgerWallet(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("blink_wallets")
    .select("balance, held")
    .eq("user_id", userId)
    .eq("role", "merchant")
    .maybeSingle();
  if (error) throw new Error(`[wallet] merchant wallet read failed: ${error.message}`);
  const total = Number(data?.balance ?? 0);
  const held = Number(data?.held ?? 0);
  return { total, available: total - held, pending: held, currency: "DZD" };
}
