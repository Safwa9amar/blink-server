// POS: the merchant's Flexy wallet (Blink Cash, role merchant) — mounted at /pos/flexy/wallet. OWNER ONLY
// (a cashier / manager token gets 403 pos_role_denied). The merchant funds it online through Chargily Pay
// (payment purpose `merchant_wallet_topup`); staff can also credit it from the dashboard (kind `adjustment`).
import { randomUUID } from "node:crypto";
import type { MethodId } from "../../../lib/payments/core";
import { enabledMethods } from "../../../lib/payments/registry";
import { gatewayFees, gatewayRefusal, PaymentStartError, refreshIfPending, startCheckout } from "../../../lib/payments/service";
import { quoteBlinkCashFee } from "../../../lib/pricing/fees";
import { TOPUP_MAX, TOPUP_MIN, topupMetadata, topupQuote, validTopupAmount } from "../../../lib/merchant-wallet";
import { merchantBalance } from "../../../lib/flexy-orders";
import { supabaseAdmin } from "../../../lib/supabase";
import { requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import {
  MerchantEntriesQuery,
  MerchantEntriesResponse,
  MerchantTopupBody,
  MerchantTopupErrorSchema,
  MerchantTopupOptions,
  MerchantTopupQuoteQuery,
  MerchantTopupQuoteResponse,
  MerchantTopupResponse,
  MerchantTopupStatus,
  TopupIdParam,
} from "../../../validators/pos-flexy-wallet";

const app = router();
const TAG = ["pos"];
/** No roles listed = the owner only (posRoleAllowed passes `staff === null` alone). */
const owner = requirePosRole();

const errs = { 401: errorResponses[401], 403: errorResponses[403] } as const;
const unavailable = { error: "Online top-up is not available right now", code: "topup_unavailable" as const };

/** The amount + fee the merchant is quoted: the Blink Cash deposit fee, rounded up to a whole dinar for Chargily. */
async function quote(userId: string, amount: number, method: MethodId) {
  const q = await quoteBlinkCashFee({ type: "deposit", amount, riderId: userId });
  return topupQuote(amount, gatewayFees(method, amount, q.fees));
}

// ─── What the page can offer (methods the registry allows THIS user) ───
app.openapi(
  createRoute({
    method: "get",
    path: "/topup-options",
    operationId: "posFlexyWalletTopupOptions",
    tags: TAG,
    security: bearer,
    middleware: [owner] as const,
    responses: { 200: json(MerchantTopupOptions), 503: json(MerchantTopupErrorSchema, "code: topup_unavailable (no gateway method is enabled for this account)"), ...errs },
  }),
  async (c) => {
    const methods = enabledMethods(c.get("userId")).map((m) => ({ id: m.id, label: m.label, min_amount: m.min_amount }));
    if (!methods.length) return c.json(unavailable, 503);
    return c.json({ min: TOPUP_MIN, max: TOPUP_MAX, quick_amounts: [1000, 2000, 5000, 10000, 20000], methods }, 200);
  }
);

// ─── Fee preview ("You pay X incl. Y fees · wallet receives Z") ───────
app.openapi(
  createRoute({
    method: "get",
    path: "/topup-quote",
    operationId: "posFlexyWalletTopupQuote",
    tags: TAG,
    security: bearer,
    middleware: [owner] as const,
    request: { query: MerchantTopupQuoteQuery },
    responses: { 200: json(MerchantTopupQuoteResponse), 400: json(MerchantTopupErrorSchema, "code: invalid_amount | method_unavailable | online_min_amount"), ...errs },
  }),
  async (c) => {
    const { amount, method } = c.req.valid("query");
    if (!validTopupAmount(amount)) return c.json({ error: `The amount must be a whole number between ${TOPUP_MIN} and ${TOPUP_MAX} DZD`, code: "invalid_amount" as const }, 400);
    const refusal = gatewayRefusal(method, c.get("userId"), amount);
    if (refusal) return c.json(refusal, 400);
    return c.json(await quote(c.get("userId"), amount, method), 200);
  }
);

// ─── Start a top-up ──────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/topups",
    operationId: "posFlexyWalletTopup",
    tags: TAG,
    security: bearer,
    middleware: [owner] as const,
    request: { body: { ...json(MerchantTopupBody), required: true } },
    responses: {
      201: json(MerchantTopupResponse, "Send the merchant to checkout_url; they come back to {POS_PUBLIC_URL}/flexy/wallet?payment=<payment_id>"),
      400: json(MerchantTopupErrorSchema, "code: invalid_amount | method_unavailable | online_min_amount"),
      502: json(MerchantTopupErrorSchema, "code: gateway_error (nothing was charged)"),
      503: json(MerchantTopupErrorSchema, "code: topup_unavailable"),
      ...errs,
    },
  }),
  async (c) => {
    const userId = c.get("userId");
    const { amount, method, locale } = c.req.valid("json");
    if (!validTopupAmount(amount)) return c.json({ error: `The amount must be a whole number between ${TOPUP_MIN} and ${TOPUP_MAX} DZD`, code: "invalid_amount" as const }, 400);
    if (!enabledMethods(userId).length) return c.json(unavailable, 503);
    const refusal = gatewayRefusal(method, userId, amount);
    if (refusal) return c.json(refusal, 400);

    const q = await quote(userId, amount, method);

    // A double submit re-opens the checkout that is already waiting instead of starting another.
    const { data: open } = await supabaseAdmin
      .from("payments")
      .select("id, method, checkout_url, expires_at, metadata")
      .eq("user_id", userId)
      .eq("purpose", "merchant_wallet_topup")
      .eq("status", "pending")
      .eq("method", method)
      .gt("expires_at", new Date().toISOString())
      .not("checkout_url", "is", null)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (open && Number((open.metadata as any)?.credit_amount) === q.amount && Number((open.metadata as any)?.total) === q.total) {
      return c.json({ payment_id: open.id as string, checkout_url: open.checkout_url as string, ...q }, 201);
    }

    try {
      const payment = await startCheckout({
        userId,
        purpose: "merchant_wallet_topup",
        refId: randomUUID(),
        amount: q.total,
        method,
        locale,
        description: "Blink Flexy wallet",
        metadata: topupMetadata(q),
      });
      return c.json({ payment_id: payment.id as string, checkout_url: payment.checkout_url as string, ...q }, 201);
    } catch (e) {
      if (e instanceof PaymentStartError && e.code === "method_unavailable") return c.json({ error: e.message, code: "method_unavailable" as const }, 400);
      return c.json({ error: (e as Error).message, code: "gateway_error" as const }, 502);
    }
  }
);

