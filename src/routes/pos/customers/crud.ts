import { blankToNull, buildStatement, round2, type StatementSource } from "../../../lib/pos-customers";
import { supabaseAdmin } from "../../../lib/supabase";
import { toCancellation } from "../sales/shared";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import {
  PosCustomerDetailResponse,
  PosCustomerListResponse,
  PosCustomerResponse,
  posCustomerBodySchema,
  posCustomerListQuery,
  posCustomerPatchSchema,
  PosStatementResponse,
  posStatementQuery,
} from "../../../validators/pos-customers";
import {
  ANY_POS_ROLE,
  CUSTOMER_COLUMNS,
  findBlinkUserId,
  NOT_FOUND,
  resolveNames,
  toCustomer,
  type CustomerRow,
} from "./shared";

const app = router();

const EMAIL_TAKEN = { error: "Another customer already uses this email.", code: "email_taken" };
const isUnique = (e: { code?: string } | null) => e?.code === "23505";

const num = (v: unknown) => Number(v ?? 0);

// ─── GET /pos/customers ──────────────────────────────────────────────
const listRoute = createRoute({
  method: "get",
  path: "/",
  operationId: "posListCustomers",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole(...ANY_POS_ROLE)] as const,
  request: { query: posCustomerListQuery },
  responses: { 200: json(PosCustomerListResponse), 401: errorResponses[401], 403: errorResponses[403] },
});
app.openapi(listRoute, async (c) => {
  const { storeId } = getPos(c);
  const { q } = c.req.valid("query");
  let query = supabaseAdmin.from("pos_customers").select(CUSTOMER_COLUMNS).eq("store_id", storeId).order("name").limit(5000);
  const term = q?.replace(/[,()%*]/g, " ").trim();
  if (term) query = query.or(`name.ilike.%${term}%,phone.ilike.%${term}%,email.ilike.%${term}%`);
  const { data, error } = await query;
  if (error) return c.json({ error: error.message }, 403);
  const customers = ((data ?? []) as CustomerRow[]).map(toCustomer);
  // The total debt is the whole store's, whatever the search shows.
  const { data: owing } = await supabaseAdmin.from("pos_customers").select("balance").eq("store_id", storeId).gt("balance", 0).limit(20000);
  const total_debt = round2(((owing ?? []) as { balance: number }[]).reduce((s, r) => s + num(r.balance), 0));
  return c.json({ customers, total_debt }, 200);
});

