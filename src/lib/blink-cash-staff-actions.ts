// Staff write actions on Blink Cash, shared by the admin routes
// (routes/blink-cash/admin-*.ts, routes/{agents,merchant}/admin-dues.ts) and the
// staff MCP tools (mcp/tools/finance-actions.ts). Each function is the exact
// logic the route used to run inline: the ledger SQL function / table write, the
// finance audit row and the user notification. Errors are returned, not thrown,
// as `{ ok: false, status, body }` so a route can map them to HTTP.
import { randomUUID } from "node:crypto";
import { AGENT_DUES_HREF } from "./agent-dues-reminder";
import { checkAdjust, round2 } from "./blink-cash-admin";
import { walletBlinkCashHref, walletOwnerRole, type WalletRole } from "./blink-cash-role";
import { adjustmentCopy, duesPaymentCopy, freezeCopy, txnEventCopy, type TxnEvent } from "./blink-cash-copy";
import { recordFinanceAudit } from "./finance-audit";
import { BLINK_CASH_HREF } from "./merchant-dues";
import { cancelPayment, isOnlineDuesPayment, PAID_ONLINE, pendingPaymentFor } from "./payments/service";
import { supabaseAdmin } from "./supabase";
import { offerRuleIssues } from "../validators/blink-cash-admin";
import { callRpc, CUSTOMER_BLINK_CASH_HREF, notifyUser, RIDER_BLINK_CASH_HREF } from "../routes/blink-cash/admin-shared";

type Row = Record<string, any>;
export type Fail<S extends number = 400 | 403 | 404 | 409> = {
  ok: false;
  status: S;
  body: { error: string; code?: string };
};
const fail = <S extends number>(status: S, error: string, code?: string): Fail<S> => ({ ok: false, status, body: code ? { error, code } : { error } });

// ─── Transactions ────────────────────────────────────────────────────

export async function loadTxn(id: string): Promise<Row | null> {
  const { data, error } = await supabaseAdmin.from("transactions").select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(`[blink-cash-admin] transaction read failed: ${error.message}`);
  return (data ?? null) as Row | null;
}

async function fresh(id: string, fallback: Row): Promise<Row> {
  return (await loadTxn(id)) ?? fallback;
}

async function finishTxn(opts: {
  actorId: string;
  txn: Row;
  action: string;
  event: TxnEvent;
  reason?: string;
  details?: Record<string, unknown>;
}) {
  const { actorId, txn, action, event, reason, details } = opts;
  const amount = round2(Number(txn.amount));
  await recordFinanceAudit({
    actorId,
    action,
    targetType: "transaction",
    targetId: txn.id,
    amount,
    reason,
    details: { type: txn.type, user_id: txn.user_id, status_before: txn.status, ...details },
  });
  await notifyUser({
    userId: txn.user_id,
    // The notice goes to the wallet's own role (a customer row is the customer's money).
    role: walletOwnerRole(txn.wallet_role),
    copy: txnEventCopy(event, txn.type, amount),
    href: walletBlinkCashHref(txn.wallet_role),
    payload: { kind: `transaction_${event}`, transaction_id: txn.id },
    createdBy: actorId,
  });
}

type TxnOutcome = { ok: true; transaction: Row } | Fail<404 | 409>;
const notFoundTxn = () => fail(404, "Transaction not found", "not_found");
const rpcFail = (r: { status: 404 | 409; body: { error: string; code: string } }): Fail<404 | 409> => ({ ok: false, status: r.status, body: r.body });

/** Cancel a stuck pending / review transaction. An online deposit is cancelled through its payment. */
export async function cancelTxn(actorId: string, id: string, reason: string): Promise<TxnOutcome> {
  const txn = await loadTxn(id);
  if (!txn) return notFoundTxn();

  const payment = txn.method === "online" ? await pendingPaymentFor("wallet_topup", id) : null;
  if (payment) {
    const after = await cancelPayment(payment, { by: "staff", actorId });
    if (after.status !== "canceled") {
      return fail(409, "The card payment went through, so this deposit can no longer be cancelled", "not_pending");
    }
  } else {
    const r = await callRpc("blink_cash_cancel", { p_txn: id, p_reason: "staff", p_actor: actorId });
    if (!r.ok) return rpcFail(r);
  }
  // The SQL function records who / why-class; the staff's own words go on the row.
  await supabaseAdmin.from("transactions").update({ staff_note: reason }).eq("id", id);
  await finishTxn({ actorId, txn, action: "transaction.cancel", event: "cancelled", reason });
  return { ok: true, transaction: await fresh(id, txn) };
}

