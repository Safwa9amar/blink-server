// GET /pos/catalog/products… — list, search, barcode lookup, low-stock, expiring, export.
// Reads are open to every signed-in till user (cashiers sell from this list);
// buying prices are only included for owner / manager (shared.ts canSeeCost).
import { normalizeBarcodes, searchTerm, stockLevel } from "../../../lib/pos-catalog";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router, z } from "../../../openapi";
import {
  PosCatalogError,
  PosExportResponse,
  PosProductListResponse,
  PosProductResponse,
  posExpiringSchema,
  posExportSchema,
  posListProductsSchema,
} from "../../../validators/pos-catalog";
import { fetchAll, loadProduct, PRODUCT_SELECT, productDto, productDtos } from "./shared";

const app = router();
const common = { 401: errorResponses[401], 403: errorResponses[403] } as const;

// ─── List / search ───────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/products",
    operationId: "posListProducts",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier", "repair")] as const,
    request: { query: posListProductsSchema },
    responses: { 200: json(PosProductListResponse), 400: errorResponses[400], ...common },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { q, category, filter, limit, offset } = c.req.valid("query");
    const term = q ? searchTerm(q) : "";

    // A scanned/typed code may be a secondary barcode: resolve it to product ids first.
    let codeIds: string[] = [];
    if (term) {
      const { data } = await supabaseAdmin
        .from("pos_barcodes")
        .select("product_id")
        .eq("store_id", storeId)
        .ilike("code", `%${term}%`)
        .limit(200);
      codeIds = (data ?? []).map((r) => r.product_id);
    }
    // negative = oversold; no_cost = no default buy price OR a batch on the shelf with an unknown one.
    let noCostIds: string[] = [];
    if (filter === "no_cost") {
      const { data } = await supabaseAdmin
        .from("pos_stock_batches")
        .select("product_id")
        .eq("store_id", storeId)
        .gt("remaining_qty", 0)
        .is("unit_cost", null);
      noCostIds = [...new Set((data ?? []).map((r) => r.product_id as string))];
    }
    const build = (select: string, opts?: { count?: "exact" }) => {
      let query = supabaseAdmin.from("store_products").select(select, opts as any).eq("store_id", storeId);
      if (category) query = query.eq("category", category);
      if (filter === "negative") query = query.lt("stock", 0);
      if (filter === "no_cost") {
        query = query.or(["cost_price.is.null", "cost_price.eq.0", ...(noCostIds.length ? [`id.in.(${noCostIds.join(",")})`] : [])].join(","));
      }
      if (term) {
        const ors = [`title.ilike.%${term}%`, `brand.ilike.%${term}%`, `barcode.ilike.%${term}%`];
        if (codeIds.length) ors.push(`id.in.(${codeIds.join(",")})`);
        query = query.or(ors.join(","));
      }
      return query;
    };
    try {
      const rows = await fetchAll<any>((f, t) => build(PRODUCT_SELECT).order("title").order("id").range(f, t) as any, limit, offset);
      const { count } = await (build("id", { count: "exact" }) as any).limit(1);
      return c.json({ products: await productDtos(c, rows), total: count ?? rows.length }, 200);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : "Failed to fetch products" }, 400);
    }
  }
);

// ─── Low stock / expiring ────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/products/low-stock",
    operationId: "posLowStockProducts",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier", "repair")] as const,
    responses: { 200: json(PosProductListResponse), 400: errorResponses[400], ...common },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    try {
      const rows = await fetchAll<any>((f, t) =>
        supabaseAdmin.from("store_products").select(PRODUCT_SELECT).eq("store_id", storeId).gt("min_stock", 0).order("title").order("id").range(f, t) as any
      );
      // Same rule as the inventory screen: at or below min_stock (but not out).
      const low = rows.filter((r) => stockLevel(Number(r.stock), Number(r.min_stock)) === "low");
      return c.json({ products: await productDtos(c, low), total: low.length }, 200);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : "Failed to fetch products" }, 400);
    }
  }
);

