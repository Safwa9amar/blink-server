import { canonicalPersonName } from "../../../lib/pos-finance";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import { PosIncomeEntryList, PosIncomeEntryResponse, posIncomeEntryBody } from "../../../validators/pos-finance";
import { categoryInStore, loadPeople, round2, toIso } from "./shared";

const app = router();
const SELECT = "*, category:pos_income_categories!income_category_id(id, name)";

const rename = (row: any) => {
  const { income_category_id, ...rest } = row;
  return { ...rest, category_id: income_category_id };
};

// ─── GET /pos/finance/income ─────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/income",
    operationId: "posListIncome",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    responses: { 200: json(PosIncomeEntryList), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { data, error } = await supabaseAdmin
      .from("pos_capital_entries")
      .select(SELECT)
      .eq("store_id", getPos(c).storeId)
      .order("entry_date", { ascending: false })
      .limit(1000);
    if (error) return c.json({ error: error.message }, 400);
    return c.json({ entries: (data ?? []).map(rename) as any[] }, 200);
  }
);

// ─── POST /pos/finance/income ────────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/income",
    operationId: "posCreateIncome",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { body: { ...json(posIncomeEntryBody), required: true } },
    responses: { 201: json(PosIncomeEntryResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const body = c.req.valid("json");
    if (!(await categoryInStore("pos_income_categories", storeId, body.category_id))) {
      return c.json({ error: "Category not found or access denied.", code: "category_not_found" }, 400);
    }
    const { data, error } = await supabaseAdmin
      .from("pos_capital_entries")
      .insert({
        store_id: storeId,
        income_category_id: body.category_id,
        details: body.details,
        amount: round2(body.amount),
        entry_date: toIso(body.entry_date),
        person_name: canonicalPersonName(await loadPeople(storeId), body.person_name),
        staff_id: staff?.id ?? null,
        actor_user_id: c.get("userId"),
      })
      .select(SELECT)
      .single();
    if (error || !data) return c.json({ error: error?.message ?? "Failed to save income entry." }, 400);
    return c.json({ entry: rename(data) as any }, 201);
  }
);

// ─── PATCH /pos/finance/income/{id} ──────────────────────────────────
app.openapi(
  createRoute({
    method: "patch",
    path: "/income/{id}",
    operationId: "posUpdateIncome",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam, body: { ...json(posIncomeEntryBody), required: true } },
    responses: {
      200: json(PosIncomeEntryResponse),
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
    if (!(await categoryInStore("pos_income_categories", storeId, body.category_id))) {
      return c.json({ error: "Category not found or access denied.", code: "category_not_found" }, 400);
    }
    const { data, error } = await supabaseAdmin
      .from("pos_capital_entries")
      .update({
        income_category_id: body.category_id,
        details: body.details,
        amount: round2(body.amount),
        entry_date: toIso(body.entry_date),
        person_name: canonicalPersonName(await loadPeople(storeId), body.person_name),
      })
      .eq("id", id)
      .eq("store_id", storeId)
      .select(SELECT)
      .maybeSingle();
    if (error) return c.json({ error: error.message }, 400);
    if (!data) return c.json({ error: "Entry not found or access denied." }, 404);
    return c.json({ entry: rename(data) as any }, 200);
  }
);

// ─── DELETE /pos/finance/income/{id} ─────────────────────────────────
app.openapi(
  createRoute({
    method: "delete",
    path: "/income/{id}",
    operationId: "posDeleteIncome",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam },
    responses: { 200: json(OkSchema), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { data, error } = await supabaseAdmin
      .from("pos_capital_entries")
      .delete()
      .eq("id", id)
      .eq("store_id", getPos(c).storeId)
      .select("id");
    if (error) return c.json({ error: error.message }, 404);
    if (!data?.length) return c.json({ error: "Entry not found or access denied." }, 404);
    return c.json({ success: true }, 200);
  }
);

export default app;
