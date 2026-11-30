// POS Flexy (mobile airtime) + cards — mounted at /pos/flexy. Chargily Pro v1 behind ONE Blink account;
// the merchant pays from their Blink Cash wallet. Money rules: lib/flexy-orders.ts + the flexy_* SQL functions.
// Off (503 flexy_unavailable) while CHARGILY_PRO_API_KEY is unset.
import type { Context } from "hono";
import { recordFinanceAudit } from "../../../lib/finance-audit";
import {
  catalogView,
  commissionPcts,
  FLEXY_ORDER_COLS,
  FlexyError,
  flexy,
  flexyEnabled,
  loadOrder,
  merchantBalance,
  placeTopup,
  placeVouchers,
  reconcileOpenOrders,
  refreshOrder,
  toOrderView,
  type FlexyOrderRow,
} from "../../../lib/flexy-orders";
import { FLEXY_MESSAGES, needsReconcile, round2 } from "../../../lib/flexy";
import { supabaseAdmin } from "../../../lib/supabase";
import wallet from "./wallet";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, router } from "../../../openapi";
import {
  FlexyBalanceSchema,
  FlexyCatalogSchema,
  FlexyErrorSchema,
  FlexyOrderSchema,
  FlexyOrdersResponse,
  FlexyRevealResponse,
  FlexyTopupResponse,
  FlexyVoucherResponse,
  flexyOrdersQuery,
  posFlexyTopupSchema,
  posFlexyVoucherSchema,
} from "../../../validators/pos-flexy";

const app = router();
app.route("/wallet", wallet);
const TAG = ["pos"];
const till = requirePosRole("manager", "cashier");
const managers = requirePosRole("manager");

const unavailable = (c: Context<any, any, any>): any => c.json({ error: FLEXY_MESSAGES.flexy_unavailable, code: "flexy_unavailable" as const }, 503);
const fail = (c: Context<any, any, any>, e: unknown): any => {
  if (e instanceof FlexyError) return c.json({ error: e.message, code: e.code }, e.status as any);
  throw e;
};
const who = (c: Context<any, any, any>) => {
  const { storeId, staff } = getPos(c);
  return { storeId, merchantId: c.get("userId") as string, staffId: (staff?.id as string | undefined) ?? null };
};
const storeName = async (storeId: string) => ((await supabaseAdmin.from("stores").select("name").eq("id", storeId).maybeSingle()).data?.name as string | undefined) ?? undefined;

const errs = {
  401: errorResponses[401],
  403: errorResponses[403],
  503: json(FlexyErrorSchema, "flexy_unavailable: the Chargily Pro key is not configured / Chargily is unreachable"),
} as const;

// ─── Balance ─────────────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/balance",
    operationId: "posFlexyBalance",
    tags: TAG,
    security: bearer,
    middleware: [till] as const,
    responses: { 200: json(FlexyBalanceSchema), ...errs },
  }),
  async (c) => {
    if (!flexyEnabled()) return unavailable(c);
    return c.json(await merchantBalance(c.get("userId")), 200);
  }
);

// ─── Catalog ─────────────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/catalog",
    operationId: "posFlexyCatalog",
    tags: TAG,
    security: bearer,
    middleware: [till] as const,
    responses: { 200: json(FlexyCatalogSchema), ...errs },
  }),
  async (c) => {
    if (!flexyEnabled()) return unavailable(c);
    try {
      const cat = await flexy().catalog();
      return c.json(catalogView(cat, await commissionPcts()), 200);
    } catch (e) {
      console.error("[flexy] catalog failed:", e instanceof Error ? e.message : e);
      return c.json({ error: FLEXY_MESSAGES.service_unavailable, code: "service_unavailable" as const }, 503);
    }
  }
);

// ─── Sell: top-up ────────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/topups",
    operationId: "posFlexyTopup",
    tags: TAG,
    security: bearer,
    middleware: [till] as const,
    request: { body: { ...json(posFlexyTopupSchema), required: true } },
    responses: {
      201: json(FlexyTopupResponse, "The order. status pending = queued at Chargily (poll GET /orders/{id}); refunded = refused, money returned"),
      400: json(FlexyErrorSchema, "code: invalid_number | operator_mismatch | invalid_amount | mode_inactive"),
      404: json(FlexyErrorSchema, "code: not_found (operator / bundle)"),
      409: json(FlexyErrorSchema, "code: insufficient_balance | wallet_frozen"),
      ...errs,
    },
  }),
  async (c) => {
    if (!flexyEnabled()) return unavailable(c);
    const body = c.req.valid("json");
    const w = who(c);
    try {
      const { order, replayed } = await placeTopup({ ...w, storeName: await storeName(w.storeId) }, body);
      return c.json({ order: toOrderView(order), replayed, balance: await merchantBalance(w.merchantId) }, 201);
    } catch (e) {
      return fail(c, e);
    }
  }
);

