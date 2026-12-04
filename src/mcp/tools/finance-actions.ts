// Finance & Blink Cash write actions (+ online-payment / offer / Flexy read gaps).
// Every write mirrors an existing staff route (roles: finance_admin; super_admin
// always passes) and runs the SAME code: lib/blink-cash-staff-actions.ts, which
// the routes call too, so ledger entries, finance_audit_events and notifications
// are identical. Decision helpers are pure and exported for tests.
import { z } from "zod";
import { checkAdjust, round2 } from "../../lib/blink-cash-admin";
import {
  adjustLimit,
  adjustRefusal,
  adjustRiderWallet,
  approveTxn,
  cancelTxn,
  findRiderWallet,
  freezeRiderWallet,
  loadTxn,
  recordDuesPayment,
  rejectTxn,
  reverseTxn,
  riderExists,
  settleDuesPayment,
  unfreezeRiderWallet,
  updateOffer,
  type DuesKind,
} from "../../lib/blink-cash-staff-actions";
import { computeAgentDues } from "../../lib/agent-finance";
import { recordFinanceAudit } from "../../lib/finance-audit";
import { dateRange } from "../../lib/mcp-util";
import { isGatewayMethod } from "../../lib/payments/core";
import { syncPayment } from "../../lib/payments/service";
import { supabaseAdmin } from "../../lib/supabase";
import { defineTool, defineWriteTool, type ToolDef } from "../registry";
import { createdFrom, createdTo, limitField, listResult, must, offsetField, page, uuidField } from "./_shared";
import { namesFor } from "./finance";

const ROLES = ["finance_admin"] as const;
const MAX_AMOUNT = 10_000_000;
const num = (v: unknown) => Number(v ?? 0);

type Row = Record<string, any>;

// ─── Pure decision helpers (unit-tested, no DB) ──────────────────────

export type TxnAction = "approve" | "reject" | "cancel" | "reverse";

/** null when the action may go ahead on a transaction in this status, else a short human reason. */
export function txnActionRefusal(action: TxnAction, status: string): string | null {
  switch (action) {
    case "approve":
    case "reject":
      return status === "review" ? null : `The transaction is "${status}", not awaiting review.`;
    case "cancel":
      return status === "pending" || status === "review" ? null : `Only a pending or in-review transaction can be cancelled (this one is "${status}").`;
    case "reverse":
      return status === "completed" ? null : `Only a completed transaction can be reversed (this one is "${status}").`;
  }
}

export function walletFreezeRefusal(action: "freeze" | "unfreeze", wallet: { status: string } | null): string | null {
  if (action === "freeze") return wallet?.status === "frozen" ? "The wallet is already frozen." : null;
  if (!wallet) return "This rider has no ledger wallet.";
  return wallet.status === "frozen" ? null : "The wallet is not frozen.";
}

export function duesSettleRefusal(row: { status?: unknown; method?: unknown } | null, action: "confirm" | "reject"): string | null {
  if (!row) return "Payment not found.";
  if (isGatewayMethod(String(row.method))) return "This payment is made online: the payment gateway settles it, staff never do.";
  return row.status === "pending" ? null : `The payment is "${String(row.status)}", not pending, so it cannot be ${action === "confirm" ? "confirmed" : "rejected"}.`;
}

export function offerActiveRefusal(offer: { active?: unknown } | null, active: boolean): string | null {
  if (!offer) return "Offer not found.";
  return Boolean(offer.active) === active ? `The offer is already ${active ? "active" : "inactive"}.` : null;
}

export function duesRecordRefusal(method: string): string | null {
  return isGatewayMethod(method) ? "Online gateway methods are settled by the gateway, they cannot be recorded by hand." : null;
}

const unwrap = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
  if (!r.ok) throw new Error((r as unknown as { body: { error: string } }).body.error);
  return r as Extract<T, { ok: true }>;
};

