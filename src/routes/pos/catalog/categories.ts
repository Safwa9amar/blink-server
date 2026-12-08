// /pos/catalog/categories — the store's product categories (stores.menu_categories +
// store_products.category), the same data the merchant app edits. A category's id
// is its name (unique per store).
import { categorySlug } from "../../../lib/store-categories";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import {
  PosCatalogError,
  PosCategoryListResponse,
  PosImportResponse,
  posDeleteCategorySchema,
  posImportCategoriesSchema,
  posSaveCategorySchema,
} from "../../../validators/pos-catalog";
import { categoryList } from "./shared";

const app = router();
const common = { 401: errorResponses[401], 403: errorResponses[403] } as const;

export const toMenu = (titles: string[]) => titles.map((title, i) => ({ id: categorySlug(title, `cat-${i}`), title }));
export const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export async function saveMenu(storeId: string, titles: string[]) {
  return supabaseAdmin.from("stores").update({ menu_categories: toMenu(titles) }).eq("id", storeId);
}

app.openapi(
  createRoute({
    method: "get",
    path: "/categories",
    operationId: "posListCategories",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier", "repair")] as const,
    responses: { 200: json(PosCategoryListResponse), ...common },
  }),
  async (c) => c.json({ categories: (await categoryList(getPos(c).storeId)).categories }, 200)
);

// Add a category, or rename one (`rename_from`): its products follow.
app.openapi(
  createRoute({
    method: "post",
    path: "/categories",
    operationId: "posSaveCategory",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { body: { ...json(posSaveCategorySchema), required: true } },
    responses: {
      200: json(PosCategoryListResponse),
      400: json(PosCatalogError, "code: name_taken"),
      404: errorResponses[404],
      ...common,
    },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { name, rename_from } = c.req.valid("json");
    const { categories } = await categoryList(storeId);
    const names = categories.map((x) => x.name);
    if (names.some((n) => same(n, name) && n !== rename_from)) {
      return c.json({ error: "A category with this name already exists.", code: "name_taken", field: "name" }, 400);
    }
    let next: string[];
    if (rename_from) {
      if (!names.includes(rename_from)) return c.json({ error: "Category not found." }, 404);
      if (rename_from !== name) {
        await supabaseAdmin.from("store_products").update({ category: name }).eq("store_id", storeId).eq("category", rename_from);
      }
      next = names.map((n) => (n === rename_from ? name : n));
    } else {
      next = [...names, name];
    }
    const { error } = await saveMenu(storeId, next);
    if (error) return c.json({ error: error.message }, 400);
    return c.json({ categories: (await categoryList(storeId)).categories }, 200);
  }
);

// Products in a removed category become uncategorised.
app.openapi(
  createRoute({
    method: "post",
    path: "/categories/delete",
    operationId: "posDeleteCategory",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { body: { ...json(posDeleteCategorySchema), required: true } },
    responses: { 200: json(PosCategoryListResponse), 400: errorResponses[400], 404: errorResponses[404], ...common },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { name } = c.req.valid("json");
    const { categories } = await categoryList(storeId);
    const names = categories.map((x) => x.name);
    if (!names.includes(name)) return c.json({ error: "Category not found." }, 404);
    await supabaseAdmin.from("store_products").update({ category: "" }).eq("store_id", storeId).eq("category", name);
    const { error } = await saveMenu(storeId, names.filter((n) => n !== name));
    if (error) return c.json({ error: error.message }, 400);
    return c.json({ categories: (await categoryList(storeId)).categories }, 200);
  }
);

app.openapi(
  createRoute({
    method: "post",
    path: "/categories/import",
    operationId: "posImportCategories",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { body: { ...json(posImportCategoriesSchema), required: true } },
    responses: { 200: json(PosImportResponse), 400: errorResponses[400], ...common },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const names = (await categoryList(storeId)).categories.map((x) => x.name);
    const errors: { row: number; error: string }[] = [];
    let processed = 0;
    for (const [i, row] of c.req.valid("json").rows.entries()) {
      const raw = row.name ?? row.Name;
      const name = typeof raw === "string" ? raw.trim() : typeof raw === "number" ? String(raw) : "";
      if (!name) errors.push({ row: i + 1, error: "name is required" });
      else if (name.length > 100) errors.push({ row: i + 1, error: "name must be 100 characters or fewer" });
      else {
        if (!names.some((n) => same(n, name))) names.push(name);
        processed++;
      }
    }
    const { error } = await saveMenu(storeId, names);
    if (error) return c.json({ error: error.message }, 400);
    return c.json({ processed, errors }, 200);
  }
);

export default app;
