import { matchLibrary, searchLibrary, withLibraryRows } from "../../../lib/library-match";
import { normalizeBarcodes } from "../../../lib/pos-catalog";
import {
  aggregateUsual,
  pickLastCosts,
  rankProducts,
  scanCode,
  sortLow,
  toPurchaseProduct,
  type CostRow,
  type PurchaseProduct,
  type PurchaseProductRow,
} from "../../../lib/pos-purchase-lookup";
import { buildIlikeOr, buildInOr, fuzzyMatches, joinOr, likeTerms } from "../../../lib/pos-search";
import { normalizeSearch } from "../../../lib/search-normalize";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, router, z } from "../../../openapi";
import {
  PosPurchaseLookupResponse,
  PosPurchaseProductsResponse,
  PosUsualProductsResponse,
  posPurchaseLookupQuery,
  posPurchaseProductsQuery,
  posUsualProductsQuery,
} from "../../../validators/pos-suppliers";
import { gate } from "./shared";

// The new-purchase-order screen: barcode scan, unified product + Blink Library search and the
// supplier's "usual products". Read-only; the order itself goes through POST /purchase-orders.
const app = router();
const errs = { 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] };

const COLS = "id, title, brand, barcode, image, photos, stock, min_stock, sale_unit, cost_price, price, pos_price";
const LIB_COLS = "id, name_en, name_fr, name_ar, barcode, brand, category, unit, photos";
const CANDIDATES = 2000;

async function supplierExists(storeId: string, supplierId: string) {
  const { data } = await supabaseAdmin.from("pos_suppliers").select("id").eq("id", supplierId).eq("store_id", storeId).maybeSingle();
  return !!data;
}

/** Cost rows of this supplier's (non-cancelled) orders, newest first. */
async function supplierItemRows(storeId: string, supplierId: string, productIds?: string[]) {
  let q = supabaseAdmin
    .from("pos_purchase_order_items")
    .select("product_id, quantity, cost_price, created_at, po:pos_purchase_orders!inner(supplier_id, status)")
    .eq("store_id", storeId)
    .eq("po.supplier_id", supplierId)
    .neq("po.status", "cancelled")
    .not("product_id", "is", null)
    .order("created_at", { ascending: false })
    .limit(5000);
  if (productIds) q = q.in("product_id", productIds);
  const { data } = await q;
  return ((data ?? []) as any[]).map((r) => ({
    product_id: r.product_id as string,
    quantity: r.quantity as number,
    cost_price: r.cost_price as number,
    bought_at: r.created_at as string,
  }));
}

async function withLastCosts(storeId: string, supplierId: string | undefined, rows: PurchaseProductRow[]): Promise<PurchaseProduct[]> {
  if (!rows.length) return [];
  const costs = supplierId ? pickLastCosts((await supplierItemRows(storeId, supplierId, rows.map((r) => r.id))) as CostRow[]) : new Map();
  return rows.map((r) => toPurchaseProduct(r, costs.get(r.id)));
}

const libraryHit = (r: any) => ({
  id: r.id as string,
  name: (r.name_en || r.name_fr || r.name_ar || "") as string,
  name_ar: (r.name_ar ?? "") as string,
  name_fr: (r.name_fr ?? "") as string,
  barcode: (r.barcode ?? "") as string,
  brand: (r.brand ?? "") as string,
  category: (r.category ?? "") as string,
  unit: (r.unit ?? "") as string,
  image_url: ((r.photos ?? [])[0] ?? null) as string | null,
});

/** Library ids already in this store. */
async function inStore(storeId: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const { data } = await supabaseAdmin.from("store_products").select("library_product_id").eq("store_id", storeId).in("library_product_id", ids);
  return new Set(((data ?? []) as any[]).map((r) => r.library_product_id as string));
}

// ─── GET /pos/suppliers/purchase-lookup/{code} ───────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/purchase-lookup/{code}",
    operationId: "posPurchaseLookup",
    tags: ["pos"],
    security: bearer,
    middleware: [gate()] as const,
    request: { params: z.object({ code: z.string().min(1).max(100).openapi({ param: { name: "code", in: "path" } }) }), query: posPurchaseLookupQuery },
    responses: { 200: json(PosPurchaseLookupResponse), ...errs },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { supplier_id } = c.req.valid("query");
    if (supplier_id && !(await supplierExists(storeId, supplier_id))) return c.json({ error: "Supplier not found or access denied." }, 404);
    const raw = c.req.valid("param").code;
    // Arabic-Indic digits from a scanner / keyboard fold to 0-9; other codes are kept as typed.
    const [code] = normalizeBarcodes([scanCode(raw) ?? normalizeSearch(raw).replace(/\s+/g, "") ?? raw]);
    if (!code) return c.json({ kind: "none" as const, code: raw }, 200);

    const { data: hit } = await supabaseAdmin.from("pos_barcodes").select("product_id").eq("store_id", storeId).eq("code", code).maybeSingle();
    let id = hit?.product_id as string | undefined;
    if (!id) {
      const { data } = await supabaseAdmin.from("store_products").select("id").eq("store_id", storeId).eq("barcode", code).limit(1);
      id = data?.[0]?.id;
    }
    if (id) {
      const { data: row } = await supabaseAdmin.from("store_products").select(COLS).eq("id", id).eq("store_id", storeId).maybeSingle();
      if (row) {
        const [product] = await withLastCosts(storeId, supplier_id, [row as any]);
        return c.json({ kind: "product" as const, product }, 200);
      }
    }

    try {
      const hits = (await matchLibrary({ barcode: code }, 5)).filter((h) => h.match === "barcode");
      if (hits.length) {
        const have = await inStore(storeId, hits.map((h) => h.id));
        const free = hits.filter((h) => !have.has(h.id));
        const [row] = await withLibraryRows<any>(free.slice(0, 1), LIB_COLS);
        if (row) return c.json({ kind: "library" as const, library: libraryHit(row) }, 200);
      }
    } catch {
      /* the library is a nicety: a failed match is "none" */
    }
    return c.json({ kind: "none" as const, code }, 200);
  }
);

