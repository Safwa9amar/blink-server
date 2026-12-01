// Staff curation of the Blink Library from the catalog review: find similar
// library items for a reviewed product, and add it to the library by hand
// (never automatic). Tagged admin-* so orval skips it; the dashboard calls it.
import { matchLibrary, withLibraryRows } from "../../lib/library-match";
import {
  libraryRowFromProduct,
  pickLibraryCategory,
  promoteBlocker,
  type PromoteProduct,
} from "../../lib/library-promote";
import { supabaseAdmin } from "../../lib/supabase";
import { requireStaffRole } from "../../middleware/staff-roles";
import { bearer, createRoute, errorResponses, IdParam, json, router } from "../../openapi";
import {
  AdminLibraryMatchResponse,
  CatalogError,
  LibraryDuplicateError,
  promoteToLibrarySchema,
  PromoteToLibraryResponse,
} from "../../validators/merchant";

const app = router();

/** Same roles as the rest of the catalog review. */
const catalogStaff = requireStaffRole("commerce_admin");

/** Everything staff see of a library row (status + provenance on top of the merchant columns). */
const ADMIN_COLUMNS =
  "id, name_en, name_fr, name_ar, description_en, description_fr, description_ar, barcode, brand, category, unit, sold_by, photos, status, source, source_ref, store_count";

// ─── Staff: library products similar to a reviewed product ───────────
const matchesRoute = createRoute({
  method: "get",
  path: "/admin/products/{id}/library-matches",
  operationId: "listProductLibraryMatches",
  tags: ["admin-merchant"],
  security: bearer,
  middleware: [catalogStaff] as const,
  request: { params: IdParam },
  responses: {
    200: json(AdminLibraryMatchResponse),
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
  },
});

app.openapi(matchesRoute, async (c) => {
  const { id } = c.req.valid("param");
  const { data: product } = await supabaseAdmin
    .from("store_products")
    .select("title, brand, barcode")
    .eq("id", id)
    .maybeSingle();
  if (!product) return c.json({ error: "Product not found" }, 404);

  const hits = await matchLibrary({ barcode: product.barcode, name: product.title, brand: product.brand }, 5);
  const matches = await withLibraryRows<any>(hits, ADMIN_COLUMNS);

  // The SQL function only returns published items, but a draft / archived one
  // still blocks a promotion (unique barcode): surface it for the barcode check.
  const barcode = (product.barcode ?? "").trim();
  if (barcode && !matches.some((m) => m.barcode === barcode)) {
    const { data: any_ } = await supabaseAdmin
      .from("library_products")
      .select(ADMIN_COLUMNS)
      .eq("barcode", barcode)
      .limit(1)
      .maybeSingle();
    if (any_) matches.unshift({ ...(any_ as any), match: "barcode" as const, score: 1 });
  }
  return c.json({ matches }, 200);
});

// ─── Staff: add a reviewed product to the Blink Library ──────────────
// Optionally links to an existing library product instead (link_library_product_id).
// Once linked, the existing library rule applies (product-review.ts): the
// merchant can only edit that product's price / stock / category from then on.
const promoteRoute = createRoute({
  method: "post",
  path: "/admin/products/{id}/library",
  operationId: "promoteProductToLibrary",
  tags: ["admin-merchant"],
  security: bearer,
  middleware: [catalogStaff] as const,
  request: { params: IdParam, body: { ...json(promoteToLibrarySchema), required: true } },
  responses: {
    200: json(PromoteToLibraryResponse, "Linked to an existing library product"),
    201: json(PromoteToLibraryResponse, "Added to the library"),
    400: json(CatalogError, "Bad request (code category_required)"),
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    409: {
      content: { "application/json": { schema: LibraryDuplicateError.or(CatalogError) } },
      description:
        "Refused (code not_approved | already_in_library, or library_duplicate with the existing library_product: link instead)",
    },
  },
});

/** Keep the library's "stores stocking this item" metric in step (like products-create). */
async function refreshStoreCount(libraryId: string) {
  const { count } = await supabaseAdmin
    .from("store_products")
    .select("id", { count: "exact", head: true })
    .eq("library_product_id", libraryId);
  await supabaseAdmin
    .from("library_products")
    .update({ store_count: count ?? 0 })
    .eq("id", libraryId);
}

app.openapi(promoteRoute, async (c) => {
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");

  const { data: product } = await supabaseAdmin.from("store_products").select("*").eq("id", id).maybeSingle();
  if (!product) return c.json({ error: "Product not found" }, 404);
  const p = product as unknown as PromoteProduct;

  const blocked = promoteBlocker(p);
  if (blocked) return c.json(blocked, 409);

  // Link to an existing library product (the duplicate-barcode resolution).
  if (body.link_library_product_id) {
    const { data: lib } = await supabaseAdmin
      .from("library_products")
      .select("id")
      .eq("id", body.link_library_product_id)
      .maybeSingle();
    if (!lib) return c.json({ error: "Library product not found" }, 404);
    const { error } = await supabaseAdmin
      .from("store_products")
      .update({ library_product_id: lib.id })
      .eq("id", id)
      .is("library_product_id", null); // never re-point an already linked product
    if (error) throw new Error(`[admin-library] link failed: ${error.message}`);
    await refreshStoreCount(lib.id);
    const { data: linked } = await supabaseAdmin.from("library_products").select(ADMIN_COLUMNS).eq("id", lib.id).single();
    return c.json({ library_product: linked as any, linked: true }, 200);
  }

  const duplicate = async () => {
    const { data: dup } = await supabaseAdmin
      .from("library_products")
      .select(ADMIN_COLUMNS)
      .eq("barcode", (p.barcode ?? "").trim())
      .limit(1)
      .maybeSingle();
    return dup
      ? c.json(
          {
            error: "A library product already has this barcode — link it instead.",
            code: "library_duplicate" as const,
            library_product: dup as any,
          },
          409
        )
      : null;
  };
  if ((p.barcode ?? "").trim()) {
    const dup = await duplicate();
    if (dup) return dup;
  }

  const { data: cats } = await supabaseAdmin.from("library_categories").select("name_en");
  const category = pickLibraryCategory(
    body.category,
    p.category,
    (cats ?? []).map((r: { name_en: string }) => r.name_en).filter(Boolean)
  );
  if (!category) {
    return c.json(
      {
        error: "Pick a Blink Library category: the product's category is not one of them.",
        code: "category_required" as const,
      },
      400
    );
  }

  const { data: created, error } = await supabaseAdmin
    .from("library_products")
    .insert(libraryRowFromProduct(p, body, category))
    .select(ADMIN_COLUMNS)
    .single();
  if (error) {
    // Lost a race on the unique barcode index.
    if (error.code === "23505") {
      const dup = await duplicate();
      if (dup) return dup;
    }
    throw new Error(`[admin-library] insert failed: ${error.message}`);
  }

  const { error: linkError } = await supabaseAdmin
    .from("store_products")
    .update({ library_product_id: created.id })
    .eq("id", id)
    .is("library_product_id", null);
  if (linkError) throw new Error(`[admin-library] link failed: ${linkError.message}`);
  return c.json({ library_product: created as any, linked: false }, 201);
});

export default app;