// ─── Status (the return page polls this) ─────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/topups/{payment_id}",
    operationId: "posFlexyWalletTopupStatus",
    tags: TAG,
    security: bearer,
    middleware: [owner] as const,
    request: { params: TopupIdParam },
    responses: { 200: json(MerchantTopupStatus), 404: errorResponses[404], ...errs },
  }),
  async (c) => {
    const userId = c.get("userId");
    const { payment_id } = c.req.valid("param");
    const { data } = await supabaseAdmin.from("payments").select("*").eq("id", payment_id).eq("user_id", userId).eq("purpose", "merchant_wallet_topup").maybeSingle();
    if (!data) return c.json({ error: "Payment not found" }, 404);
    // Re-checks Chargily when still pending (so the page does not depend on the webhook).
    const p = await refreshIfPending(data);
    const m = (p.metadata ?? {}) as Record<string, any>;
    return c.json(
      {
        payment_id: p.id as string,
        status: p.status as "pending" | "paid" | "failed" | "canceled" | "expired",
        method: p.method as string,
        amount: Number(m.credit_amount ?? 0),
        fees: Number(m.fees ?? 0),
        total: Number(m.total ?? 0),
        failure_reason: (p.failure_reason ?? null) as string | null,
        created_at: p.created_at as string,
        paid_at: (p.paid_at ?? null) as string | null,
        balance: (await merchantBalance(userId)).balance,
      },
      200
    );
  }
);

