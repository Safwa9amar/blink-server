// POS repair jobs: intake, status workflow, parts, deposits, collection, warranty returns.
// Ported from safwanPos src/app/repairs/actions.ts. The role gate is ADMIN | PHONE_REPAIR there,
// owner | manager | repair here. Stored balances (paid_amount, customer balance, stock) change only
// inside the pos_repair_* SQL functions (migration 20261129121050_pos_repairs.sql).
import { notifyLowStock } from "../../../lib/low-stock";
import { SETTABLE_STATUSES, collectCredit, creditExceeds, isOpenStatus } from "../../../lib/pos-repairs";
import { supabaseAdmin } from "../../../lib/supabase";
import { requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router, z } from "../../../openapi";
import {
  RepairCollectResponse,
  RepairCreditExceededResponse,
  RepairDetailResponse,
  RepairJobIdResponse,
  RepairListResponse,
  RepairOptionsResponse,
  repairCollectSchema,
  repairDepositSchema,
  repairIntakeSchema,
  repairNoteSchema,
  repairPartSchema,
  repairStatusSchema,
  repairUpdateSchema,
  repairWarrantySchema,
} from "../../../validators/pos-repairs";
import { RepairError, actorNames, fetchAll, must, parseDateInput, rpc, who } from "./shared";

const app = router();
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const PartIdParam = z.object({ partId: z.string().openapi({ param: { name: "partId", in: "path" } }) });
const ok = { success: true } as const;

// ─── GET /pos/repairs ────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/",
    operationId: "posListRepairs",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    responses: { 200: json(RepairListResponse), 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId } = who(c);
    const rows = await fetchAll((from, to) =>
      supabaseAdmin
        .from("pos_repair_jobs")
        .select("*, parts:pos_repair_parts(quantity, unit_cost, unit_price), payments:pos_repair_payments(kind, amount)")
        .eq("store_id", storeId)
        .order("created_at", { ascending: false })
        .order("id")
        .range(from, to)
    );
    // The unlock code stays off the list.
    return c.json({ jobs: rows.map(({ passcode: _p, ...job }) => job) as any[] }, 200);
  }
);