export async function approveTxn(actorId: string, id: string, reference: string): Promise<TxnOutcome> {
  const txn = await loadTxn(id);
  if (!txn) return notFoundTxn();
  const r = await callRpc("blink_cash_approve", { p_txn: id, p_actor: actorId, p_reference: reference });
  if (!r.ok) return rpcFail(r);
  await finishTxn({ actorId, txn, action: "transaction.approve", event: "approved", details: { reference } });
  return { ok: true, transaction: await fresh(id, txn) };
}

export async function rejectTxn(actorId: string, id: string, reason: string): Promise<TxnOutcome> {
  const txn = await loadTxn(id);
  if (!txn) return notFoundTxn();
  // Rejecting is for the review queue only; a plain pending one is a cancel.
  if (txn.status !== "review") return fail(409, "The transaction is not awaiting review", "not_in_review");
  const r = await callRpc("blink_cash_cancel", { p_txn: id, p_reason: "rejected", p_actor: actorId });
  if (!r.ok) return rpcFail(r);
  await supabaseAdmin.from("transactions").update({ staff_note: reason }).eq("id", id);
  await finishTxn({ actorId, txn, action: "transaction.reject", event: "rejected", reason });
  return { ok: true, transaction: await fresh(id, txn) };
}

export async function reverseTxn(actorId: string, id: string, reason: string): Promise<TxnOutcome> {
  const txn = await loadTxn(id);
  if (!txn) return notFoundTxn();
  const r = await callRpc("blink_cash_reverse", { p_txn: id, p_actor: actorId, p_reason: reason });
  if (!r.ok) return rpcFail(r);
  await finishTxn({
    actorId,
    txn,
    action: "transaction.reverse",
    event: "reversed",
    reason,
    details: { bonus_amount: txn.bonus_amount ?? null, agent_id: txn.agent_id ?? null },
  });
  return { ok: true, transaction: await fresh(id, txn) };
}

// ─── Wallets (rider + customer) ──────────────────────────────────────
// A wallet is identified by (user_id, role): an account that is both a rider and a customer has
// two. Every function takes the role explicitly and defaults to "rider" only when a caller does
// not pass one (the deployed dashboard and the rider-named MCP tools); a customer wallet is never
// reached through the rider default because findWallet filters on the role.

export type RiderWalletRow = {
  id: string;
  user_id: string;
  role: WalletRole;
  balance: number | string;
  held: number | string;
  status: "active" | "frozen";
  frozen_reason: string | null;
  frozen_at: string | null;
  backfilled_at: string | null;
};
export type WalletRow = RiderWalletRow;
const WALLET_COLS = "id, user_id, role, balance, held, status, frozen_reason, frozen_at, backfilled_at";
const DEFAULT_ADJUST_LIMIT = 50000;

const WALLET_HREF: Record<WalletRole, string> = { rider: RIDER_BLINK_CASH_HREF, customer: CUSTOMER_BLINK_CASH_HREF, merchant: BLINK_CASH_HREF };
const OWNER_LABEL: Record<WalletRole, string> = { rider: "Rider", customer: "Customer", merchant: "Merchant" };

export async function findWallet(userId: string, role: WalletRole = "rider"): Promise<WalletRow | null> {
  const { data, error } = await supabaseAdmin.from("blink_wallets").select(WALLET_COLS).eq("user_id", userId).eq("role", role).maybeSingle();
  if (error) throw new Error(`[blink-cash-admin] wallet read failed: ${error.message}`);
  return (data ?? null) as WalletRow | null;
}

export const findRiderWallet = (userId: string) => findWallet(userId, "rider");

export async function adjustLimit(): Promise<number> {
  const { data } = await supabaseAdmin.from("blink_cash_settings").select("adjust_limit_finance_admin").eq("id", true).maybeSingle();
  const v = Number(data?.adjust_limit_finance_admin);
  return Number.isFinite(v) ? v : DEFAULT_ADJUST_LIMIT;
}

export async function riderExists(userId: string): Promise<boolean> {
  const { data } = await supabaseAdmin.from("rider_profiles").select("user_id").eq("user_id", userId).maybeSingle();
  return !!data;
}

