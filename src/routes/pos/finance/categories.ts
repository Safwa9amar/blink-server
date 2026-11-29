import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import {
  PosFinanceCategoryList,
  PosFinanceCategoryResponse,
  posFinanceCategoryBody,
} from "../../../validators/pos-finance";
import { FINANCE_ROLES, isForeignKey, isUnique } from "./shared";

/** `/expense-categories` and `/income-categories` share one shape; only the table + wording differ. */
function categoryRouter(kind: "expense" | "income") {
  const app = router();
  const table = kind === "expense" ? "pos_expense_categories" : "pos_income_categories";
  const base = `/${kind}-categories`;
  const Op = kind === "expense" ? "Expense" : "Income";

  app.openapi(
    createRoute({
      method: "get",
      path: base,
      operationId: `posList${Op}Categories`,
      tags: ["pos"],
      security: bearer,
      middleware: [requirePosRole("manager", "repair")] as const,
      responses: { 200: json(PosFinanceCategoryList), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
    }),
    async (c) => {
      const { data, error } = await supabaseAdmin
        .from(table)
        .select("id, name, created_at, updated_at")
        .eq("store_id", getPos(c).storeId)
        .order("name");
      if (error) return c.json({ error: error.message }, 400);
      return c.json({ categories: data ?? [] }, 200);
    }
  );

  app.openapi(
    createRoute({
      method: "post",
      path: base,
      operationId: `posCreate${Op}Category`,
      tags: ["pos"],
      security: bearer,
      middleware: [requirePosRole("manager", "repair")] as const,
      request: { body: { ...json(posFinanceCategoryBody), required: true } },
      responses: {
        201: json(PosFinanceCategoryResponse),
        400: errorResponses[400],
        401: errorResponses[401],
        403: errorResponses[403],
        409: errorResponses[409],
      },
    }),
    async (c) => {
      const { name } = c.req.valid("json");
      const { data, error } = await supabaseAdmin
        .from(table)
        .insert({ store_id: getPos(c).storeId, name })
        .select("id, name, created_at, updated_at")
        .single();
      if (isUnique(error)) return c.json({ error: "A category with this name already exists.", code: "duplicate" }, 409);
      if (error || !data) return c.json({ error: error?.message ?? "Failed to save category." }, 400);
      return c.json({ category: data }, 201);
    }
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: `${base}/{id}`,
      operationId: `posUpdate${Op}Category`,
      tags: ["pos"],
      security: bearer,
      middleware: [requirePosRole("manager", "repair")] as const,
      request: { params: IdParam, body: { ...json(posFinanceCategoryBody), required: true } },
      responses: {
        200: json(PosFinanceCategoryResponse),
        400: errorResponses[400],
        401: errorResponses[401],
        403: errorResponses[403],
        404: errorResponses[404],
        409: errorResponses[409],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { name } = c.req.valid("json");
      const { data, error } = await supabaseAdmin
        .from(table)
        .update({ name })
        .eq("id", id)
        .eq("store_id", getPos(c).storeId)
        .select("id, name, created_at, updated_at")
        .maybeSingle();
      if (isUnique(error)) return c.json({ error: "A category with this name already exists.", code: "duplicate" }, 409);
      if (error) return c.json({ error: error.message }, 400);
      if (!data) return c.json({ error: "Category not found." }, 404);
      return c.json({ category: data }, 200);
    }
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: `${base}/{id}`,
      operationId: `posDelete${Op}Category`,
      tags: ["pos"],
      security: bearer,
      middleware: [requirePosRole("manager", "repair")] as const,
      request: { params: IdParam },
      responses: {
        200: json(OkSchema),
        401: errorResponses[401],
        403: errorResponses[403],
        404: errorResponses[404],
        409: errorResponses[409],
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { data, error } = await supabaseAdmin
        .from(table)
        .delete()
        .eq("id", id)
        .eq("store_id", getPos(c).storeId)
        .select("id");
      if (isForeignKey(error)) {
        return c.json(
          {
            error: kind === "expense" ? "Cannot delete category with existing expenses." : "Cannot delete category with existing income entries.",
            code: "category_in_use",
          },
          409
        );
      }
      if (error) return c.json({ error: error.message }, 409);
      if (!data?.length) return c.json({ error: "Category not found." }, 404);
      return c.json({ success: true }, 200);
    }
  );

  return app;
}

export const expenseCategories = categoryRouter("expense");
export const incomeCategories = categoryRouter("income");