// ─── Sell: cards ─────────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/vouchers",
    operationId: "posFlexyVoucher",
    tags: TAG,
    security: bearer,
    middleware: [till] as const,
    request: { body: { ...json(posFlexyVoucherSchema), required: true } },
    responses: {
      201: json(FlexyVoucherResponse, "One order per card, each with its key (shown once)"),
      404: json(FlexyErrorSchema, "code: not_found"),
      409: json(FlexyErrorSchema, "code: insufficient_balance | wallet_frozen | out_of_stock"),
      ...errs,
    },
  }),
  async (c) => {
    if (!flexyEnabled()) return unavailable(c);
    const body = c.req.valid("json");
    const w = who(c);
    try {
      const results = await placeVouchers({ ...w, storeName: await storeName(w.storeId) }, body);
      return c.json({ orders: results.map((r) => toOrderView(r.order, { revealKey: true })), balance: await merchantBalance(w.merchantId) }, 201);
    } catch (e) {
      return fail(c, e);
    }
  }
);

// ─── History ─────────────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/orders",
    operationId: "posFlexyOrders",
    tags: TAG,
    security: bearer,
    middleware: [till] as const,
    request: { query: flexyOrdersQuery },
    responses: { 200: json(FlexyOrdersResponse), ...errs },
  }),
  async (c) => {
    if (!flexyEnabled()) return unavailable(c);
    const { storeId } = getPos(c);
    const q = c.req.valid("query");
    const apply = <T extends { eq: any; gte: any; lt: any }>(b: T): T => {
      let x: any = b.eq("store_id", storeId);
      if (q.status) x = x.eq("status", q.status);
      if (q.kind) x = x.eq("kind", q.kind);
      if (q.from) x = x.gte("created_at", q.from);
      if (q.to) x = x.lt("created_at", q.to);
      return x;
    };
    const from = (q.page - 1) * q.page_size;
    const { data, count, error } = await apply(supabaseAdmin.from("flexy_orders").select(FLEXY_ORDER_COLS, { count: "exact" })).order("created_at", { ascending: false }).range(from, from + q.page_size - 1);
    if (error) throw new Error(`[flexy] orders read failed: ${error.message}`);

    // Delivered totals over the whole filtered range (capped: a day / week of till sales).
    const { data: sentRows } = await apply(supabaseAdmin.from("flexy_orders").select("face_value, price").eq("status", "sent")).limit(5000);
    let sold = 0;
    let cost = 0;
    for (const r of (sentRows ?? []) as { face_value: number | string; price: number | string }[]) {
      sold += Number(r.face_value);
      cost += Number(r.price);
    }

    const rows = (data ?? []) as FlexyOrderRow[];
    // Lightweight reconcile-on-read: open orders older than 2 min are re-checked in the background.
    if (rows.some((o) => needsReconcile(o))) void reconcileOpenOrders(storeId);

    return c.json(
      {
        orders: rows.map((o) => toOrderView(o)),
        total: count ?? rows.length,
        page: q.page,
        page_size: q.page_size,
        totals: { count: sentRows?.length ?? 0, sold: round2(sold), cost: round2(cost), profit: round2(sold - cost) },
      },
      200
    );
  }
);

// ─── One order (the status screen polls this) ────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/orders/{id}",
    operationId: "posFlexyOrder",
    tags: TAG,
    security: bearer,
    middleware: [till] as const,
    request: { params: IdParam },
    responses: { 200: json(FlexyOrderSchema), 404: errorResponses[404], ...errs },
  }),
  async (c) => {
    if (!flexyEnabled()) return unavailable(c);
    const { storeId } = getPos(c);
    let order = await loadOrder(c.req.valid("param").id, storeId);
    if (!order) return c.json({ error: "Order not found" }, 404);
    // Reconcile on read once it has been open for > 2 min.
    if (needsReconcile(order)) order = await refreshOrder(order);
    return c.json(toOrderView(order), 200);
  }
);

app.openapi(
  createRoute({
    method: "post",
    path: "/orders/{id}/refresh",
    operationId: "posFlexyRefreshOrder",
    tags: TAG,
    security: bearer,
    middleware: [managers] as const,
    request: { params: IdParam },
    responses: { 200: json(FlexyOrderSchema, "The order after asking Chargily"), 404: errorResponses[404], ...errs },
  }),
  async (c) => {
    if (!flexyEnabled()) return unavailable(c);
    const { storeId } = getPos(c);
    const order = await loadOrder(c.req.valid("param").id, storeId);
    if (!order) return c.json({ error: "Order not found" }, 404);
    return c.json(toOrderView(await refreshOrder(order)), 200);
  }
);

// ─── Reveal a card key (owner / manager, audited) ────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/orders/{id}/reveal",
    operationId: "posFlexyRevealKey",
    tags: TAG,
    security: bearer,
    middleware: [managers] as const,
    request: { params: IdParam },
    responses: { 200: json(FlexyRevealResponse), 404: errorResponses[404], ...errs },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const order = await loadOrder(c.req.valid("param").id, storeId);
    if (!order || order.kind !== "voucher" || !order.voucher_key) return c.json({ error: "Order not found" }, 404);
    // The audit row never carries the key.
    await recordFinanceAudit({
      actorId: c.get("userId"),
      action: "flexy.reveal_key",
      targetType: "flexy_order",
      targetId: order.id,
      details: { store_id: storeId, staff_id: staff?.id ?? null, voucher: order.voucher_name },
    });
    return c.json({ voucher_key: order.voucher_key, voucher_serial: order.voucher_serial }, 200);
  }
);

export default app;
