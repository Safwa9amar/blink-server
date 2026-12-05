import { getPos } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import {
  PosPurchaseOrderResponse,
  posPurchaseOrderBody,
  posPurchaseOrderUpdateBody,
  posReceiveBody,
} from "../../../validators/pos-suppliers";
import { paymentArg, paymentProblem } from "../../../lib/pos-purchase-lookup";
import { aggregateReceipts, orderTotal } from "../../../lib/pos-purchases";
import { actor, callRpc, gate, loadPurchaseOrder, toTimestamp } from "./shared";

// Purchase orders. The supplier is charged only for what is received (not at creation);
// receiving raises store_products.stock, sets cost_price and logs price history — all in
// pos_purchase_order_receive (one transaction, row locks).
const app = router();
const errs = { 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: errorResponses[409] };

const createRoute_ = createRoute({
  method: "post",
  path: "/purchase-orders",
  operationId: "posCreatePurchaseOrder",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { body: { ...json(posPurchaseOrderBody), required: true } },
  responses: { 201: json(PosPurchaseOrderResponse), ...errs },
});
app.openapi(createRoute_, async (c) => {
  const b = c.req.valid("json");
  const storeId = getPos(c).storeId;
  const a = actor(c);
  if (b.payment && !b.receive_now) return c.json({ error: "A payment can only be recorded when the order is received now.", code: "payment_requires_receive_now" }, 400);
  if (b.receive_now) {
    if (paymentProblem(b.payment, orderTotal(b.items))) return c.json({ error: "Amount must be positive and not more than the order total.", code: "invalid_amount" }, 400);
    const rr = await callRpc<string>("pos_purchase_order_create_received", {
      p_store_id: storeId,
      p_supplier_id: b.supplier_id,
      p_expected: toTimestamp(b.expected_delivery_date),
      p_notes: b.notes ?? null,
      p_items: b.items,
      p_payment: paymentArg(b.payment),
      p_staff_id: a.staff_id,
      p_actor: a.actor_user_id,
    });
    if ("fail" in rr) return c.json({ error: rr.fail.error, code: rr.fail.code }, rr.fail.status);
    return c.json({ purchase_order: await loadPurchaseOrder(storeId, rr.data) }, 201);
  }
  const r = await callRpc<string>("pos_purchase_order_create", {
    p_store_id: storeId,
    p_supplier_id: b.supplier_id,
    p_expected: toTimestamp(b.expected_delivery_date),
    p_notes: b.notes ?? null,
    p_items: b.items,
    p_staff_id: a.staff_id,
    p_actor: a.actor_user_id,
  });
  if ("fail" in r) return c.json({ error: r.fail.error, code: r.fail.code }, r.fail.status);
  const po = await loadPurchaseOrder(storeId, r.data);
  return c.json({ purchase_order: po }, 201);
});

const updateRoute = createRoute({
  method: "patch",
  path: "/purchase-orders/{id}",
  operationId: "posUpdatePurchaseOrder",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: IdParam, body: { ...json(posPurchaseOrderUpdateBody), required: true } },
  responses: { 200: json(PosPurchaseOrderResponse), ...errs },
});
app.openapi(updateRoute, async (c) => {
  const { id } = c.req.valid("param");
  const b = c.req.valid("json");
  const storeId = getPos(c).storeId;
  const r = await callRpc("pos_purchase_order_update", {
    p_store_id: storeId, p_po_id: id, p_expected: toTimestamp(b.expected_delivery_date), p_notes: b.notes ?? null, p_items: b.items,
  });
  if ("fail" in r) return c.json({ error: r.fail.error, code: r.fail.code }, r.fail.status);
  return c.json({ purchase_order: await loadPurchaseOrder(storeId, id) }, 200);
});

const getRoute = createRoute({
  method: "get",
  path: "/purchase-orders/{id}",
  operationId: "posGetPurchaseOrder",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: IdParam },
  responses: { 200: json(PosPurchaseOrderResponse), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
});
app.openapi(getRoute, async (c) => {
  const po = await loadPurchaseOrder(getPos(c).storeId, c.req.valid("param").id);
  if (!po) return c.json({ error: "Purchase order not found or access denied." }, 404);
  return c.json({ purchase_order: po }, 200);
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/purchase-orders/{id}",
  operationId: "posDeletePurchaseOrder",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: IdParam },
  responses: { 200: json(OkSchema), ...errs },
});
app.openapi(deleteRoute, async (c) => {
  const r = await callRpc("pos_purchase_order_delete", { p_store_id: getPos(c).storeId, p_po_id: c.req.valid("param").id });
  if ("fail" in r) return c.json({ error: r.fail.error, code: r.fail.code }, r.fail.status);
  return c.json({ success: true }, 200);
});

const receiveRoute = createRoute({
  method: "post",
  path: "/purchase-orders/{id}/receive",
  operationId: "posReceivePurchaseOrder",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: IdParam, body: { ...json(posReceiveBody), required: true } },
  responses: { 200: json(PosPurchaseOrderResponse), ...errs },
});
app.openapi(receiveRoute, async (c) => {
  const { id } = c.req.valid("param");
  const storeId = getPos(c).storeId;
  const lines = aggregateReceipts(c.req.valid("json").items);
  if (lines.length === 0) return c.json({ error: "Enter the quantity received for at least one item.", code: "nothing_to_receive" }, 400);
  const r = await callRpc("pos_purchase_order_receive", {
    p_store_id: storeId, p_po_id: id, p_lines: lines,
  });
  if ("fail" in r) return c.json({ error: r.fail.error, code: r.fail.code }, r.fail.status);
  return c.json({ purchase_order: await loadPurchaseOrder(storeId, id) }, 200);
});

export default app;