/** The owner of a (user, role) wallet exists: a rider profile for the rider wallet, a user account for the customer one. */
export async function walletOwnerExists(userId: string, role: WalletRole): Promise<boolean> {
  if (role === "rider") return riderExists(userId);
  const { data } = await supabaseAdmin.from("users").select("id").eq("id", userId).maybeSingle();
  return !!data;
}

/** Why an adjustment is refused (limit / balance / amount), or null when it may go ahead. */
export function adjustRefusal(
  decision: ReturnType<typeof checkAdjust>
): Fail<400 | 403 | 409> | null {
  if (decision.ok) return null;
  const error =
    decision.code === "adjust_limit_exceeded"
      ? "This adjustment is above your limit. Ask a super admin."
      : decision.code === "insufficient_funds"
        ? "The wallet balance cannot go below 0"
        : "Invalid amount";
  return fail(decision.status, error, decision.code) as Fail<400 | 403 | 409>;
}

export async function adjustWallet(opts: {
  actorId: string;
  staffRole: string | null | undefined;
  userId: string;
  amount: number;
  reason: string;
  role?: WalletRole;
}): Promise<{ ok: true; balance: number; entry_id: string | null } | Fail<400 | 403 | 404 | 409>> {
  const { actorId, userId, amount, reason } = opts;
  const role = opts.role ?? "rider";
  const wallet = await findWallet(userId, role);
  if (!wallet && !(await walletOwnerExists(userId, role))) return fail(404, `${OWNER_LABEL[role]} not found`);

  const decision = checkAdjust({ staffRole: opts.staffRole, amount, limit: await adjustLimit(), balance: Number(wallet?.balance ?? 0) });
  const refusal = adjustRefusal(decision);
  if (refusal || !decision.ok) return refusal!;

  const idem = `adjust:${randomUUID()}`;
  const r = await callRpc<{ id?: string; balance_after?: number | string } | null>("blink_wallet_post", {
    p_user: userId,
    p_role: role,
    p_amount: round2(amount),
    p_kind: "adjustment",
    p_idem: idem,
    p_ref_type: "staff",
    p_memo: reason,
    p_actor: actorId,
    p_allow_negative: decision.allowNegative,
  });
  if (!r.ok) return rpcFail(r);

  const entry = r.data;
  const balance = Number(entry?.balance_after ?? 0);
  await recordFinanceAudit({
    actorId,
    action: "wallet.adjust",
    targetType: "wallet",
    targetId: userId,
    amount: round2(amount),
    reason,
    details: { entry_id: entry?.id ?? null, idempotency_key: idem, balance_after: balance, staff_role: opts.staffRole, wallet_role: role },
  });
  await notifyUser({
    userId,
    role,
    copy: adjustmentCopy(amount),
    href: WALLET_HREF[role],
    payload: { kind: "wallet_adjustment" },
    createdBy: actorId,
  });
  return { ok: true, balance, entry_id: entry?.id ?? null };
}

export const adjustRiderWallet = (opts: Omit<Parameters<typeof adjustWallet>[0], "role">) => adjustWallet({ ...opts, role: "rider" });

export async function freezeWallet(actorId: string, userId: string, reason: string, role: WalletRole = "rider"): Promise<{ ok: true } | Fail<404>> {
  if (!(await walletOwnerExists(userId, role)) && !(await findWallet(userId, role))) return fail(404, `${OWNER_LABEL[role]} not found`);
  // Upsert: an owner who never transacted still gets a (frozen) wallet.
  const { error } = await supabaseAdmin.from("blink_wallets").upsert(
    { user_id: userId, role, status: "frozen", frozen_reason: reason, frozen_by: actorId, frozen_at: new Date().toISOString() },
    { onConflict: "user_id,role" }
  );
  if (error) throw new Error(`[blink-cash-admin] freeze failed: ${error.message}`);

  await recordFinanceAudit({ actorId, action: "wallet.freeze", targetType: "wallet", targetId: userId, reason, details: { wallet_role: role } });
  await notifyUser({
    userId,
    role,
    copy: freezeCopy(true),
    href: WALLET_HREF[role],
    payload: { kind: "wallet_frozen" },
    createdBy: actorId,
  });
  return { ok: true };
}

