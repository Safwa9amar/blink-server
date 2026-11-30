// Staff side of Blink POS Flexy: fund a MERCHANT's Blink Cash wallet (a merchant has no balance until staff
// credit it: cash / transfer received), read it, see Blink's own Chargily Pro balance, set the merchant
// commission. Tagged admin-* so orval skips it; every write is audited.
import { randomUUID } from "node:crypto";
import { checkAdjust, round2 } from "../../lib/blink-cash-admin";
import { flexy, flexyEnabled } from "../../lib/flexy-orders";
import { recordFinanceAudit } from "../../lib/finance-audit";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, json, router, z } from "../../openapi";
import { AdjustWalletBody, AdjustWalletResponse, UserIdParam } from "../../validators/blink-cash-admin";
import { callRpc, staff } from "./admin-shared";

const app = router();
const TAG = ["admin-blink-cash"];

const adjustLimit = async () => {
  const { data } = await supabaseAdmin.from("blink_cash_settings").select("adjust_limit_finance_admin").eq("id", true).maybeSingle();
  const v = Number(data?.adjust_limit_finance_admin);
  return Number.isFinite(v) ? v : 50000;
};

// Credit / debit a merchant wallet (kind `adjustment`, shown with the reason).
app.openapi(
  createRoute({
    method: "post",
    path: "/admin/merchant-wallets/{user_id}/adjust",
    operationId: "adjustMerchantBlinkCashWalletAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { params: UserIdParam, body: { ...json(AdjustWalletBody), required: true } },
    responses: { 200: json(AdjustWalletResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: errorResponses[409] },
  }),
  async (c) => {
    const actor = c.get("user");
    const { user_id } = c.req.valid("param");
    const { amount, reason } = c.req.valid("json");

    const { data: store } = await supabaseAdmin.from("stores").select("id").eq("owner_id", user_id).limit(1).maybeSingle();
    if (!store) return c.json({ error: "Merchant not found" }, 404);
    const { data: wallet } = await supabaseAdmin.from("blink_wallets").select("balance").eq("user_id", user_id).eq("role", "merchant").maybeSingle();

    const decision = checkAdjust({ staffRole: actor.staff_role, amount, limit: await adjustLimit(), balance: Number(wallet?.balance ?? 0) });
    if (!decision.ok) {
      const error = decision.code === "adjust_limit_exceeded" ? "This adjustment is above your limit. Ask a super admin." : decision.code === "insufficient_funds" ? "The wallet balance cannot go below 0" : "Invalid amount";
      return decision.status === 403 ? c.json({ error, code: decision.code }, 403) : decision.status === 409 ? c.json({ error, code: decision.code }, 409) : c.json({ error, code: decision.code }, 400);
    }

    const idem = `adjust:${randomUUID()}`;
    const r = await callRpc<{ id?: string; balance_after?: number | string } | null>("blink_wallet_post", {
      p_user: user_id,
      p_role: "merchant",
      p_amount: round2(amount),
      p_kind: "adjustment",
      p_idem: idem,
      p_ref_type: "staff",
      p_memo: reason,
      p_actor: actor.id,
      p_allow_negative: decision.allowNegative,
    });
    if (!r.ok) return r.status === 404 ? c.json(r.body, 404) : c.json(r.body, 409);
    const balance = Number(r.data?.balance_after ?? 0);
    await recordFinanceAudit({
      actorId: actor.id,
      action: "merchant_wallet.adjust",
      targetType: "wallet",
      targetId: user_id,
      amount: round2(amount),
      reason,
      details: { entry_id: r.data?.id ?? null, idempotency_key: idem, balance_after: balance, role: "merchant", staff_role: actor.staff_role },
    });
    return c.json({ ok: true as const, balance, entry_id: r.data?.id ?? null }, 200);
  }
);

// A merchant wallet + its latest entries (flexy_purchase / flexy_refund / adjustment).
app.openapi(
  createRoute({
    method: "get",
    path: "/admin/merchant-wallets/{user_id}",
    operationId: "getMerchantBlinkCashWalletAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { params: UserIdParam },
    responses: {
      200: json(z.object({ balance: z.number(), held: z.number(), status: z.string(), entries: z.array(z.record(z.string(), z.unknown())) }).openapi("MerchantWalletAdmin")),
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
    },
  }),
  async (c) => {
    const { user_id } = c.req.valid("param");
    const { data: w } = await supabaseAdmin.from("blink_wallets").select("id, balance, held, status").eq("user_id", user_id).eq("role", "merchant").maybeSingle();
    if (!w) return c.json({ error: "Wallet not found" }, 404);
    const { data: entries } = await supabaseAdmin.from("blink_wallet_entries").select("*").eq("wallet_id", w.id).order("created_at", { ascending: false }).limit(100);
    return c.json({ balance: Number(w.balance), held: Number(w.held), status: w.status as string, entries: (entries ?? []) as Record<string, unknown>[] }, 200);
  }
);

// Blink's own Chargily Pro balance (what the merchants' purchases draw down). Chargily reports CENTS.
app.openapi(
  createRoute({
    method: "get",
    path: "/admin/flexy/balance",
    operationId: "getFlexyProviderBalanceAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    responses: {
      200: json(z.object({ balance: z.number(), bonus: z.number() }).openapi("FlexyProviderBalance", { description: "DZD (Chargily's cents / 100)" })),
      401: errorResponses[401],
      403: errorResponses[403],
      503: json(z.object({ error: z.string() }), "Flexy off / Chargily unreachable"),
    },
  }),
  async (c) => {
    if (!flexyEnabled()) return c.json({ error: "flexy_unavailable" }, 503);
    try {
      const b = await flexy().client.getBalance();
      return c.json({ balance: round2(b.balance / 100), bonus: round2(b.bonus / 100) }, 200);
    } catch {
      return c.json({ error: "Chargily Pro unreachable" }, 503);
    }
  }
);

// Merchant commission (% off the face value), per kind. null = env FLEXY_MERCHANT_COMMISSION_PCT.
const Settings = z
  .object({ topup: z.number().min(0).lt(100).nullable(), voucher: z.number().min(0).lt(100).nullable() })
  .openapi("FlexySettings");

app.openapi(
  createRoute({
    method: "get",
    path: "/admin/flexy/settings",
    operationId: "getFlexySettingsAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    responses: { 200: json(Settings), 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { data } = await supabaseAdmin.from("flexy_settings").select("kind, commission_pct");
    const by = Object.fromEntries((data ?? []).map((r) => [r.kind, r.commission_pct == null ? null : Number(r.commission_pct)]));
    return c.json({ topup: by.topup ?? null, voucher: by.voucher ?? null }, 200);
  }
);

app.openapi(
  createRoute({
    method: "put",
    path: "/admin/flexy/settings",
    operationId: "updateFlexySettingsAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { body: { ...json(Settings), required: true } },
    responses: { 200: json(Settings), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const actor = c.get("user");
    const body = c.req.valid("json");
    for (const kind of ["topup", "voucher"] as const) {
      const { error } = await supabaseAdmin.from("flexy_settings").upsert({ kind, commission_pct: body[kind], updated_by: actor.id, updated_at: new Date().toISOString() }, { onConflict: "kind" });
      if (error) throw new Error(`[flexy] settings write failed: ${error.message}`);
    }
    await recordFinanceAudit({ actorId: actor.id, action: "flexy.settings", targetType: "flexy_settings", targetId: "commission", details: body });
    return c.json(body, 200);
  }
);

export default app;
