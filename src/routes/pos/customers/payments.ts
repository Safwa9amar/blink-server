// Money in / forgiven / voided. Balances move ONLY inside the SQL functions
// (supabase/migrations/20261129121030_pos_customers.sql).
import { createDailyCap, debtReminderSms, remindedRecently, type ReminderLang } from "../../../lib/pos-debt-reminder";
import { isSmsAvailable, sendSmsTo } from "../../../lib/sms-gate";
import { smsPhone } from "../../../lib/sms-text";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import {
  PosCustomerBalanceResponse,
  posCustomerPaymentBodySchema,
  posCustomerRemindSmsBodySchema,
  PosCustomerRemindSmsResponse,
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

// ─── POST /pos/customers/{id}/remind-sms ─────────────────────────────
// Sends the reminder as a real SMS through the server's gateway (the till's "Send SMS").
// The server writes the text from the customer's row; the till only picks the language.
const dailyCap = createDailyCap();
const remindSmsRoute = createRoute({
  method: "post",
  path: "/{id}/remind-sms",
  operationId: "posSendCustomerReminderSms",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole(...ANY_POS_ROLE)] as const,
  request: { params: IdParam, body: { ...json(posCustomerRemindSmsBodySchema), required: true } },
  responses: {
    200: json(PosCustomerRemindSmsResponse),
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    409: errorResponses[409],
    429: errorResponses[429],
  },
});
app.openapi(remindSmsRoute, async (c) => {
  const { storeId } = getPos(c);
  const { id } = c.req.valid("param");
  const lang: ReminderLang = c.req.valid("json").lang ?? "ar";

  const [customerRes, storeRes] = await Promise.all([
    supabaseAdmin.from("pos_customers").select("id, name, phone, balance, last_reminded_at").eq("id", id).eq("store_id", storeId).maybeSingle(),
    supabaseAdmin.from("stores").select("name").eq("id", storeId).maybeSingle(),
  ]);
  const customer = customerRes.data as { id: string; name: string; phone: string | null; balance: number; last_reminded_at: string | null } | null;
  if (customerRes.error || !customer) return c.json(NOT_FOUND, 404);

  const balance = Math.round(Number(customer.balance ?? 0) * 100) / 100;
  if (!(balance > 0)) return c.json({ error: "This customer owes nothing.", code: "no_debt" }, 409);
  const phone = smsPhone(customer.phone);
  if (!phone) return c.json({ error: "This customer has no mobile number that can receive an SMS.", code: "no_phone" }, 409);

  const now = new Date();
  if (remindedRecently(customer.last_reminded_at, now)) {
    return c.json({ error: "This customer was reminded less than an hour ago.", code: "reminded_recently" }, 429);
  }
  if (!(await isSmsAvailable())) return c.json({ error: "SMS sending is not set up on the server.", code: "sms_unavailable" }, 409);
  if (!dailyCap.take(storeId, now)) return c.json({ error: "Today's SMS reminders are used up.", code: "daily_cap" }, 429);

  const text = debtReminderSms({ name: customer.name, balance, shop: (storeRes.data as { name: string } | null)?.name ?? null }, lang);
  try {
    await sendSmsTo([phone], text);
  } catch (e) {
    dailyCap.release(storeId, now);
    console.error("[pos] debt reminder sms failed:", (e as Error).message);
    return c.json({ error: "The SMS could not be sent. Try again in a moment.", code: "sms_failed" }, 409);
  }

  const at = now.toISOString();
  await supabaseAdmin.from("pos_customers").update({ last_reminded_at: at }).eq("id", id).eq("store_id", storeId);
  return c.json({ success: true, last_reminded_at: at }, 200);
});

export default app;