export const freezeRiderWallet = (actorId: string, userId: string, reason: string) => freezeWallet(actorId, userId, reason, "rider");

export async function unfreezeWallet(actorId: string, userId: string, role: WalletRole = "rider"): Promise<{ ok: true } | Fail<404>> {
  const wallet = await findWallet(userId, role);
  if (!wallet) return fail(404, "Wallet not found");
  const { error } = await supabaseAdmin
    .from("blink_wallets")
    .update({ status: "active", frozen_reason: null, frozen_by: null, frozen_at: null })
    .eq("id", wallet.id);
  if (error) throw new Error(`[blink-cash-admin] unfreeze failed: ${error.message}`);

  await recordFinanceAudit({
    actorId,
    action: "wallet.unfreeze",
    targetType: "wallet",
    targetId: userId,
    details: { was_frozen: wallet.status === "frozen", frozen_reason: wallet.frozen_reason, wallet_role: role },
  });
  if (wallet.status === "frozen") {
    await notifyUser({
      userId,
      role,
      copy: freezeCopy(false),
      href: WALLET_HREF[role],
      payload: { kind: "wallet_unfrozen" },
      createdBy: actorId,
    });
  }
  return { ok: true };
}

export const unfreezeRiderWallet = (actorId: string, userId: string) => unfreezeWallet(actorId, userId, "rider");

// ─── Offers ──────────────────────────────────────────────────────────

/** PATCH a deposit offer (archiving = `active: false`); validated against the merged rule set. */
export async function updateOffer(actorId: string, id: string, patch: Record<string, any>): Promise<{ ok: true; offer: Row } | Fail<400 | 404>> {
  const { data: current, error: readError } = await supabaseAdmin.from("blink_cash_offers").select("*").eq("id", id).maybeSingle();
  if (readError) throw new Error(`[blink-cash-admin] offer read failed: ${readError.message}`);
  if (!current) return fail(404, "Offer not found");

  const issues = offerRuleIssues({ ...current, ...patch });
  if (issues.length) return fail(400, issues.join("; "), "invalid_offer");

  const { data, error } = await supabaseAdmin
    .from("blink_cash_offers")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select("*")
    .single();
  if (error || !data) throw new Error(`[blink-cash-admin] offer update failed: ${error?.message}`);

  const changed = Object.keys(patch);
  await recordFinanceAudit({
    actorId,
    // Archiving is `active: false`.
    action: patch.active === false && current.active ? "offer.archive" : "offer.update",
    targetType: "offer",
    targetId: id,
    details: {
      changed,
      before: Object.fromEntries(changed.map((k) => [k, current[k] ?? null])),
      after: patch,
    },
  });
  return { ok: true, offer: data as Row };
}

// ─── Dues payments (agents + merchants) ──────────────────────────────

export type DuesKind = "agent" | "merchant";
const DUES = {
  agent: { table: "agent_dues_payments", purpose: "agent_dues", role: "agent", href: AGENT_DUES_HREF, audit: "agent_dues", subject: "agent_id" },
  merchant: { table: "merchant_dues_payments", purpose: "merchant_dues", role: "merchant", href: BLINK_CASH_HREF, audit: "merchant_dues", subject: "merchant_id" },
} as const;

export type DuesPaymentInput = { amount: number; method: string; reference?: string; note?: string };

/**
 * Money Blink received in person / by transfer. Agent: `subjectId` is the agent's
 * user id; merchant: the store id. Recorded as completed straight away, no fee.
 */