const TXN_PREVIEW_COLS = "id, type, status, method, user_id, agent_id, amount, fees, total, offer_title, created_at";

async function txnCurrent(id: string, action: TxnAction) {
  const { data } = must(await supabaseAdmin.from("transactions").select(TXN_PREVIEW_COLS).eq("id", id).maybeSingle());
  if (!data) throw new Error("Transaction not found.");
  const t = data as unknown as Row;
  const why = txnActionRefusal(action, String(t.status));
  if (why) throw new Error(why);
  return t;
}

const txnOut = (t: Row) => ({
  transaction: {
    id: t.id,
    type: t.type,
    status: t.status,
    method: t.method,
    amount: num(t.amount),
    fees: num(t.fees),
    total: num(t.total),
    bonus_amount: num(t.bonus_amount),
    staff_note: t.staff_note ?? null,
    updated_at: t.updated_at ?? null,
  },
});

const txnId = uuidField("Blink Cash transaction id (from list_transactions / list_cash_reviews)");

// ─── Writes: transactions ────────────────────────────────────────────

export const approveCashReview = defineWriteTool({
  name: "approve_cash_review",
  title: "Approve electronic cash review",
  description:
    "Approve an electronic Blink Cash deposit/withdrawal waiting in review (money moves in the ledger, offer bonus applies). Needs the transfer reference. Notifies the rider; audited.",
  roles: [...ROLES],
  destructive: true,
  idempotent: true,
  input: { transaction_id: txnId, reference: z.string().trim().min(1).max(120).describe("Bank/CCP/BaridiMob transfer reference seen by staff") },
  preview: async (a) => {
    const t = await txnCurrent(a.transaction_id, "approve");
    return {
      current: { ...t, amount: num(t.amount), fees: num(t.fees), total: num(t.total) },
      would: { status: "completed", reference: a.reference, ledger: `${t.type} of ${num(t.amount)} DZD posted to the rider wallet` },
      side_effects: ["ledger entries via blink_cash_approve (incl. offer bonus when due)", "finance_audit_events transaction.approve", "notifies the rider (push + in-app)"],
    };
  },
  apply: async (a, ctx) => {
    const before = await txnCurrent(a.transaction_id, "approve");
    const r = unwrap(await approveTxn(ctx.user.id, a.transaction_id, a.reference));
    return { data: { ...txnOut(r.transaction), previous_status: before.status }, rowCount: 1 };
  },
});

export const rejectCashReview = defineWriteTool({
  name: "reject_cash_review",
  title: "Reject electronic cash review",
  description:
    "Reject an electronic Blink Cash request waiting in review: it is cancelled, held funds are released. Staff reason is saved on the row. Notifies the rider; audited.",
  roles: [...ROLES],
  destructive: true,
  idempotent: true,
  input: { transaction_id: txnId },
  preview: async (a) => {
    const t = await txnCurrent(a.transaction_id, "reject");
    return {
      current: { ...t, amount: num(t.amount), fees: num(t.fees), total: num(t.total) },
      would: { status: "cancelled", cancelled_as: "rejected" },
      side_effects: ["blink_cash_cancel releases any held funds", "staff_note = reason", "finance_audit_events transaction.reject", "notifies the rider"],
    };
  },
  apply: async (a, ctx) => {
    await txnCurrent(a.transaction_id, "reject");
    const r = unwrap(await rejectTxn(ctx.user.id, a.transaction_id, a.reason));
    return { data: txnOut(r.transaction), rowCount: 1 };
  },
});