// ─── GET /pos/repairs/options ────────────────────────────────────────
// Customers and in-stock products the intake / parts forms pick from.
app.openapi(
  createRoute({
    method: "get",
    path: "/options",
    operationId: "posRepairOptions",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    responses: { 200: json(RepairOptionsResponse), 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId } = who(c);
    const [customers, products, history] = await Promise.all([
      fetchAll((from, to) =>
        supabaseAdmin
          .from("pos_customers")
          .select("id, name, phone, balance, credit_limit")
          .eq("store_id", storeId)
          .order("name")
          .order("id")
          .range(from, to)
      ),
      fetchAll((from, to) =>
        supabaseAdmin
          .from("store_products")
          .select("id, title, price, pos_price, cost_price, stock")
          .eq("store_id", storeId)
          .gt("stock", 0)
          .order("title")
          .order("id")
          .range(from, to)
      ),
      fetchAll((from, to) =>
        supabaseAdmin
          .from("pos_purchase_price_history")
          .select("product_id, price")
          .eq("store_id", storeId)
          .not("product_id", "is", null)
          .order("purchase_date", { ascending: false })
          .order("id")
          .range(from, to)
      ),
    ]);
    const lastCost = new Map<string, number>();
    for (const h of history) if (!lastCost.has(h.product_id)) lastCost.set(h.product_id, Number(h.price));
    return c.json(
      {
        customers,
        products: products.map((p: any) => ({
          id: p.id,
          title: p.title,
          // The till price (the in-store price, else the online one).
          price: Number(p.pos_price ?? p.price),
          stock: Number(p.stock),
          last_cost: lastCost.get(p.id) ?? Number(p.cost_price ?? 0),
        })),
      },
      200
    );
  }
);

// ─── GET /pos/repairs/{id} ───────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/{id}",
    operationId: "posGetRepair",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam },
    responses: { 200: json(RepairDetailResponse), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId } = who(c);
    const { id } = c.req.valid("param");
    const job = must(
      await supabaseAdmin
        .from("pos_repair_jobs")
        .select(
          `*, customer:pos_customers(id, name, phone, balance, credit_limit),
           events:pos_repair_status_events(*),
           parts:pos_repair_parts(*, purchase_item:pos_part_purchase_items(purchase:pos_part_purchases(id, receipt_number, supplier:pos_suppliers(name)))),
           payments:pos_repair_payments(*)`
        )
        .eq("id", id)
        .eq("store_id", storeId)
        .maybeSingle()
    ) as any;
    if (!job) return c.json({ error: "Repair job not found or access denied." }, 404);

    const [original, returns] = await Promise.all([
      job.warranty_of_id
        ? supabaseAdmin.from("pos_repair_jobs").select("id, ticket_number").eq("id", job.warranty_of_id).eq("store_id", storeId).maybeSingle()
        : null,
      supabaseAdmin
        .from("pos_repair_jobs")
        .select("id, ticket_number, status, created_at")
        .eq("warranty_of_id", id)
        .eq("store_id", storeId)
        .order("created_at"),
    ]);
    const events = [...(job.events ?? [])].sort((a: any, b: any) => b.created_at.localeCompare(a.created_at));
    const payments = [...(job.payments ?? [])].sort((a: any, b: any) => a.created_at.localeCompare(b.created_at));
    const parts = [...(job.parts ?? [])].sort((a: any, b: any) => a.created_at.localeCompare(b.created_at));
    const nameOf = await actorNames([
      ...events.map((e: any) => ({ staff: e.by_staff_id, actor: e.actor_user_id })),
      ...payments.map((p: any) => ({ staff: p.staff_id, actor: p.actor_user_id })),
    ]);
    const { events: _e, parts: _pa, payments: _py, ...rest } = job;
    return c.json(
      {
        job: {
          ...rest,
          events: events.map((e: any) => ({ ...e, by_name: nameOf({ staff: e.by_staff_id, actor: e.actor_user_id }) })),
          parts: parts.map(({ purchase_item, ...p }: any) => ({
            ...p,
            source_purchase: purchase_item?.purchase
              ? {
                  purchase_id: purchase_item.purchase.id,
                  receipt_number: purchase_item.purchase.receipt_number,
                  supplier_name: purchase_item.purchase.supplier?.name ?? null,
                }
              : null,
          })),
          payments: payments.map((p: any) => ({ ...p, cashier_name: nameOf({ staff: p.staff_id, actor: p.actor_user_id }) })),
          warranty_of: original?.data ?? null,
          warranty_returns: returns.data ?? [],
        },
      } as any,
      200
    );
  }
);

// ─── POST /pos/repairs ───────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/",
    operationId: "posCreateRepair",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { body: { ...json(repairIntakeSchema), required: true } },
    responses: { 201: json(RepairJobIdResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId, staffId, actorId } = who(c);
    const body = c.req.valid("json");
    const out = await rpc<{ job_id: string }>("pos_repair_create", {
      p_store: storeId,
      p_staff: staffId,
      p_actor: actorId,
      p: { ...body, estimated_cost: body.estimated_cost ?? null, box_number: body.box_number ?? null },
    });
    return c.json({ job_id: out.job_id }, 201);
  }
);

// ─── PATCH /pos/repairs/{id} ─────────────────────────────────────────
app.openapi(
  createRoute({
    method: "patch",
    path: "/{id}",
    operationId: "posUpdateRepair",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam, body: { ...json(repairUpdateSchema), required: true } },
    responses: { 200: json(OkSchema), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId } = who(c);
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const job = must(
      await supabaseAdmin.from("pos_repair_jobs").select("id, status, labor_cost, discount").eq("id", id).eq("store_id", storeId).maybeSingle()
    ) as any;
    if (!job) return c.json({ error: "Repair job not found or access denied." }, 404);
    // Charges are fixed once the customer has paid and left; the warranty period and notes can still be corrected.
    if (!isOpenStatus(job.status) && (round2(body.labor_cost) !== round2(job.labor_cost) || round2(body.discount) !== round2(job.discount))) {
      return c.json({ error: "The charges of a collected job cannot be changed." }, 400);
    }
    must(
      await supabaseAdmin
        .from("pos_repair_jobs")
        .update({
          ...body,
          labor_cost: round2(body.labor_cost),
          discount: round2(body.discount),
          estimated_cost: body.estimated_cost == null ? null : round2(body.estimated_cost),
          box_number: body.box_number ?? null,
        })
        .eq("id", id)
        .eq("store_id", storeId)
        .select("id")
    );
    return c.json(ok, 200);
  }
);