// ─── POST /pos/customers ─────────────────────────────────────────────
const createCustomerRoute = createRoute({
  method: "post",
  path: "/",
  operationId: "posCreateCustomer",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole(...ANY_POS_ROLE)] as const,
  request: { body: { ...json(posCustomerBodySchema), required: true } },
  responses: { 201: json(PosCustomerResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
});
app.openapi(createCustomerRoute, async (c) => {
  const { storeId } = getPos(c);
  const body = c.req.valid("json");
  const phone = blankToNull(body.phone);
  const { data, error } = await supabaseAdmin
    .from("pos_customers")
    .insert({
      store_id: storeId,
      name: body.name,
      phone,
      phone_key: phone ? phone.replace(/\D/g, "").slice(-9) || null : null,
      email: blankToNull(body.email),
      address: blankToNull(body.address),
      credit_limit: body.credit_limit == null ? null : round2(body.credit_limit),
      blink_user_id: await findBlinkUserId(phone),
    })
    .select(CUSTOMER_COLUMNS)
    .single();
  if (isUnique(error)) return c.json(EMAIL_TAKEN, 400);
  if (error || !data) return c.json({ error: error?.message ?? "Failed to save customer." }, 400);
  return c.json({ customer: toCustomer(data as CustomerRow) }, 201);
});

// ─── PATCH /pos/customers/{id} ───────────────────────────────────────
const patchRoute = createRoute({
  method: "patch",
  path: "/{id}",
  operationId: "posUpdateCustomer",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole(...ANY_POS_ROLE)] as const,
  request: { params: IdParam, body: { ...json(posCustomerPatchSchema), required: true } },
  responses: {
    200: json(PosCustomerResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
  },
});
app.openapi(patchRoute, async (c) => {
  const { storeId } = getPos(c);
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  // The balance is never writable here — only the SQL functions change it.
  const patch: Record<string, unknown> = {};
  if (body.name !== undefined) patch.name = body.name;
  if (body.email !== undefined) patch.email = blankToNull(body.email);
  if (body.address !== undefined) patch.address = blankToNull(body.address);
  if (body.credit_limit !== undefined) patch.credit_limit = body.credit_limit === null ? null : round2(body.credit_limit);
  if (body.phone !== undefined) {
    const phone = blankToNull(body.phone);
    patch.phone = phone;
    patch.phone_key = phone ? phone.replace(/\D/g, "").slice(-9) || null : null;
    patch.blink_user_id = await findBlinkUserId(phone);
  }
  if (Object.keys(patch).length === 0) {
    const { data } = await supabaseAdmin.from("pos_customers").select(CUSTOMER_COLUMNS).eq("id", id).eq("store_id", storeId).maybeSingle();
    return data ? c.json({ customer: toCustomer(data as CustomerRow) }, 200) : c.json(NOT_FOUND, 404);
  }
  const { data, error } = await supabaseAdmin
    .from("pos_customers")
    .update(patch)
    .eq("id", id)
    .eq("store_id", storeId)
    .select(CUSTOMER_COLUMNS)
    .maybeSingle();
  if (isUnique(error)) return c.json(EMAIL_TAKEN, 400);
  if (error) return c.json({ error: error.message }, 400);
  if (!data) return c.json(NOT_FOUND, 404);
  return c.json({ customer: toCustomer(data as CustomerRow) }, 200);
});

// ─── DELETE /pos/customers/{id} ──────────────────────────────────────
const deleteRoute = createRoute({
  method: "delete",
  path: "/{id}",
  operationId: "posDeleteCustomer",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole(...ANY_POS_ROLE)] as const,
  request: { params: IdParam },
  responses: {
    200: json(OkSchema),
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
  },
});
app.openapi(deleteRoute, async (c) => {
  const { storeId } = getPos(c);
  const { id } = c.req.valid("param");
  const { data: customer } = await supabaseAdmin
    .from("pos_customers")
    .select("id, balance")
    .eq("id", id)
    .eq("store_id", storeId)
    .maybeSingle();
  if (!customer) return c.json(NOT_FOUND, 404);
  if (round2(num(customer.balance)) !== 0) {
    return c.json({ error: "Cannot delete customer with an outstanding balance.", code: "has_balance" }, 400);
  }
  // Sales / repairs would be orphaned (their FK is set-null) — keep the history attached instead.
  const [sales, repairs] = await Promise.all([
    supabaseAdmin.from("pos_sales").select("id", { count: "exact", head: true }).eq("store_id", storeId).eq("customer_id", id),
    supabaseAdmin.from("pos_repair_jobs").select("id", { count: "exact", head: true }).eq("store_id", storeId).eq("customer_id", id),
  ]);
  if ((sales.count ?? 0) > 0 || (repairs.count ?? 0) > 0) {
    return c.json({ error: "Cannot delete customer with existing sales.", code: "has_history" }, 400);
  }
  const { error } = await supabaseAdmin.from("pos_customers").delete().eq("id", id).eq("store_id", storeId);
  if (error) return c.json({ error: "Failed to delete customer." }, 400);
  return c.json({ success: true }, 200);
});

// ─── GET /pos/customers/{id} (detail) ────────────────────────────────
const detailRoute = createRoute({
  method: "get",
  path: "/{id}",
  operationId: "posGetCustomer",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole(...ANY_POS_ROLE)] as const,
  request: { params: IdParam },
  responses: { 200: json(PosCustomerDetailResponse), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
});
app.openapi(detailRoute, async (c) => {
  const { storeId } = getPos(c);
  const { id } = c.req.valid("param");
  const { data: customer } = await supabaseAdmin.from("pos_customers").select(CUSTOMER_COLUMNS).eq("id", id).eq("store_id", storeId).maybeSingle();
  if (!customer) return c.json(NOT_FOUND, 404);

  const [sales, payments, repairs, store] = await Promise.all([
    supabaseAdmin
      .from("pos_sales")
      .select(
        "id, receipt_no, sale_date, payment_type, total_amount, discount, amount_paid, due_date, cancelled_at, cancelled_by_name, cancel_reason, cancel_note, refund_cash, refund_credit, pos_sale_items(id, product_id, product_title, quantity, price, discount, store_products(sale_unit))"
      )
      .eq("store_id", storeId)
      .eq("customer_id", id)
      .order("sale_date", { ascending: false }),
    supabaseAdmin
      .from("pos_payments")
      .select("id, amount, payment_date, notes, kind, voided_at, void_reason, staff_id, actor_user_id, voided_by_staff_id, voided_by_user_id")
      .eq("store_id", storeId)
      .eq("customer_id", id)
      .order("payment_date", { ascending: false }),
    supabaseAdmin
      .from("pos_repair_jobs")
      .select("id, ticket_number, device_model, status, final_cost, credit_amount, collected_at, due_date, created_at, updated_at")
      .eq("store_id", storeId)
      .eq("customer_id", id)
      .order("created_at", { ascending: false }),
    supabaseAdmin.from("stores").select("name").eq("id", storeId).maybeSingle(),
  ]);
  if (sales.error || payments.error || repairs.error) {
    return c.json({ error: (sales.error ?? payments.error ?? repairs.error)!.message }, 403);
  }

  const payRows = (payments.data ?? []) as any[];
  const nameOf = await resolveNames(
    payRows.flatMap((p) => [p.staff_id, p.voided_by_staff_id]),
    payRows.flatMap((p) => [p.actor_user_id, p.voided_by_user_id])
  );

  return c.json(
    {
      customer: toCustomer(customer as CustomerRow),
      sales: ((sales.data ?? []) as any[]).map((s) => ({
        id: s.id,
        receipt_no: s.receipt_no,
        sale_date: s.sale_date,
        payment_type: s.payment_type,
        total_amount: num(s.total_amount),
        discount: num(s.discount),
        amount_paid: num(s.amount_paid),
        due_date: s.due_date,
        customer_name: (customer as CustomerRow).name,
        ...toCancellation(s),
        items: ((s.pos_sale_items ?? []) as any[]).map((i) => ({
          id: i.id,
          product_id: i.product_id,
          product_title: i.product_title,
          unit: i.store_products?.sale_unit ?? "each",
          quantity: num(i.quantity),
          price: num(i.price),
          discount: num(i.discount),
        })),
      })),
      payments: payRows.map((p) => ({
        id: p.id,
        amount: num(p.amount),
        payment_date: p.payment_date,
        notes: p.notes,
        kind: p.kind,
        voided_at: p.voided_at,
        void_reason: p.void_reason,
        recorded_by: nameOf(p.staff_id, p.actor_user_id),
        voided_by: p.voided_at ? nameOf(p.voided_by_staff_id, p.voided_by_user_id) : null,
      })),
      repair_jobs: ((repairs.data ?? []) as any[]).map((r) => ({
        ...r,
        final_cost: r.final_cost == null ? null : num(r.final_cost),
        credit_amount: num(r.credit_amount),
      })),
      shop_name: (store.data as { name: string } | null)?.name ?? null,
    },
    200
  );
});