export const cancelCashTransaction = defineWriteTool({
  name: "cancel_cash_transaction",
  title: "Cancel stuck cash transaction",
  description:
    "Cancel a stuck pending or in-review Blink Cash transaction (an online deposit is cancelled through its card payment; refused if the card already paid). Notifies the rider; audited.",
  roles: [...ROLES],
  destructive: true,
  idempotent: true,
  input: { transaction_id: txnId },
  preview: async (a) => {
    const t = await txnCurrent(a.transaction_id, "cancel");
    return {
      current: { ...t, amount: num(t.amount), fees: num(t.fees), total: num(t.total) },
      would: { status: "cancelled", via: t.method === "online" ? "closes the gateway checkout first" : "blink_cash_cancel" },
      side_effects: ["held funds released", "finance_audit_events transaction.cancel", "notifies the rider"],
    };
  },
  apply: async (a, ctx) => {
    await txnCurrent(a.transaction_id, "cancel");
    const r = unwrap(await cancelTxn(ctx.user.id, a.transaction_id, a.reason));
    return { data: txnOut(r.transaction), rowCount: 1 };
  },
});

export const reverseCashTransaction = defineWriteTool({
  name: "reverse_cash_transaction",
  title: "Reverse completed cash transaction",
  description:
    "Reverse a COMPLETED Blink Cash deposit/withdrawal: counter-entries in the ledger (and the offer bonus). Fails if the wallet cannot cover it. Notifies the rider; audited.",
  roles: [...ROLES],
  destructive: true,
  idempotent: true,
  input: { transaction_id: txnId },
  preview: async (a) => {
    const t = await txnCurrent(a.transaction_id, "reverse");
    return {
      current: { ...t, amount: num(t.amount), fees: num(t.fees), total: num(t.total) },
      would: { status: "reversed", ledger: `reversal of ${num(t.amount)} DZD${t.offer_title ? " plus the offer bonus" : ""}` },
      side_effects: ["ledger reversal entries via blink_cash_reverse", "agent dues recomputed (derived from transactions)", "finance_audit_events transaction.reverse", "notifies the rider"],
    };
  },
  apply: async (a, ctx) => {
    await txnCurrent(a.transaction_id, "reverse");
    const r = unwrap(await reverseTxn(ctx.user.id, a.transaction_id, a.reason));
    return { data: txnOut(r.transaction), rowCount: 1 };
  },
});

// ─── Writes: rider wallets ───────────────────────────────────────────

const userId = uuidField("Rider user id (from find_users)");

export const adjustRiderWalletTool = defineWriteTool({
  name: "adjust_rider_wallet",
  title: "Adjust rider wallet",
  description:
    "Credit (+) or debit (-) a rider's Blink Cash wallet in DZD as a staff adjustment. finance_admin has a per-adjustment limit and cannot go below 0; super_admin is unlimited. Notifies the rider; audited.",
  roles: [...ROLES],
  destructive: true,
  input: {
    user_id: userId,
    amount: z.number().finite().refine((n) => n !== 0, "Amount must not be 0").refine((n) => Math.abs(n) <= MAX_AMOUNT, "Amount too large").describe("DZD, positive = credit, negative = debit"),
  },
  preview: async (a, ctx) => {
    const wallet = await findRiderWallet(a.user_id);
    if (!wallet && !(await riderExists(a.user_id))) throw new Error("Rider not found.");
    const limit = await adjustLimit();
    const balance = Number(wallet?.balance ?? 0);
    const refusal = adjustRefusal(checkAdjust({ staffRole: ctx.staffRole, amount: a.amount, limit, balance }));
    if (refusal) throw new Error(refusal.body.error);
    return {
      current: { balance, held: Number(wallet?.held ?? 0), status: wallet?.status ?? "no wallet yet", your_limit: ctx.staffRole === "super_admin" ? null : limit },
      would: { balance_after: round2(balance + a.amount), entry: { kind: "adjustment", amount: round2(a.amount), memo: a.reason } },
      side_effects: ["ledger entry (kind adjustment) via blink_wallet_post", "finance_audit_events wallet.adjust", "notifies the rider"],
    };
  },
  apply: async (a, ctx) => {
    const r = unwrap(await adjustRiderWallet({ actorId: ctx.user.id, staffRole: ctx.staffRole, userId: a.user_id, amount: a.amount, reason: a.reason }));
    return { data: { balance: r.balance, entry_id: r.entry_id }, rowCount: 1 };
  },
});

