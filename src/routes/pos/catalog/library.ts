// /pos/catalog/library — product discovery over the Blink Library (replaces the
// safwanPos AI + Google-images scraper). "Add to my store" follows the library
// add rules of POST /merchant/stores/{id}/products: the product goes live
// (approved) with the library's content; the merchant sets prices, stock, category.
import { normalizeBarcodes, searchTerm } from "../../../lib/pos-catalog";
import { merchantWritableFields } from "../../../lib/product-review";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router, z } from "../../../openapi";
import {
  PosCatalogError,
  PosLibraryListResponse,
  PosProductResponse,
  posLibraryAddSchema,
  posLibrarySearchSchema,
} from "../../../validators/pos-catalog";
import { loadProduct, productDto } from "./shared";

const app = router();
const common = { 401: errorResponses[401], 403: errorResponses[403] } as const;
const COLUMNS =
  "id, name_en, name_fr, name_ar, description_en, description_fr, description_ar, barcode, brand, category, unit, photos";

app.openapi(
  createRoute({
    method: "get",
    path: "/library",
    operationId: "posSearchLibrary",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { query: posLibrarySearchSchema },
    responses: { 200: json(PosLibraryListResponse), 400: errorResponses[400], ...common },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { q, category } = c.req.valid("query");
    let query = supabaseAdmin
      .from("library_products")
      .select(COLUMNS)
      .eq("status", "published")
      .order("name_en", { ascending: true })
      .limit(300);
    if (category) query = query.eq("category", category);
    const term = q ? searchTerm(q) : "";
    if (term) {
      query = query.or(
        `name_en.ilike.%${term}%,name_fr.ilike.%${term}%,name_ar.ilike.%${term}%,brand.ilike.%${term}%,barcode.ilike.%${term}%`
      );
    }
    const [{ data, error }, { data: cats }] = await Promise.all([
      query,
      supabaseAdmin.from("library_categories").select("name_en, name_fr, name_ar, icon").eq("status", "active").order("sort_order", { ascending: true }),
    ]);
    if (error) return c.json({ error: error.message }, 400);

    const ids = (data ?? []).map((p: any) => p.id);
    const have = new Set<string>();
    if (ids.length) {
      const { data: mine } = await supabaseAdmin
        .from("store_products")
        .select("library_product_id")
        .eq("store_id", storeId)
        .in("library_product_id", ids);
      for (const r of mine ?? []) if (r.library_product_id) have.add(r.library_product_id);
    }
    return c.json(
      {
        products: (data ?? []).map((p: any) => ({ ...p, photos: p.photos ?? [], in_store: have.has(p.id) })),
        categories: (cats ?? []).map((r: { name_en: string }) => r.name_en).filter(Boolean),
        category_details: (cats ?? [])
          .filter((r: { name_en: string }) => r.name_en)
          .map((r: any) => ({ name_en: r.name_en, name_fr: r.name_fr ?? "", name_ar: r.name_ar ?? "", icon: r.icon || "square.grid.2x2.fill" })),
      },
      200
    );
  }
);

app.openapi(
  createRoute({
    method: "post",
    path: "/library/{id}/add",
    operationId: "posAddLibraryProduct",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: {
      params: z.object({ id: z.string().uuid().openapi({ param: { name: "id", in: "path" } }) }),
      body: { ...json(posLibraryAddSchema), required: true },
    },
    responses: {
      201: json(PosProductResponse, "Added: live online with the library's content"),
      400: json(PosCatalogError, "Already in this store"),
      404: errorResponses[404],
      ...common,
    },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const body = c.req.valid("json");
    const { data: lib } = await supabaseAdmin
      .from("library_products")
      .select("*")
      .eq("id", c.req.valid("param").id)
      .eq("status", "published")
      .maybeSingle();
    if (!lib) return c.json({ error: "Library product not found" }, 404);

    const { data: dup } = await supabaseAdmin
      .from("store_products")
      .select("id")
      .eq("store_id", storeId)
      .eq("library_product_id", lib.id)
      .maybeSingle();
    if (dup) return c.json({ error: "Product already in this store", code: "already_in_store" }, 400);

    if (lib.barcode) {
      const { data: taken } = await supabaseAdmin
        .from("pos_barcodes")
        .select("code")
        .eq("store_id", storeId)
        .eq("code", String(lib.barcode).trim())
        .limit(1);
      if (taken?.length) return c.json({ error: `Barcode ${lib.barcode} is already in use by another product.`, code: "barcode_taken" }, 400);
    }

    const photos: string[] = lib.photos ?? [];
    // Only category / stock / availability are the merchant's on a library product.
    const mine = merchantWritableFields(true, { category: body.category ?? lib.category, stock: body.stock ?? 0 });
    const { data, error } = await supabaseAdmin
      .from("store_products")
      .insert({
        store_id: storeId,
        title: lib.name_en || lib.name_fr || lib.name_ar,
        description: lib.description_en || null,
        barcode: normalizeBarcodes([lib.barcode ?? ""])[0] ?? "",
        brand: lib.brand,
        unit: lib.unit || null,
        photos,
        image: photos[0] ?? "",
        library_product_id: lib.id,
        review_status: "approved" as const,
        price: body.online_price,
        blink_price: body.online_price,
        price_update_source: "created" as const,
        price_updated_by: c.get("userId"),
        pos_price: body.pos_price ?? null,
        cost_price: body.cost_price ?? null,
        min_stock: body.min_stock ?? 0,
        sale_unit: body.sale_unit ?? "each",
        ...mine,
      })
      .select("id")
      .single();
    if (error || !data) return c.json({ error: error?.message ?? "Could not add product" }, 400);

    // Keep the library's "stores stocking this item" metric in step.
    const { count } = await supabaseAdmin
      .from("store_products")
      .select("id", { count: "exact", head: true })
      .eq("library_product_id", lib.id);
    await supabaseAdmin.from("library_products").update({ store_count: count ?? 0 }).eq("id", lib.id);

    return c.json({ product: productDto(c, await loadProduct(storeId, data.id)) }, 201);
  }
);

export default app;
