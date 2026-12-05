// POST/PATCH/DELETE /pos/catalog/products… — manager only (safwanPos gate: ADMIN).
import { normalizeBarcodes, normalizeSaleUnit } from "../../../lib/pos-catalog";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, OkSchema, router, z } from "../../../openapi";
import {
  PosCatalogError,
  PosDeleteManyResponse,
  PosImportResponse,
  PosProductResponse,
  posCreateProductSchema,
  posDeleteManySchema,
  posImportProductsSchema,
  posImportRowSchema,
  posUpdateProductSchema,
} from "../../../validators/pos-catalog";
import { createProduct, updateProduct, type OpFail } from "./product-ops";
import { loadProduct, productDtos } from "./shared";

const app = router();
const common = { 401: errorResponses[401], 403: errorResponses[403] } as const;
const idParam = z.object({ id: z.string().uuid().openapi({ param: { name: "id", in: "path" } }) });
const fail = (f: OpFail) => ({ error: f.error, code: f.code, field: f.field });

// ─── Create ──────────────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/products",
    operationId: "posCreateProduct",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { body: { ...json(posCreateProductSchema), required: true } },
    responses: {
      201: json(PosProductResponse, "Created (review_status pending: the till sells it, Blink customers see it once approved)"),
      400: json(PosCatalogError, "code: price_invalid | barcode_taken"),
      ...common,
    },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const r = await createProduct({ storeId, userId: c.get("userId") }, c.req.valid("json"));
    if (!r.ok) return c.json(fail(r), 400);
    return c.json({ product: (await productDtos(c, [await loadProduct(storeId, r.id)]))[0] }, 201);
  }
);

// ─── Update ──────────────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "patch",
    path: "/products/{id}",
    operationId: "posUpdateProduct",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: idParam, body: { ...json(posUpdateProductSchema), required: true } },
    responses: {
      200: json(PosProductResponse),
      400: json(PosCatalogError, "code: price_invalid | barcode_taken"),
      404: errorResponses[404],
      409: json(PosCatalogError, "code: stale — the product changed since expected_updated_at; reload and retry"),
      ...common,
    },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const existing = await loadProduct(storeId, c.req.valid("param").id);
    if (!existing) return c.json({ error: "Product not found" }, 404);
    const r = await updateProduct({ storeId, userId: c.get("userId") }, existing, c.req.valid("json"));
    if (!r.ok) return c.json(fail(r), r.status === 409 ? 409 : r.status === 404 ? 404 : 400);
    return c.json({ product: (await productDtos(c, [await loadProduct(storeId, r.id)]))[0] }, 200);
  }
);

// ─── Delete ──────────────────────────────────────────────────────────
// Past sales keep their lines (product_id -> null, title snapshot stays).
app.openapi(
  createRoute({
    method: "delete",
    path: "/products/{id}",
    operationId: "posDeleteProduct",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: idParam },
    responses: { 200: json(OkSchema), 404: errorResponses[404], ...common },
  }),
  async (c) => {
    const { data, error } = await supabaseAdmin
      .from("store_products")
      .delete()
      .eq("id", c.req.valid("param").id)
      .eq("store_id", getPos(c).storeId)
      .select("id");
    if (error || !data?.length) return c.json({ error: error?.message ?? "Product not found" }, 404);
    return c.json({ success: true }, 200);
  }
);

app.openapi(
  createRoute({
    method: "post",
    path: "/products/delete-many",
    operationId: "posDeleteProducts",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { body: { ...json(posDeleteManySchema), required: true } },
    responses: { 200: json(PosDeleteManyResponse), 400: errorResponses[400], ...common },
  }),
  async (c) => {
    const { data, error } = await supabaseAdmin
      .from("store_products")
      .delete()
      .eq("store_id", getPos(c).storeId)
      .in("id", c.req.valid("json").ids)
      .select("id");
    if (error) return c.json({ error: error.message }, 400);
    return c.json({ success: true, deleted: data?.length ?? 0 }, 200);
  }
);

// ─── CSV / JSON import ───────────────────────────────────────────────
/** Blank cells are dropped (so optional fields keep their defaults); camelCase headers are accepted. */
function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const alias: Record<string, string> = { costPrice: "cost_price", minStock: "min_stock" };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) continue;
    const key = alias[k.trim()] ?? k.trim();
    if (typeof v === "string") {
      if (v.trim() !== "") out[key] = v.trim();
    } else out[key] = v;
  }
  return out;
}

app.openapi(
  createRoute({
    method: "post",
    path: "/products/import",
    operationId: "posImportProducts",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { body: { ...json(posImportProductsSchema), required: true } },
    responses: { 200: json(PosImportResponse), 400: errorResponses[400], ...common },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const ctx = { storeId, userId: c.get("userId") };
    const errors: { row: number; error: string }[] = [];
    let processed = 0;

    for (const [index, raw] of c.req.valid("json").rows.entries()) {
      const rowNo = index + 1;
      const parsed = posImportRowSchema.safeParse(normalizeRow(raw));
      if (!parsed.success) {
        errors.push({ row: rowNo, error: parsed.error.issues.map((i) => (i.path.length ? `${i.path.join(".")} ${i.message}` : i.message)).join("; ") });
        continue;
      }
      const row = parsed.data;
      let unit: string | undefined;
      if (row.unit !== undefined) {
        const u = normalizeSaleUnit(row.unit);
        if (!u) {
          errors.push({ row: rowNo, error: "unit must be one of each, kg, g, l, ml, m, box, pack" });
          continue;
        }
        unit = u;
      }
      try {
        const { data: hit } = await supabaseAdmin
          .from("pos_barcodes")
          .select("product_id")
          .eq("store_id", storeId)
          .eq("code", row.barcode)
          .maybeSingle();
        const existing = hit ? await loadProduct(storeId, hit.product_id) : null;
        if (existing) {
          // An existing barcode updates the product; its stock goes UP by the file's quantity.
          const r = await updateProduct(ctx, existing, {
            title: row.name,
            pos_price: row.price,
            cost_price: row.cost_price,
            min_stock: row.min_stock,
            sale_unit: unit,
            image: row.image,
            category: row.category,
          });
          if (!r.ok) throw new Error(r.error);
          if (row.stock > 0) {
            const { error } = await supabaseAdmin.rpc("pos_add_stock", {
              p_store_id: storeId,
              p_product_id: existing.id,
              p_qty: row.stock,
            });
            if (error) throw new Error(error.message);
          }
        } else {
          const r = await createProduct(ctx, {
            title: row.name,
            barcodes: normalizeBarcodes([row.barcode]),
            pos_price: row.price,
            cost_price: row.cost_price,
            stock: row.stock,
            min_stock: row.min_stock,
            sale_unit: unit,
            image: row.image,
            category: row.category,
          });
          if (!r.ok) throw new Error(r.error);
        }
        processed++;
      } catch (e) {
        errors.push({ row: rowNo, error: e instanceof Error ? e.message : "Failed to upsert product." });
      }
    }
    return c.json({ processed, errors }, 200);
  }
);

export default app;