export const freezeRiderWalletTool = defineWriteTool({
  name: "freeze_rider_wallet",
  title: "Freeze rider wallet",
  description: "Freeze a rider's Blink Cash wallet so no money moves in or out until unfrozen. The reason is stored on the wallet. Notifies the rider; audited.",
  roles: [...ROLES],
  destructive: true,
  idempotent: true,
  input: { user_id: userId },
  preview: async (a) => {
    const wallet = await findRiderWallet(a.user_id);
    if (!wallet && !(await riderExists(a.user_id))) throw new Error("Rider not found.");
    const why = walletFreezeRefusal("freeze", wallet);
    if (why) throw new Error(why);
    return {
      current: { status: wallet?.status ?? "no wallet yet", balance: Number(wallet?.balance ?? 0), held: Number(wallet?.held ?? 0) },
      would: { status: "frozen", frozen_reason: a.reason },
      side_effects: ["blink_wallets row frozen (created if missing)", "finance_audit_events wallet.freeze", "notifies the rider"],
    };
  },
  apply: async (a, ctx) => {
    const why = walletFreezeRefusal("freeze", await findRiderWallet(a.user_id));
    if (why) throw new Error(why);
    unwrap(await freezeRiderWallet(ctx.user.id, a.user_id, a.reason));
    return { data: { user_id: a.user_id, status: "frozen" }, rowCount: 1 };
  },
});

export const unfreezeRiderWalletTool = defineWriteTool({
  name: "unfreeze_rider_wallet",
  title: "Unfreeze rider wallet",
  description: "Unfreeze a rider's Blink Cash wallet so money can move again. Notifies the rider; audited.",
  roles: [...ROLES],
  idempotent: true,
  input: { user_id: userId },
  preview: async (a) => {
    const wallet = await findRiderWallet(a.user_id);
    const why = walletFreezeRefusal("unfreeze", wallet);
    if (why) throw new Error(why);
    return {
      current: { status: wallet!.status, frozen_reason: wallet!.frozen_reason, frozen_at: wallet!.frozen_at, balance: Number(wallet!.balance) },
      would: { status: "active" },
      side_effects: ["blink_wallets row set active", "finance_audit_events wallet.unfreeze", "notifies the rider"],
    };
  },
  apply: async (a, ctx) => {
    const why = walletFreezeRefusal("unfreeze", await findRiderWallet(a.user_id));
    if (why) throw new Error(why);
    unwrap(await unfreezeRiderWallet(ctx.user.id, a.user_id));
    return { data: { user_id: a.user_id, status: "active" }, rowCount: 1 };
  },
});

// ─── Writes: offers ──────────────────────────────────────────────────

const OFFER_COLS = "id, title, min_deposit, bonus_type, bonus_value, max_bonus, starts_at, ends_at, active, per_user_limit, budget, used_count, used_amount, created_at, updated_at";

async function loadOffer(id: string) {
  const { data } = must(await supabaseAdmin.from("blink_cash_offers").select(OFFER_COLS).eq("id", id).maybeSingle());
  return (data ?? null) as unknown as Row | null;
}

export const setCashOfferActive = defineWriteTool({
  name: "set_cash_offer_active",
  title: "Activate / deactivate cash offer",
  description:
    "Turn a Blink Cash deposit offer (bonus) on or off. Deactivating archives it; riders stop seeing and earning it. Reactivation re-validates the offer rules. Audited (offer.archive / offer.update).",
  roles: [...ROLES],
  idempotent: true,
  input: { offer_id: uuidField("Offer id (from list_cash_offers)"), active: z.boolean().describe("true = on, false = off/archive") },
  preview: async (a) => {
    const offer = await loadOffer(a.offer_id);
    const why = offerActiveRefusal(offer, a.active);
    if (why) throw new Error(why);
    return {
      current: offer,
      would: { active: a.active },
      side_effects: ["blink_cash_offers.active updated", `finance_audit_events ${a.active ? "offer.update" : "offer.archive"}`, "no user notification"],
    };
  },
  apply: async (a, ctx) => {
    const why = offerActiveRefusal(await loadOffer(a.offer_id), a.active);
    if (why) throw new Error(why);
    const r = unwrap(await updateOffer(ctx.user.id, a.offer_id, { active: a.active }));
    return { data: { offer_id: a.offer_id, active: Boolean(r.offer.active) }, rowCount: 1 };
  },
});

