// Money in / forgiven / voided. Balances move ONLY inside the SQL functions
// (supabase/migrations/20261129121030_pos_customers.sql).
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import {
  PosCustomerBalanceResponse,
  posCustomerPaymentBodySchema,
  posCustomerVoidBodySchema,
  posCustomerWriteOffBodySchema,
} from "../../../validators/pos-customers";
import { ANY_POS_ROLE, mapRpcError, NOT_FOUND } from "./shared";

const app = router();

const fail = { 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: errorResponses[409] };

// ─── POST /pos/customers/{id}/payments ───────────────────────────────
const paymentRoute = createRoute({
  method: "post",
  path: "/{id}/payments",
  operationId: "posAddCustomerPayment",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole(...ANY_POS_ROLE)] as const,
  request: { params: IdParam, body: { ...json(posCustomerPaymentBodySchema), required: true } },
  responses: { 201: json(PosCustomerBalanceResponse), ...fail },
});
app.openapi(paymentRoute, async (c) => {
  const { storeId, staff } = getPos(c);
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const { data, error } = await supabaseAdmin.rpc("pos_record_customer_payment", {
    p_store_id: storeId,
    p_customer_id: id,
    p_amount: body.amount,
    p_notes: body.notes ?? null,
    p_staff_id: staff?.id ?? null,
    p_actor_user_id: c.get("userId"),
  });
  if (error) {
    const m = mapRpcError(error.message);
    return c.json(m.body, m.status);
  }
  const row = (Array.isArray(data) ? data[0] : data) as { payment_id: string; balance: number };
  return c.json({ success: true, customer_id: id, balance: Number(row.balance), payment_id: row.payment_id }, 201);
});

// ─── POST /pos/customers/{id}/write-off — owner/manager/repair ───────
const writeOffRoute = createRoute({
  method: "post",
  path: "/{id}/write-off",
  operationId: "posWriteOffCustomerDebt",
  tags: ["pos"],
  security: bearer,
  // Old gate: ADMIN + PHONE_REPAIR ("the shop owner"). A cashier takes payments but cannot forgive debt.
  middleware: [requirePosRole("manager", "repair")] as const,
  request: { params: IdParam, body: { ...json(posCustomerWriteOffBodySchema), required: true } },
  responses: { 201: json(PosCustomerBalanceResponse), ...fail },
});
app.openapi(writeOffRoute, async (c) => {
  const { storeId, staff } = getPos(c);
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const { data, error } = await supabaseAdmin.rpc("pos_write_off_customer_debt", {
    p_store_id: storeId,
    p_customer_id: id,
    p_amount: body.amount,
    p_reason: body.reason,
    p_staff_id: staff?.id ?? null,
    p_actor_user_id: c.get("userId"),
  });
  if (error) {
    const m = mapRpcError(error.message);
    return c.json(m.body, m.status);
  }
  const row = (Array.isArray(data) ? data[0] : data) as { payment_id: string; balance: number };
  return c.json({ success: true, customer_id: id, balance: Number(row.balance), payment_id: row.payment_id }, 201);
});

// ─── POST /pos/customers/payments/{id}/void — owner/manager/repair ───
const voidRoute = createRoute({
  method: "post",
  path: "/payments/{id}/void",
  operationId: "posVoidCustomerPayment",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole("manager", "repair")] as const,
  request: { params: IdParam, body: { ...json(posCustomerVoidBodySchema), required: true } },
  responses: { 200: json(PosCustomerBalanceResponse), ...fail },
});
app.openapi(voidRoute, async (c) => {
  const { storeId, staff } = getPos(c);
  const { id } = c.req.valid("param");
  const { reason } = c.req.valid("json");
  const { data, error } = await supabaseAdmin.rpc("pos_void_customer_payment", {
    p_store_id: storeId,
    p_payment_id: id,
    p_reason: reason,
    p_staff_id: staff?.id ?? null,
    p_actor_user_id: c.get("userId"),
  });
  if (error) {
    const m = mapRpcError(error.message);
    return c.json(m.body, m.status);
  }
  const row = (Array.isArray(data) ? data[0] : data) as { customer_id: string; balance: number };
  return c.json({ success: true, customer_id: row.customer_id, balance: Number(row.balance), payment_id: id }, 200);
});

// ─── POST /pos/customers/{id}/remind ─────────────────────────────────
const remindRoute = createRoute({
  method: "post",
  path: "/{id}/remind",
  operationId: "posMarkCustomerReminded",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole(...ANY_POS_ROLE)] as const,
  request: { params: IdParam },
  responses: { 200: json(OkSchema), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
});
app.openapi(remindRoute, async (c) => {
  const { storeId } = getPos(c);
  const { id } = c.req.valid("param");
  const { data, error } = await supabaseAdmin
    .from("pos_customers")
    .update({ last_reminded_at: new Date().toISOString() })
    .eq("id", id)
    .eq("store_id", storeId)
    .select("id");
  if (error || !data?.length) return c.json(NOT_FOUND, 404);
  return c.json({ success: true }, 200);
});

export default app;