// ─── GET /pos/customers/{id}/statement ───────────────────────────────
const statementRoute = createRoute({
  method: "get",
  path: "/{id}/statement",
  operationId: "posCustomerStatement",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole(...ANY_POS_ROLE)] as const,
  request: { params: IdParam, query: posStatementQuery },
  responses: {
    200: json(PosStatementResponse),
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
  },
});
app.openapi(statementRoute, async (c) => {
  const { storeId } = getPos(c);
  const { id } = c.req.valid("param");
  const { from, to } = c.req.valid("query");
  const { data: customer } = await supabaseAdmin.from("pos_customers").select(CUSTOMER_COLUMNS).eq("id", id).eq("store_id", storeId).maybeSingle();
  if (!customer) return c.json(NOT_FOUND, 404);

  const [sales, payments, repairs, store] = await Promise.all([
    supabaseAdmin
      .from("pos_sales")
      .select("id, receipt_no, sale_date, total_amount, discount, amount_paid")
      .eq("store_id", storeId)
      .eq("customer_id", id)
      .eq("payment_type", "credit")
      .is("cancelled_at", null), // a cancelled sale's debt was removed from the balance
    supabaseAdmin
      .from("pos_payments")
      .select("id, amount, payment_date, notes, kind")
      .eq("store_id", storeId)
      .eq("customer_id", id)
      .is("voided_at", null),
    supabaseAdmin
      .from("pos_repair_jobs")
      .select("id, ticket_number, credit_amount, collected_at, updated_at")
      .eq("store_id", storeId)
      .eq("customer_id", id)
      .gt("credit_amount", 0),
    supabaseAdmin.from("stores").select("name, phone, logo, pos_settings").eq("id", storeId).maybeSingle(),
  ]);

  const entries: StatementSource[] = [];
  for (const s of (sales.data ?? []) as any[]) {
    const charge = round2(num(s.total_amount) - num(s.discount) - num(s.amount_paid));
    if (charge > 0) entries.push({ id: s.id, kind: "sale", date: s.sale_date, amount: charge, ref: s.receipt_no });
  }
  for (const r of (repairs.data ?? []) as any[]) {
    entries.push({ id: r.id, kind: "repair", date: r.collected_at ?? r.updated_at, amount: num(r.credit_amount), ref: String(r.ticket_number) });
  }
  for (const p of (payments.data ?? []) as any[]) {
    entries.push({ id: p.id, kind: p.kind, date: p.payment_date, amount: -num(p.amount), ref: p.notes });
  }

  const st = buildStatement(entries, num((customer as CustomerRow).balance), from, to);
  const settings = ((store.data as any)?.pos_settings ?? {}) as Record<string, string | undefined>;
  return c.json(
    {
      customer: toCustomer(customer as CustomerRow),
      shop: {
        name: (store.data as any)?.name ?? null,
        address: settings.address ?? null,
        phone: (store.data as any)?.phone ?? null,
        email: settings.email ?? null,
        logo: (store.data as any)?.logo ?? null,
      },
      from: from ?? null,
      to: to ?? null,
      ...st,
    },
    200
  );
});

export default app;