// ─── Writes: dues payments (agents + merchants) ──────────────────────

const kindField = z.enum(["agent", "merchant"]).describe("agent or merchant dues");
const DUES_TABLE = { agent: "agent_dues_payments", merchant: "merchant_dues_payments" } as const;

async function loadDues(kind: DuesKind, id: string) {
  const cols = kind === "agent"
    ? "id, agent_id, amount, fees, method, status, reference, note, created_at"
    : "id, merchant_id, store_id, amount, fees, method, status, reference, note, created_at";
  const { data } = must(await supabaseAdmin.from(DUES_TABLE[kind]).select(cols).eq("id", id).maybeSingle());
  return (data ?? null) as unknown as Row | null;
}

const duesOut = (kind: DuesKind, p: Row) => ({
  payment: { id: p.id, kind, status: p.status, amount: num(p.amount), method: p.method, reference: p.reference ?? null },
});

export const recordDuesPaymentTool = defineWriteTool({
  name: "record_dues_payment",
  title: "Record dues payment received",
  description:
    "Record money Blink received in person/transfer from an agent (party_id = agent user id) or a merchant store (party_id = store id). Booked completed at once, no fee; it lowers the dues. Notifies the payer; audited.",
  roles: [...ROLES],
  destructive: true,
  input: {
    kind: kindField,
    party_id: uuidField("Agent user id (kind=agent) or store id (kind=merchant)"),
    amount: z.number().positive().max(MAX_AMOUNT).describe("DZD received"),
    method: z.string().trim().min(1).max(40).describe("e.g. cash, ccp, baridimob, bank"),
    payment_reference: z.string().trim().max(120).optional().describe("Receipt / transfer reference"),
    note: z.string().trim().max(500).optional(),
  },
  preview: async (a) => {
    const why = duesRecordRefusal(a.method);
    if (why) throw new Error(why);
    let party: Record<string, unknown>;
    if (a.kind === "agent") {
      const [{ data: profile }, { data: shop }] = await Promise.all([
        supabaseAdmin.from("agent_profiles").select("user_id").eq("user_id", a.party_id).maybeSingle(),
        supabaseAdmin.from("agent_shops").select("id").eq("user_id", a.party_id).limit(1).maybeSingle(),
      ]);
      if (!profile && !shop) throw new Error("Agent not found.");
      const dues = await computeAgentDues(a.party_id);
      const names = await namesFor([a.party_id]);
      party = { agent: names.get(a.party_id) ?? null, total_dues: dues.total_dues, credit: dues.credit, after_total_dues: Math.max(0, round2(dues.total_dues - a.amount)) };
    } else {
      const { data: store } = must(await supabaseAdmin.from("stores").select("id, name, owner_id").eq("id", a.party_id).maybeSingle());
      const st = store as unknown as Row | null;
      if (!st?.owner_id) throw new Error("Store not found.");
      party = { store: st.name };
    }
    return {
      current: party,
      would: { new_payment: { status: "completed", amount: round2(a.amount), fees: 0, method: a.method, reference: a.payment_reference ?? null } },
      side_effects: ["dues payment row inserted as completed (dues recompute from it)", `finance_audit_events ${a.kind}_dues.record`, "notifies the payer (push + in-app)"],
    };
  },
  apply: async (a, ctx) => {
    const why = duesRecordRefusal(a.method);
    if (why) throw new Error(why);
    const r = unwrap(await recordDuesPayment(a.kind, ctx.user.id, a.party_id, { amount: a.amount, method: a.method, reference: a.payment_reference, note: a.note }));
    return { data: duesOut(a.kind, r.payment), rowCount: 1 };
  },
});