// ─── GET /pos/suppliers/purchase-products ────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/purchase-products",
    operationId: "posPurchaseProducts",
    tags: ["pos"],
    security: bearer,
    middleware: [gate()] as const,
    request: { query: posPurchaseProductsQuery },
    responses: { 200: json(PosPurchaseProductsResponse), ...errs },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { q = "", supplier_id, source, limit } = c.req.valid("query");
    if (supplier_id && !(await supplierExists(storeId, supplier_id))) return c.json({ error: "Supplier not found or access denied." }, 404);
    const text = normalizeSearch(q);
    const db = supabaseAdmin;

    let rows: PurchaseProductRow[] = [];
    if (source === "low") {
      const { data, error } = await db.from("store_products").select(COLS).eq("store_id", storeId).gt("min_stock", 0).limit(CANDIDATES);
      if (error) return c.json({ error: "Failed to fetch products" }, 400);
      const all = ((data ?? []) as any[]).map((r) => toPurchaseProduct(r));
      let low = sortLow(all);
      if (text) low = rankProducts(text, low);
      const keep = new Set(low.slice(0, limit).map((p) => p.id));
      rows = ((data ?? []) as any[]).filter((r) => keep.has(r.id));
      const order = new Map(low.map((p, i) => [p.id, i]));
      rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    } else if (source !== "library") {
      if (!text) {
        const { data } = await db.from("store_products").select(COLS).eq("store_id", storeId).order("title").limit(limit);
        rows = (data ?? []) as any[];
      } else {
        const digits = /^\d{3,}$/.test(text);
        let codeIds: string[] = [];
        if (digits) {
          const { data } = await db.from("pos_barcodes").select("product_id").eq("store_id", storeId).ilike("code", `%${text}%`).limit(50);
          codeIds = (data ?? []).map((r: any) => r.product_id as string);
        }
        const or = joinOr(buildIlikeOr(["title", "brand", "barcode"], likeTerms(q)), buildInOr("id", codeIds));
        let found: any[] = [];
        if (or) {
          const { data } = await db.from("store_products").select(COLS).eq("store_id", storeId).or(or).limit(200);
          found = (data ?? []) as any[];
        }
        const ranked = rankProducts(text, found.map((r) => ({ ...r, barcode: r.barcode ?? "" })), (r: any) => [r.brand]);
        if (ranked.length < 3 && text.length >= 3 && !digits) {
          const { data } = await db.from("store_products").select(COLS).eq("store_id", storeId).limit(CANDIDATES);
          const seen = new Set(ranked.map((r: any) => r.id));
          const fuzzy = fuzzyMatches(text, ((data ?? []) as any[]).map((r) => ({ item: r, fields: [r.title, r.brand] }))).map((m) => m.item);
          for (const r of fuzzy) if (!seen.has(r.id)) ranked.push(r);
        }
        rows = ranked.slice(0, limit) as any[];
      }
    }
    const products = await withLastCosts(storeId, supplier_id, rows);

    let library: ReturnType<typeof libraryHit>[] = [];
    if ((source === "all" || source === "library") && text.length >= 2) {
      const { data } = await searchLibrary<any>(LIB_COLS, { q, limit: limit * 2 });
      const have = await inStore(storeId, data.map((r) => r.id));
      library = data.filter((r) => !have.has(r.id)).slice(0, limit).map(libraryHit);
    }
    return c.json({ products, library }, 200);
  }
);

// ─── GET /pos/suppliers/{id}/usual-products ──────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/{id}/usual-products",
    operationId: "posSupplierUsualProducts",
    tags: ["pos"],
    security: bearer,
    middleware: [gate()] as const,
    request: { params: IdParam, query: posUsualProductsQuery },
    responses: { 200: json(PosUsualProductsResponse), ...errs },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { id } = c.req.valid("param");
    const { limit } = c.req.valid("query");
    if (!(await supplierExists(storeId, id))) return c.json({ error: "Supplier not found or access denied." }, 404);
    const items = await supplierItemRows(storeId, id);
    const top = aggregateUsual(items).slice(0, limit * 2);
    if (!top.length) return c.json({ products: [] }, 200);
    const { data } = await supabaseAdmin.from("store_products").select(COLS).eq("store_id", storeId).in("id", top.map((t) => t.product_id));
    const byId = new Map(((data ?? []) as any[]).map((r) => [r.id as string, r]));
    const costs = pickLastCosts(items as CostRow[]);
    const products = top.flatMap((t) => {
      const row = byId.get(t.product_id);
      return row ? [{ ...toPurchaseProduct(row, costs.get(t.product_id)), times: t.times, last_qty: t.last_qty }] : [];
    });
    return c.json({ products: products.slice(0, limit) }, 200);
  }
);

export default app;
