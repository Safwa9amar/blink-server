// Staff curation of the Blink Library from the catalog review: find similar
// library items for a reviewed product, and add it to the library by hand
// (never automatic). Tagged admin-* so orval skips it; the dashboard calls it.
import { matchLibrary, withLibraryRows } from "../../lib/library-match";
import { applyPromoteToLibrary, LIBRARY_ADMIN_COLUMNS } from "../../lib/staff-catalog-actions";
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

const ADMIN_COLUMNS = LIBRARY_ADMIN_COLUMNS;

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

app.openapi(promoteRoute, async (c) => {
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const r = await applyPromoteToLibrary(id, body);
  if (r.ok) return r.linked ? c.json({ library_product: r.library_product as any, linked: true }, 200) : c.json({ library_product: r.library_product as any, linked: false }, 201);
  if (r.status === 404) return c.json({ error: r.error }, 404);
  if (r.code === "library_duplicate") return c.json({ error: r.error, code: r.code, library_product: r.library_product as any }, 409);
  if (r.status === 400) return c.json({ error: r.error, code: r.code }, 400);
  return c.json({ error: r.error, code: r.code }, 409);
});

export default app;