function settleTool(action: "confirm" | "reject") {
  const confirm = action === "confirm";
  return defineWriteTool({
    name: confirm ? "confirm_dues_payment" : "reject_dues_payment",
    title: confirm ? "Confirm dues payment" : "Reject dues payment",
    description: confirm
      ? "Confirm a PENDING agent/merchant dues payment submitted in the app (money received): it becomes completed and lowers the dues. Gateway payments are refused. Notifies the payer; audited."
      : "Reject a PENDING agent/merchant dues payment submitted in the app (money not received): it is cancelled with your reason. Gateway payments are refused. Notifies the payer; audited.",
    roles: [...ROLES],
    destructive: true,
    idempotent: true,
    input: { kind: kindField, payment_id: uuidField("Dues payment id (from list_dues_payments, status pending)") },
    preview: async (a) => {
      const row = await loadDues(a.kind, a.payment_id);
      const why = duesSettleRefusal(row, action);
      if (why) throw new Error(why);
      return {
        current: { ...duesOut(a.kind, row!).payment, created_at: row!.created_at, note: row!.note ?? null },
        would: { status: confirm ? "completed" : "cancelled", rejected_reason: confirm ? undefined : a.reason },
        side_effects: [`dues payment ${confirm ? "completed (dues recompute)" : "cancelled"}`, `finance_audit_events ${a.kind}_dues.${action}`, "notifies the payer (push + in-app)"],
      };
    },
    apply: async (a, ctx) => {
      const why = duesSettleRefusal(await loadDues(a.kind, a.payment_id), action);
      if (why) throw new Error(why);
      const r = unwrap(await settleDuesPayment(a.kind, ctx.user.id, a.payment_id, confirm, confirm ? undefined : a.reason));
      return { data: duesOut(a.kind, r.payment), rowCount: 1 };
    },
  });
}
export const confirmDuesPayment = settleTool("confirm");
export const rejectDuesPayment = settleTool("reject");

// ─── Writes + reads: online payments ─────────────────────────────────

const PAYMENT_COLS =
  "id, user_id, purpose, ref_id, provider, method, amount, currency, status, failure_reason, paid_at, expires_at, last_synced_at, livemode, created_at";
const paymentOut = (p: Row) => ({
  id: p.id,
  user_id: p.user_id,
  purpose: p.purpose,
  ref_id: p.ref_id,
  provider: p.provider,
  method: p.method,
  amount: num(p.amount),
  currency: p.currency,
  status: p.status,
  failure_reason: p.failure_reason ?? null,
  paid_at: p.paid_at ?? null,
  expires_at: p.expires_at ?? null,
  last_synced_at: p.last_synced_at ?? null,
  test_mode: !p.livemode,
  created_at: p.created_at,
});

const PAY_PURPOSES = ["wallet_topup", "agent_dues", "merchant_dues", "merchant_wallet_topup"] as const;
const PAY_STATUSES = ["pending", "paid", "failed", "canceled", "expired"] as const;
const PAY_PROVIDERS = ["chargily", "stripe", "satim"] as const;