app.openapi(
  createRoute({
    method: "get",
    path: "/products/expiring",
    operationId: "posExpiringProducts",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier", "repair")] as const,
    request: { query: posExpiringSchema },
    responses: { 200: json(PosProductListResponse), 400: errorResponses[400], ...common },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { days } = c.req.valid("query");
    const until = new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    try {
      const rows = await fetchAll<any>((f, t) =>
        supabaseAdmin
          .from("store_products")
          .select(PRODUCT_SELECT)
          .eq("store_id", storeId)
          .not("expiry_date", "is", null)
          .lte("expiry_date", until)
          .order("expiry_date")
          .order("id")
          .range(f, t) as any
      );
      return c.json({ products: await productDtos(c, rows), total: rows.length }, 200);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : "Failed to fetch products" }, 400);
    }
  }
);

// ─── Export (cost prices included) — manager only ───────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/products/export",
    operationId: "posExportProducts",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { query: posExportSchema },
    responses: { 200: json(PosExportResponse), 400: errorResponses[400], ...common },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const ids = (c.req.valid("query").ids ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    try {
      const rows = await fetchAll<any>((f, t) => {
        let q = supabaseAdmin.from("store_products").select(PRODUCT_SELECT).eq("store_id", storeId);
        if (ids.length) q = q.in("id", ids.slice(0, 200));
        return q.order("title").order("id").range(f, t) as any;
      });
      let ordered = rows;
      if (ids.length) {
        // Match the order on screen, not alphabetical.
        const by = new Map(rows.map((r) => [r.id, r]));
        ordered = ids.map((id) => by.get(id)).filter(Boolean);
      }
      const out = ordered.map((r) => {
        const p = productDto(c, r);
        return {
          name: p.title,
          barcode: p.barcodes[0] ?? "",
          price: p.price,
          cost_price: p.cost_price ?? 0,
          stock: p.stock,
          min_stock: p.min_stock,
          unit: p.sale_unit,
          image: p.image,
          category: p.category,
        };
      });
      return c.json({ rows: out }, 200);
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : "Failed to build the export" }, 400);
    }
  }
);

// ─── By barcode (replaces POS /api/products/[barcode]) ──────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/products/barcode/{code}",
    operationId: "posProductByBarcode",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier", "repair")] as const,
    request: { params: z.object({ code: z.string().min(1).openapi({ param: { name: "code", in: "path" } }) }) },
    responses: { 200: json(PosProductResponse), 404: json(PosCatalogError, "No product with this code in the store"), ...common },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const [code] = normalizeBarcodes([c.req.valid("param").code]);
    if (!code) return c.json({ error: "Product not found" }, 404);
    const { data: hit } = await supabaseAdmin
      .from("pos_barcodes")
      .select("product_id")
      .eq("store_id", storeId)
      .eq("code", code)
      .maybeSingle();
    let id = hit?.product_id as string | undefined;
    if (!id) {
      // Primary code written by something that predates the sync trigger.
      const { data } = await supabaseAdmin.from("store_products").select("id").eq("store_id", storeId).eq("barcode", code).limit(1);
      id = data?.[0]?.id;
    }
    const product = id ? await loadProduct(storeId, id) : null;
    if (!product) return c.json({ error: "Product not found" }, 404);
    return c.json({ product: (await productDtos(c, [product]))[0] }, 200);
  }
);

// ─── One product ─────────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/products/{id}",
    operationId: "posGetProduct",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier", "repair")] as const,
    request: { params: z.object({ id: z.string().uuid().openapi({ param: { name: "id", in: "path" } }) }) },
    responses: { 200: json(PosProductResponse), 404: errorResponses[404], ...common },
  }),
  async (c) => {
    const product = await loadProduct(getPos(c).storeId, c.req.valid("param").id);
    if (!product) return c.json({ error: "Product not found" }, 404);
    return c.json({ product: (await productDtos(c, [product]))[0] }, 200);
  }
);

export default app;