// ─── The merchant's own ledger ───────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/entries",
    operationId: "posFlexyWalletEntries",
    tags: TAG,
    security: bearer,
    middleware: [owner] as const,
    request: { query: MerchantEntriesQuery },
    responses: { 200: json(MerchantEntriesResponse), ...errs },
  }),
  async (c) => {
    const userId = c.get("userId");
    const { page, limit, direction } = c.req.valid("query");
    const bal = await merchantBalance(userId);
    const wallet = { balance: bal.balance, held: bal.held, available: bal.available, frozen: bal.frozen };
    const { data: w } = await supabaseAdmin.from("blink_wallets").select("id").eq("user_id", userId).eq("role", "merchant").maybeSingle();
    if (!w) return c.json({ items: [], total: 0, page, limit, ...wallet }, 200);

    const from = (page - 1) * limit;
    let q = supabaseAdmin
      .from("blink_wallet_entries")
      .select("id, kind, amount, balance_after, memo, ref_type, ref_id, created_at", { count: "exact" })
      .eq("wallet_id", w.id);
    if (direction === "in") q = q.gt("amount", 0);
    if (direction === "out") q = q.lt("amount", 0);
    const { data, count, error } = await q
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, from + limit - 1);
    if (error) throw new Error(`[flexy-wallet] entries read failed: ${error.message}`);
    const rows = data ?? [];

    // Flexy lines show what was sold ("Flexy Mobilis 0555…"): look the orders up in one query.
    const orderIds = rows.filter((r) => r.ref_type === "flexy_order" && r.ref_id).map((r) => r.ref_id as string);
    const orders = new Map<string, { kind: string; operator: string | null; phone: string | null; voucher_name: string | null }>();
    if (orderIds.length) {
      const { data: os } = await supabaseAdmin.from("flexy_orders").select("id, kind, operator, phone, voucher_name").in("id", orderIds).eq("merchant_id", userId);
      for (const o of os ?? []) orders.set(o.id as string, o as any);
    }

    // What happened behind the other lines: the online order an earning came from, the cash request of a withdrawal.
    // The lines are this merchant's own wallet, so are their references; a failed lookup only leaves a line without its detail.
    const refIds = (type: string) => [...new Set(rows.filter((r) => r.ref_type === type && r.ref_id).map((r) => r.ref_id as string))];
    const storeOrders = new Map<string, { id: string; type: string; store_name: string | null; subtotal: number | null; status: string | null }>();
    const storeOrderIds = refIds("order");
    if (storeOrderIds.length) {
      const { data: os } = await supabaseAdmin.from("orders").select("id, type, store_name, subtotal, status").in("id", storeOrderIds);
      for (const o of os ?? [])
        storeOrders.set(o.id as string, {
          id: o.id as string,
          type: o.type as string,
          store_name: (o.store_name ?? null) as string | null,
          subtotal: o.subtotal == null ? null : Number(o.subtotal),
          status: (o.status ?? null) as string | null,
        });
    }
    type TxRef = { id: string; type: string; status: string; method: string | null; amount: number; fees: number; total: number; completed_at: string | null; shop_name: string | null };
    const txs = new Map<string, TxRef>();
    const txIds = refIds("transaction");
    if (txIds.length) {
      const { data: ts } = await supabaseAdmin
        .from("transactions")
        .select("id, type, status, method, amount, fees, total, completed_at, shop_id")
        .in("id", txIds)
        .eq("user_id", userId)
        .eq("wallet_role", "merchant");
      const shopIds = [...new Set((ts ?? []).map((t) => t.shop_id as string | null).filter((s): s is string => !!s))];
      const shopNames = new Map<string, string>();
      if (shopIds.length) {
        const { data: shops } = await supabaseAdmin.from("agent_shops").select("id, shop_name").in("id", shopIds);
        for (const s of shops ?? []) if (s.shop_name) shopNames.set(s.id as string, s.shop_name as string);
      }
      for (const t of ts ?? [])
        txs.set(t.id as string, {
          id: t.id as string,
          type: t.type as string,
          status: t.status as string,
          method: (t.method ?? null) as string | null,
          amount: Number(t.amount),
          fees: Number(t.fees),
          total: Number(t.total),
          completed_at: (t.completed_at ?? null) as string | null,
          shop_name: t.shop_id ? (shopNames.get(t.shop_id as string) ?? null) : null,
        });
    }

    return c.json(
      {
        items: rows.map((r) => ({
          id: r.id as string,
          kind: r.kind as string,
          amount: Number(r.amount),
          balance_after: Number(r.balance_after),
          memo: (r.memo ?? null) as string | null,
          created_at: r.created_at as string,
          order: r.ref_type === "flexy_order" && r.ref_id ? (orders.get(r.ref_id as string) ?? null) : null,
          store_order: r.ref_type === "order" && r.ref_id ? (storeOrders.get(r.ref_id as string) ?? null) : null,
          transaction: r.ref_type === "transaction" && r.ref_id ? (txs.get(r.ref_id as string) ?? null) : null,
        })),
        total: count ?? rows.length,
        page,
        limit,
        ...wallet,
      },
      200
    );
  }
);

export default app;