export const listPayments = defineTool({
  name: "list_payments",
  title: "List online payments",
  description:
    "Online card payments (Chargily EDAHABIA/CIB, Stripe, Satim) newest first: provider, method, purpose, amount, currency, status, failure reason, test mode. No card data or checkout links. Filters: status, provider, purpose, user_id, created_from/to.",
  roles: [...ROLES],
  input: {
    status: z.enum(PAY_STATUSES).optional(),
    provider: z.enum(PAY_PROVIDERS).optional(),
    purpose: z.enum(PAY_PURPOSES).optional(),
    user_id: uuidField("Payer user id").optional(),
    created_from: createdFrom,
    created_to: createdTo,
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const { offset, from, to } = page(a);
    const r = dateRange(a.created_from, a.created_to);
    let q = supabaseAdmin.from("payments").select(PAYMENT_COLS, { count: "exact" });
    if (a.status) q = q.eq("status", a.status);
    if (a.provider) q = q.eq("provider", a.provider);
    if (a.purpose) q = q.eq("purpose", a.purpose);
    if (a.user_id) q = q.eq("user_id", a.user_id);
    if (r.gte) q = q.gte("created_at", r.gte);
    if (r.lt) q = q.lt("created_at", r.lt);
    const { data, count } = must(await q.order("created_at", { ascending: false }).range(from, to));
    const rows = data as unknown as Row[];
    const names = await namesFor(rows.map((x) => x.user_id));
    const items = rows.map((x) => ({ ...paymentOut(x), user_name: names.get(x.user_id) ?? null }));
    return { data: { currency: "DZD", ...listResult(items, count, offset) }, rowCount: items.length };
  },
});

export const getPayment = defineTool({
  name: "get_payment",
  title: "Get online payment",
  description:
    "One online payment by id: provider, method, purpose, what it pays (ref_id), amount, status, failure reason, DZD base amount, and the gateway event types received (no payloads, no card data, no checkout link).",
  roles: [...ROLES],
  input: { payment_id: uuidField("Payment id") },
  handler: async ({ payment_id }) => {
    const { data } = must(await supabaseAdmin.from("payments").select(`${PAYMENT_COLS}, provider_ref, metadata`).eq("id", payment_id).maybeSingle());
    if (!data) throw new Error("Payment not found");
    const p = data as unknown as Row;
    const [{ data: events }, names] = await Promise.all([
      supabaseAdmin.from("payment_events").select("type, received_at").eq("payment_id", payment_id).order("received_at", { ascending: false }).limit(20),
      namesFor([p.user_id]),
    ]);
    return {
      data: {
        payment: {
          ...paymentOut(p),
          user_name: names.get(p.user_id) ?? null,
          provider_ref: p.provider_ref ?? null,
          base_amount: p.metadata?.base_amount != null ? num(p.metadata.base_amount) : null,
        },
        events: events ?? [],
      },
      rowCount: 1,
    };
  },
});

export const syncPaymentTool = defineWriteTool({
  name: "sync_payment",
  title: "Re-check online payment",
  description:
    "Ask the gateway for the real state of an online payment that is not paid and update it. A card payment that arrived late is credited (deposit / dues / Flexy wallet). Audited when the status changes.",
  roles: [...ROLES],
  destructive: true,
  idempotent: true,
  input: { payment_id: uuidField("Payment id (from list_payments)") },
  preview: async (a) => {
    const { data } = must(await supabaseAdmin.from("payments").select(PAYMENT_COLS).eq("id", a.payment_id).maybeSingle());
    if (!data) throw new Error("Payment not found.");
    const p = data as unknown as Row;
    if (p.status === "paid") throw new Error("The payment is already paid: nothing to re-check.");
    return {
      current: paymentOut(p),
      would: { action: "query the gateway; status may move to paid / failed / canceled / expired, crediting the purpose when paid" },
      side_effects: ["gateway API call", "ledger credit / dues completion if the card paid", "finance_audit_events payment.sync when the status changes"],
    };
  },
  apply: async (a, ctx) => {
    const { data } = await supabaseAdmin.from("payments").select("*").eq("id", a.payment_id).maybeSingle();
    if (!data) throw new Error("Payment not found.");
    if (data.status === "paid") throw new Error("The payment is already paid: nothing to re-check.");
    // late: a re-check also credits money that arrived after the payment was closed.
    const after = await syncPayment(data, { late: true });
    if (after.status !== data.status) {
      await recordFinanceAudit({
        actorId: ctx.user.id,
        action: "payment.sync",
        targetType: "payment",
        targetId: a.payment_id,
        amount: Number(after.amount),
        details: { provider: after.provider, purpose: after.purpose, ref_id: after.ref_id, from: data.status, to: after.status },
      });
    }
    return { data: { payment: paymentOut(after), changed: after.status !== data.status }, rowCount: 1 };
  },
});

