import { canonicalPersonName } from "../../../lib/pos-finance";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import { PosExpenseList, PosExpenseResponse, posExpenseBody } from "../../../validators/pos-finance";
import { categoryInStore, loadPeople, round2, toIso } from "./shared";

const app = router();
const SELECT = "*, category:pos_expense_categories(id, name)";

// ─── GET /pos/finance/expenses ───────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/expenses",
    operationId: "posListExpenses",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    responses: { 200: json(PosExpenseList), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { data, error } = await supabaseAdmin
      .from("pos_expenses")
      .select(SELECT)
      .eq("store_id", getPos(c).storeId)
      .order("expense_date", { ascending: false })
      .limit(1000);
    if (error) return c.json({ error: error.message }, 400);
    return c.json({ expenses: (data ?? []) as any[] }, 200);
  }
);

// ─── POST /pos/finance/expenses ──────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/expenses",
    operationId: "posCreateExpense",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { body: { ...json(posExpenseBody), required: true } },
    responses: { 201: json(PosExpenseResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const body = c.req.valid("json");
    // A category of another shop must never be usable here.
    if (!(await categoryInStore("pos_expense_categories", storeId, body.category_id))) {
      return c.json({ error: "Category not found or access denied.", code: "category_not_found" }, 400);
    }
    const { data, error } = await supabaseAdmin
      .from("pos_expenses")
      .insert({
        store_id: storeId,
        category_id: body.category_id,
        description: body.description,
        amount: round2(body.amount),
        expense_date: toIso(body.expense_date),
        person_name: canonicalPersonName(await loadPeople(storeId), body.person_name),
        staff_id: staff?.id ?? null,
        actor_user_id: c.get("userId"),
      })
      .select(SELECT)
      .single();
    if (error || !data) return c.json({ error: error?.message ?? "Failed to save expense." }, 400);
    return c.json({ expense: data as any }, 201);
  }
);

// ─── PATCH /pos/finance/expenses/{id} ────────────────────────────────
app.openapi(
  createRoute({
    method: "patch",
    path: "/expenses/{id}",
    operationId: "posUpdateExpense",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam, body: { ...json(posExpenseBody), required: true } },
    responses: {
      200: json(PosExpenseResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
    },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    if (!(await categoryInStore("pos_expense_categories", storeId, body.category_id))) {
      return c.json({ error: "Category not found or access denied.", code: "category_not_found" }, 400);
    }
    const { data, error } = await supabaseAdmin
      .from("pos_expenses")
      .update({
        category_id: body.category_id,
        description: body.description,
        amount: round2(body.amount),
        expense_date: toIso(body.expense_date),
        person_name: canonicalPersonName(await loadPeople(storeId), body.person_name),
      })
      .eq("id", id)
      .eq("store_id", storeId)
      .select(SELECT)
      .maybeSingle();
    if (error) return c.json({ error: error.message }, 400);
    if (!data) return c.json({ error: "Expense not found or access denied." }, 404);
    return c.json({ expense: data as any }, 200);
  }
);

// ─── DELETE /pos/finance/expenses/{id} (admin only, like the old action) ─
app.openapi(
  createRoute({
    method: "delete",
    path: "/expenses/{id}",
    operationId: "posDeleteExpense",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: IdParam },
    responses: { 200: json(OkSchema), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { data, error } = await supabaseAdmin
      .from("pos_expenses")
      .delete()
      .eq("id", id)
      .eq("store_id", getPos(c).storeId)
      .select("id");
    if (error) return c.json({ error: error.message }, 404);
    if (!data?.length) return c.json({ error: "Expense not found or access denied." }, 404);
    return c.json({ success: true }, 200);
  }
);

export default app;
