// Staff credit / debit of a MERCHANT's Blink Cash wallet (kind `adjustment`). One code path for the
// admin route (POST /blink-cash/admin/merchant-wallets/{user_id}/adjust) and the staff MCP tool:
// limit + balance rules, the blink_wallet_post ledger call and the finance_audit_events row.
import { randomUUID } from "node:crypto";
import { checkAdjust, mapWalletError, round2, type AdjustDecision } from "./blink-cash-admin";
import { recordFinanceAudit } from "./finance-audit";
import { supabaseAdmin } from "./supabase";

export interface MerchantAdjustInput {
  actor: { id: string; staff_role: string | null | undefined };
  userId: string;
  amount: number;
  reason: string;
}

export type MerchantAdjustFailure = { ok: false; status: 400 | 403 | 404 | 409; body: { error: string; code?: string } };

export async function adjustLimit(): Promise<number> {
  const { data } = await supabaseAdmin.from("blink_cash_settings").select("adjust_limit_finance_admin").eq("id", true).maybeSingle();
  const v = Number(data?.adjust_limit_finance_admin);
  return Number.isFinite(v) ? v : 50000;
}

/** The user-facing message of a refused adjustment. */
export function adjustDecisionMessage(code: Extract<AdjustDecision, { ok: false }>["code"]): string {
  return code === "adjust_limit_exceeded"
    ? "This adjustment is above your limit. Ask a super admin."
    : code === "insufficient_funds"
      ? "The wallet balance cannot go below 0"
      : "Invalid amount";
}

/** Validate WITHOUT writing: the merchant exists, the amount is allowed for this staff role. */
export async function checkMerchantAdjust(i: MerchantAdjustInput): Promise<
  MerchantAdjustFailure | { ok: true; allowNegative: boolean; balance: number; limit: number; frozen: boolean }
> {
  const { data: store } = await supabaseAdmin.from("stores").select("id").eq("owner_id", i.userId).limit(1).maybeSingle();
  if (!store) return { ok: false, status: 404, body: { error: "Merchant not found" } };
  const { data: wallet } = await supabaseAdmin.from("blink_wallets").select("balance, status").eq("user_id", i.userId).eq("role", "merchant").maybeSingle();
  const balance = Number(wallet?.balance ?? 0);
  const limit = await adjustLimit();
  const decision = checkAdjust({ staffRole: i.actor.staff_role, amount: i.amount, limit, balance });
  if (!decision.ok) return { ok: false, status: decision.status, body: { error: adjustDecisionMessage(decision.code), code: decision.code } };
  return { ok: true, allowNegative: decision.allowNegative, balance, limit, frozen: wallet?.status === "frozen" };
}

/** Post the adjustment and audit it. */
export async function adjustMerchantWallet(i: MerchantAdjustInput): Promise<MerchantAdjustFailure | { ok: true; balance: number; entry_id: string | null }> {
  const checked = await checkMerchantAdjust(i);
  if (!checked.ok) return checked;

  const idem = `adjust:${randomUUID()}`;
  const { data, error } = await supabaseAdmin.rpc("blink_wallet_post", {
    p_user: i.userId,
    p_role: "merchant",
    p_amount: round2(i.amount),
    p_kind: "adjustment",
    p_idem: idem,
    p_ref_type: "staff",
    p_memo: i.reason,
    p_actor: i.actor.id,
    p_allow_negative: checked.allowNegative,
  });
  if (error) {
    const mapped = mapWalletError(error);
    if (mapped) return { ok: false, status: mapped.status, body: mapped.body };
    throw new Error(`[blink-cash-admin] blink_wallet_post failed: ${error.message}`);
  }
  const r = data as { id?: string; balance_after?: number | string } | null;
  const balance = Number(r?.balance_after ?? 0);
  await recordFinanceAudit({
    actorId: i.actor.id,
    action: "merchant_wallet.adjust",
    targetType: "wallet",
    targetId: i.userId,
    amount: round2(i.amount),
    reason: i.reason,
    details: { entry_id: r?.id ?? null, idempotency_key: idem, balance_after: balance, role: "merchant", staff_role: i.actor.staff_role },
  });
  return { ok: true, balance, entry_id: r?.id ?? null };
}