// ─── Reads: offers + Flexy ───────────────────────────────────────────

export const listCashOffers = defineTool({
  name: "list_cash_offers",
  title: "List Blink Cash offers",
  description:
    "Blink Cash deposit offers (bonuses) newest first, active and archived: title, min deposit, bonus type/value/cap (DZD or %), dates, per-user limit, budget and how much was used. Filter: active.",
  roles: [...ROLES],
  input: { active: z.boolean().optional(), limit: limitField, offset: offsetField },
  handler: async (a) => {
    const { offset, from, to } = page(a);
    let q = supabaseAdmin.from("blink_cash_offers").select(OFFER_COLS, { count: "exact" });
    if (a.active !== undefined) q = q.eq("active", a.active);
    const { data, count } = must(await q.order("created_at", { ascending: false }).range(from, to));
    const items = data as unknown as Row[];
    return { data: { currency: "DZD", ...listResult(items, count, offset) }, rowCount: items.length };
  },
});

const FLEXY_COLS =
  "id, store_id, merchant_id, kind, operator, mode, voucher_name, voucher_category, quantity, face_value, price, commission_pct, provider_amount, status, provider_status, error_code, error_message, created_at, settled_at";

export const listFlexyOrders = defineTool({
  name: "list_flexy_orders",
  title: "List Flexy orders",
  description:
    "Blink POS Flexy top-up / voucher orders newest first (DZD): kind, operator, face value, merchant price, commission, Chargily cost, status, error. No customer phone, voucher serial or key. Filters: status, kind, merchant_id, store_id, dates.",
  roles: [...ROLES],
  input: {
    status: z.enum(["pending", "sent", "failed", "rejected", "expired", "unknown", "refunded"]).optional(),
    kind: z.enum(["topup", "voucher"]).optional(),
    merchant_id: uuidField("Merchant user id").optional(),
    store_id: uuidField("Store id").optional(),
    created_from: createdFrom,
    created_to: createdTo,
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const { offset, from, to } = page(a);
    const r = dateRange(a.created_from, a.created_to);
    let q = supabaseAdmin.from("flexy_orders").select(FLEXY_COLS, { count: "exact" });
    if (a.status) q = q.eq("status", a.status);
    if (a.kind) q = q.eq("kind", a.kind);
    if (a.merchant_id) q = q.eq("merchant_id", a.merchant_id);
    if (a.store_id) q = q.eq("store_id", a.store_id);
    if (r.gte) q = q.gte("created_at", r.gte);
    if (r.lt) q = q.lt("created_at", r.lt);
    const { data, count } = must(await q.order("created_at", { ascending: false }).range(from, to));
    const items = (data as unknown as Row[]).map((x) => ({
      ...x,
      face_value: num(x.face_value),
      price: num(x.price),
      commission_pct: num(x.commission_pct),
      provider_amount: x.provider_amount == null ? null : num(x.provider_amount),
    }));
    return { data: { currency: "DZD", ...listResult(items, count, offset) }, rowCount: items.length };
  },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const FINANCE_ACTION_TOOLS: ToolDef<any>[] = [
  approveCashReview,
  rejectCashReview,
  cancelCashTransaction,
  reverseCashTransaction,
  adjustRiderWalletTool,
  freezeRiderWalletTool,
  unfreezeRiderWalletTool,
  setCashOfferActive,
  recordDuesPaymentTool,
  confirmDuesPayment,
  rejectDuesPayment,
  syncPaymentTool,
  listPayments,
  getPayment,
  listCashOffers,
  listFlexyOrders,
];