export async function recordDuesPayment(
  kind: DuesKind,
  staffId: string,
  subjectId: string,
  body: DuesPaymentInput
): Promise<{ ok: true; payment: Row } | Fail<404>> {
  const amount = round2(body.amount);
  const now = new Date().toISOString();
  const common = {
    amount,
    // No processing fee on money Blink received in person / by transfer.
    fees: 0,
    method: body.method,
    status: "completed",
    reference: body.reference ?? null,
    note: body.note ?? null,
    recorded_by: staffId,
    confirmed_by: staffId,
    confirmed_at: now,
  };

  if (kind === "agent") {
    const [{ data: profile }, { data: shop }] = await Promise.all([
      supabaseAdmin.from("agent_profiles").select("user_id").eq("user_id", subjectId).maybeSingle(),
      supabaseAdmin.from("agent_shops").select("id").eq("user_id", subjectId).limit(1).maybeSingle(),
    ]);
    if (!profile && !shop) return fail(404, "Agent not found");
    const { data, error } = await supabaseAdmin.from("agent_dues_payments").insert({ agent_id: subjectId, ...common }).select().single();
    if (error || !data) throw new Error(`[agent-admin-dues] payment insert failed: ${error?.message}`);
    await recordFinanceAudit({
      actorId: staffId,
      action: "agent_dues.record",
      targetType: "agent_dues_payment",
      targetId: data.id,
      amount,
      details: { agent_id: subjectId, method: body.method, reference: body.reference ?? null, note: body.note ?? null },
    });
    await notifyUser({
      userId: subjectId,
      role: "agent",
      copy: duesPaymentCopy("recorded", amount),
      href: AGENT_DUES_HREF,
      payload: { kind: "dues_payment", payment_id: data.id, agent_id: subjectId },
      createdBy: staffId,
    });
    return { ok: true, payment: data as Row };
  }

  const { data: store } = await supabaseAdmin.from("stores").select("id, owner_id").eq("id", subjectId).maybeSingle();
  if (!store?.owner_id) return fail(404, "Store not found");
  const { data, error } = await supabaseAdmin
    .from("merchant_dues_payments")
    .insert({ merchant_id: store.owner_id, store_id: store.id, ...common })
    .select()
    .single();
  if (error || !data) throw new Error(`[admin-dues] payment insert failed: ${error?.message}`);
  await recordFinanceAudit({
    actorId: staffId,
    action: "merchant_dues.record",
    targetType: "merchant_dues_payment",
    targetId: data.id,
    amount,
    details: { merchant_id: store.owner_id, store_id: store.id, method: body.method, reference: body.reference ?? null, note: body.note ?? null },
  });
  await notifyUser({
    userId: store.owner_id,
    role: "merchant",
    copy: duesPaymentCopy("recorded", amount),
    href: BLINK_CASH_HREF,
    payload: { kind: "dues_payment", payment_id: data.id, store_id: store.id },
    createdBy: staffId,
  });
  return { ok: true, payment: data as Row };
}

/**
 * Confirm / reject a pending app payment. Only a still-pending row can change
 * (atomic), a gateway payment is never settled by staff. Audits and tells the payer.
 */
export async function settleDuesPayment(
  kind: DuesKind,
  staffId: string,
  id: string,
  confirmed: boolean,
  reason?: string
): Promise<{ ok: true; payment: Row } | Fail<404 | 409>> {
  const cfg = DUES[kind];
  if (await isOnlineDuesPayment(cfg.purpose, id)) return { ok: false, status: 409, body: { ...PAID_ONLINE } };

  const now = new Date().toISOString();
  const patch = confirmed
    ? { status: "completed", confirmed_by: staffId, confirmed_at: now }
    : { status: "cancelled", confirmed_by: staffId, confirmed_at: now, rejected_reason: reason };
  const { data, error } = await supabaseAdmin.from(cfg.table).update(patch).eq("id", id).eq("status", "pending").select().maybeSingle();
  if (error) throw new Error(`[${kind}-admin-dues] payment update failed: ${error.message}`);
  if (!data) {
    const { data: existing } = await supabaseAdmin.from(cfg.table).select("id").eq("id", id).maybeSingle();
    return existing ? fail(409, "The payment is not pending", "not_pending") : fail(404, "Payment not found", "not_found");
  }

  const amount = Number(data.amount);
  const payerId = data[cfg.subject] as string;
  await recordFinanceAudit({
    actorId: staffId,
    action: `${cfg.audit}.${confirmed ? "confirm" : "reject"}`,
    targetType: `${cfg.audit}_payment`,
    targetId: id,
    amount,
    reason,
    details:
      kind === "agent"
        ? { agent_id: payerId, method: data.method, reference: data.reference ?? null }
        : { merchant_id: payerId, store_id: data.store_id, method: data.method, reference: data.reference ?? null },
  });
  await notifyUser({
    userId: payerId,
    role: cfg.role,
    copy: duesPaymentCopy(confirmed ? "confirmed" : "rejected", amount),
    href: cfg.href,
    payload: { kind: confirmed ? "dues_payment" : "dues_payment_rejected", payment_id: id },
    createdBy: staffId,
  });
  return { ok: true, payment: data as Row };
}
