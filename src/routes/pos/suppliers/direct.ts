import { notifyLowStock } from "../../../lib/low-stock";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import { PosDirectPurchaseListResponse, PosDirectPurchaseResponse, posDirectPurchaseBody } from "../../../validators/pos-suppliers";
import { actor, callRpc, gate } from "./shared";

// Direct ("cash and carry") purchases: immediate stock-in on the Blink store's products.
const app = router();
const SELECT = "*, items:pos_direct_purchase_items(*)";
const errs = { 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: errorResponses[409] };

const listRoute = createRoute({
  method: "get",
  path: "/direct-purchases",
  operationId: "posListDirectPurchases",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  responses: { 200: json(PosDirectPurchaseListResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
});
app.openapi(listRoute, async (c) => {
  const { data, error } = await supabaseAdmin
    .from("pos_direct_purchases")
    .select(SELECT)
    .eq("store_id", getPos(c).storeId)
    .order("purchase_date", { ascending: false });
  if (error) return c.json({ error: "Failed to fetch direct purchases." }, 400);
  return c.json({ purchases: (data ?? []) as any[] }, 200);
});

const createDirect = createRoute({
  method: "post",
  path: "/direct-purchases",
  operationId: "posCreateDirectPurchase",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { body: { ...json(posDirectPurchaseBody), required: true } },
  responses: { 201: json(PosDirectPurchaseResponse), ...errs },
});
app.openapi(createDirect, async (c) => {
  const b = c.req.valid("json");
  const storeId = getPos(c).storeId;
  const a = actor(c);
  const r = await callRpc<string>("pos_direct_purchase_create", {
    p_store_id: storeId, p_vendor: b.vendor_name ?? null, p_notes: b.notes ?? null,
    p_items: b.items, p_staff_id: a.staff_id, p_actor: a.actor_user_id,
  });
  if ("fail" in r) return c.json({ error: r.fail.error, code: r.fail.code }, r.fail.status);
  const { data } = await supabaseAdmin.from("pos_direct_purchases").select(SELECT).eq("id", r.data).eq("store_id", storeId).single();
  return c.json({ purchase: data as any }, 201);
});

const deleteDirect = createRoute({
  method: "delete",
  path: "/direct-purchases/{id}",
  operationId: "posDeleteDirectPurchase",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: IdParam },
  responses: { 200: json(OkSchema), ...errs },
});
app.openapi(deleteDirect, async (c) => {
  const storeId = getPos(c).storeId;
  const r = await callRpc<{ product_id: string; before: number }[]>("pos_direct_purchase_delete", {
    p_store_id: storeId, p_id: c.req.valid("param").id,
  });
  if ("fail" in r) return c.json({ error: r.fail.error, code: r.fail.code }, r.fail.status);
  // Reversing the stock-in lowers stock — same alert path as a sale.
  await notifyLowStock(storeId, (r.data ?? []).map((x) => ({ productId: x.product_id, before: Number(x.before) })));
  return c.json({ success: true }, 200);
});

export default app;
