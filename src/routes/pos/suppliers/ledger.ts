import { supabaseAdmin } from "../../../lib/supabase";
import { getPos } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import {
  PosCreditResponse,
  PosPaymentResponse,
  posSupplierCreditBody,
  posSupplierPaymentBody,
} from "../../../validators/pos-suppliers";
import { actor, callRpc, gate } from "./shared";

// Payments (balance -= amount) and credits / debt adjustments (balance += amount).
// Balance changes only inside the SQL functions, under a supplier row lock.
const app = router();
const errs = { 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] };

const createPayment = createRoute({
  method: "post",
  path: "/{id}/payments",
  operationId: "posCreateSupplierPayment",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: IdParam, body: { ...json(posSupplierPaymentBody), required: true } },
  responses: { 201: json(PosPaymentResponse), ...errs },
});
app.openapi(createPayment, async (c) => {
  const { id } = c.req.valid("param");
  const b = c.req.valid("json");
  const a = actor(c);
  const r = await callRpc("pos_supplier_payment_save", {
    p_store_id: getPos(c).storeId, p_supplier_id: id, p_payment_id: null,
    p_amount: b.amount, p_notes: b.notes ?? null, p_staff_id: a.staff_id, p_actor: a.actor_user_id,
  });
  if ("fail" in r) return c.json({ error: r.fail.error, code: r.fail.code }, r.fail.status === 409 ? 400 : r.fail.status);
  return c.json(r.data, 201);
});

const updatePayment = createRoute({
  method: "patch",
  path: "/payments/{id}",
  operationId: "posUpdateSupplierPayment",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: IdParam, body: { ...json(posSupplierPaymentBody), required: true } },
  responses: { 200: json(PosPaymentResponse), ...errs },
});
app.openapi(updatePayment, async (c) => {
  const { id } = c.req.valid("param");
  const b = c.req.valid("json");
  const storeId = getPos(c).storeId;
  const a = actor(c);
  // The SQL function needs the owning supplier; look it up within this store.
  const { data: pay } = await supabaseAdmin.from("pos_supplier_payments").select("supplier_id").eq("id", id).eq("store_id", storeId).maybeSingle();
  if (!pay) return c.json({ error: "Payment not found or access denied." }, 404);
  const r = await callRpc("pos_supplier_payment_save", {
    p_store_id: storeId, p_supplier_id: (pay as any).supplier_id, p_payment_id: id,
    p_amount: b.amount, p_notes: b.notes ?? null, p_staff_id: a.staff_id, p_actor: a.actor_user_id,
  });
  if ("fail" in r) return c.json({ error: r.fail.error, code: r.fail.code }, r.fail.status === 409 ? 400 : r.fail.status);
  return c.json(r.data, 200);
});

const deletePayment = createRoute({
  method: "delete",
  path: "/payments/{id}",
  operationId: "posDeleteSupplierPayment",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: IdParam },
  responses: { 200: json(OkSchema), ...errs },
});
app.openapi(deletePayment, async (c) => {
  const r = await callRpc("pos_supplier_payment_delete", { p_store_id: getPos(c).storeId, p_payment_id: c.req.valid("param").id });
  if ("fail" in r) return c.json({ error: r.fail.error, code: r.fail.code }, r.fail.status === 409 ? 400 : r.fail.status);
  return c.json({ success: true }, 200);
});

const createCredit = createRoute({
  method: "post",
  path: "/{id}/credits",
  operationId: "posCreateSupplierCredit",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: IdParam, body: { ...json(posSupplierCreditBody), required: true } },
  responses: { 201: json(PosCreditResponse), ...errs },
});
app.openapi(createCredit, async (c) => {
  const { id } = c.req.valid("param");
  const b = c.req.valid("json");
  const a = actor(c);
  const r = await callRpc("pos_supplier_credit_save", {
    p_store_id: getPos(c).storeId, p_supplier_id: id, p_credit_id: null,
    p_amount: b.amount, p_reason: b.reason, p_staff_id: a.staff_id, p_actor: a.actor_user_id,
  });
  if ("fail" in r) return c.json({ error: r.fail.error, code: r.fail.code }, r.fail.status === 409 ? 400 : r.fail.status);
  return c.json(r.data, 201);
});

const updateCredit = createRoute({
  method: "patch",
  path: "/credits/{id}",
  operationId: "posUpdateSupplierCredit",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: IdParam, body: { ...json(posSupplierCreditBody), required: true } },
  responses: { 200: json(PosCreditResponse), ...errs },
});
app.openapi(updateCredit, async (c) => {
  const { id } = c.req.valid("param");
  const b = c.req.valid("json");
  const storeId = getPos(c).storeId;
  const a = actor(c);
  const { data: cr } = await supabaseAdmin.from("pos_supplier_credits").select("supplier_id").eq("id", id).eq("store_id", storeId).maybeSingle();
  if (!cr) return c.json({ error: "Credit not found or access denied." }, 404);
  const r = await callRpc("pos_supplier_credit_save", {
    p_store_id: storeId, p_supplier_id: (cr as any).supplier_id, p_credit_id: id,
    p_amount: b.amount, p_reason: b.reason, p_staff_id: a.staff_id, p_actor: a.actor_user_id,
  });
  if ("fail" in r) return c.json({ error: r.fail.error, code: r.fail.code }, r.fail.status === 409 ? 400 : r.fail.status);
  return c.json(r.data, 200);
});

const deleteCredit = createRoute({
  method: "delete",
  path: "/credits/{id}",
  operationId: "posDeleteSupplierCredit",
  tags: ["pos"],
  security: bearer,
  middleware: [gate()] as const,
  request: { params: IdParam },
  responses: { 200: json(OkSchema), ...errs },
});
app.openapi(deleteCredit, async (c) => {
  const r = await callRpc("pos_supplier_credit_delete", { p_store_id: getPos(c).storeId, p_credit_id: c.req.valid("param").id });
  if ("fail" in r) return c.json({ error: r.fail.error, code: r.fail.code }, r.fail.status === 409 ? 400 : r.fail.status);
  return c.json({ success: true }, 200);
});

export default app;