// ─── POST /pos/repairs/{id}/status ───────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/{id}/status",
    operationId: "posSetRepairStatus",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam, body: { ...json(repairStatusSchema), required: true } },
    responses: { 200: json(OkSchema), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId, staffId, actorId } = who(c);
    const { id } = c.req.valid("param");
    const { status, note } = c.req.valid("json");
    if (!(SETTABLE_STATUSES as readonly string[]).includes(status)) {
      return c.json({ error: "Use Collect to hand the device back." }, 400);
    }
    await rpc("pos_repair_set_status", { p_store: storeId, p_staff: staffId, p_actor: actorId, p_job: id, p_status: status, p_note: note ?? null });
    return c.json(ok, 200);
  }
);

// ─── POST /pos/repairs/{id}/events (timeline note) ───────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/{id}/events",
    operationId: "posAddRepairNote",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam, body: { ...json(repairNoteSchema), required: true } },
    responses: { 200: json(OkSchema), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId, staffId, actorId } = who(c);
    const { id } = c.req.valid("param");
    const text = c.req.valid("json").note.trim().slice(0, 190);
    if (!text) return c.json({ error: "The note is empty." }, 400);
    await rpc("pos_repair_add_event", { p_store: storeId, p_staff: staffId, p_actor: actorId, p_job: id, p_note: text, p_notified: false });
    return c.json(ok, 200);
  }
);

// ─── POST /pos/repairs/{id}/notified ─────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/{id}/notified",
    operationId: "posMarkRepairNotified",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam },
    responses: { 200: json(OkSchema), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId, staffId, actorId } = who(c);
    const { id } = c.req.valid("param");
    await rpc("pos_repair_add_event", { p_store: storeId, p_staff: staffId, p_actor: actorId, p_job: id, p_note: "Customer notified", p_notified: true });
    return c.json(ok, 200);
  }
);

// ─── POST /pos/repairs/{id}/parts ────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/{id}/parts",
    operationId: "posAddRepairPart",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam, body: { ...json(repairPartSchema), required: true } },
    responses: { 200: json(OkSchema), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId } = who(c);
    const { id } = c.req.valid("param");
    const part = c.req.valid("json");
    const out = await rpc<{ product_id: string | null; stock_before: number | null }>("pos_repair_add_part", {
      p_store: storeId,
      p_job: id,
      p_source: part.source,
      p_product: part.source === "inventory" ? part.product_id : null,
      p_description: part.source === "manual" ? part.description : null,
      p_quantity: part.quantity,
      p_unit_cost: part.source === "manual" ? part.unit_cost : null,
      p_unit_price: part.unit_price ?? null,
    });
    if (out.product_id && out.stock_before != null) await notifyLowStock(storeId, [{ productId: out.product_id, before: Number(out.stock_before) }]);
    return c.json(ok, 200);
  }
);

// ─── DELETE /pos/repairs/parts/{partId} ──────────────────────────────
// Takes a part off a job. Stock it came from goes back on the shelf; a part bought on a receipt
// stays on that receipt, free to assign to another job.
app.openapi(
  createRoute({
    method: "delete",
    path: "/parts/{partId}",
    operationId: "posRemoveRepairPart",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: PartIdParam },
    responses: { 200: json(OkSchema), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId } = who(c);
    await rpc("pos_repair_remove_part", { p_store: storeId, p_part: c.req.valid("param").partId });
    return c.json(ok, 200);
  }
);

// ─── POST /pos/repairs/{id}/payments (deposit) ───────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/{id}/payments",
    operationId: "posAddRepairDeposit",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam, body: { ...json(repairDepositSchema), required: true } },
    responses: { 200: json(OkSchema), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId, staffId, actorId } = who(c);
    const { id } = c.req.valid("param");
    const { amount, method } = c.req.valid("json");
    await rpc("pos_repair_add_payment", {
      p_store: storeId, p_staff: staffId, p_actor: actorId, p_job: id, p_kind: "deposit", p_amount: amount, p_method: method,
    });
    return c.json(ok, 200);
  }
);

// ─── POST /pos/repairs/{id}/collect ──────────────────────────────────
// Hands the device back and settles the bill; what is not paid now goes on the customer's account.
app.openapi(
  createRoute({
    method: "post",
    path: "/{id}/collect",
    operationId: "posCollectRepair",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam, body: { ...json(repairCollectSchema), required: true } },
    responses: { 200: json(RepairCollectResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: json(RepairCreditExceededResponse, "More than max_credit would go on the customer's account") },
  }),
  async (c) => {
    const { storeId, staffId, actorId } = who(c);
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    let due: string | null = null;
    if (body.due_date) {
      const d = parseDateInput(body.due_date);
      if (!d) return c.json({ error: "The due date is not a valid date." }, 400);
      due = d.toISOString();
    }
    if (body.max_credit !== undefined) {
      // Not atomic with the RPC below (pos_repair_collect has no parameter to cap the credit): read the
      // ticket right before the call so the window is one round trip. A closed / missing job is left to the
      // function to refuse with its own error.
      const [{ data: job }, { data: parts }] = await Promise.all([
        supabaseAdmin
          .from("pos_repair_jobs")
          .select("status, labor_cost, discount, paid_amount, credit_amount")
          .eq("id", id)
          .eq("store_id", storeId)
          .maybeSingle(),
        supabaseAdmin.from("pos_repair_parts").select("quantity, unit_price").eq("job_id", id),
      ]);
      if (job && job.status !== "COLLECTED" && job.status !== "CANCELLED") {
        const partsPrice = (parts ?? []).reduce((a, p) => a + Number(p.quantity) * Number(p.unit_price), 0);
        const wouldCredit = collectCredit({
          laborCost: Number(job.labor_cost),
          discount: Number(job.discount),
          partsPrice,
          paidAmount: Number(job.paid_amount),
          creditAmount: Number(job.credit_amount),
          amountNow: body.amount_now,
        });
        if (creditExceeds(wouldCredit, body.max_credit)) {
          return c.json(
            {
              error: `This repair would leave ${wouldCredit.toFixed(2)} on the customer's account, more than the ${body.max_credit.toFixed(2)} allowed. Nothing was collected.`,
              code: "repair_credit_exceeded" as const,
              would_credit: wouldCredit,
              max_credit: body.max_credit,
            },
            409
          );
        }
      }
    }
    const out = await rpc<{ credit: number; refund: number }>("pos_repair_collect", {
      p_store: storeId, p_staff: staffId, p_actor: actorId, p_job: id, p_amount_now: body.amount_now, p_method: body.method, p_due_date: due,
    });
    return c.json({ credit: Number(out.credit), refund: Number(out.refund) }, 200);
  }
);

// ─── POST /pos/repairs/{id}/warranty ─────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/{id}/warranty",
    operationId: "posOpenWarrantyRepair",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam, body: { ...json(repairWarrantySchema), required: true } },
    responses: { 201: json(RepairJobIdResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId, staffId, actorId } = who(c);
    const { id } = c.req.valid("param");
    const problem = c.req.valid("json").problem.trim().slice(0, 190);
    if (!problem) return c.json({ error: "Describe the problem." }, 400);
    const jobId = await rpc<string>("pos_repair_open_warranty", { p_store: storeId, p_staff: staffId, p_actor: actorId, p_original: id, p_problem: problem });
    return c.json({ job_id: jobId }, 201);
  }
);

// ─── DELETE /pos/repairs/{id} ────────────────────────────────────────
// A job entered by mistake. Refused once money changed hands or the device was collected: cancel instead.
app.openapi(
  createRoute({
    method: "delete",
    path: "/{id}",
    operationId: "posDeleteRepair",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam },
    responses: { 200: json(OkSchema), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId } = who(c);
    await rpc("pos_repair_delete", { p_store: storeId, p_job: c.req.valid("param").id });
    return c.json(ok, 200);
  }
);

export { RepairError };
export default app;
