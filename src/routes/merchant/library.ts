import { supabaseAdmin } from "../../lib/supabase";
import { searchLibrary } from "../../lib/library-match";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { LibraryListResponse, listLibrarySchema } from "../../validators/merchant";

const app = router();

// ─── Merchant: browse the Blink Library (published items) ────────────
const route = createRoute({
  method: "get",
  path: "/library",
  operationId: "listMerchantLibrary",
  tags: ["merchant"],
  security: bearer,
  request: { query: listLibrarySchema },
  responses: {
    200: json(LibraryListResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
  },
});

const COLUMNS =
  "id, name_en, name_fr, name_ar, description_en, description_fr, description_ar, barcode, brand, category, unit, sold_by, photos";

app.openapi(route, async (c) => {
  const { q, category, sold_by, page, limit } = c.req.valid("query");

  // Ranked, folded search in any app language (see searchLibrary).
  const [{ data, total, error }, { data: cats }] = await Promise.all([
    searchLibrary<any>(COLUMNS, { q, category, soldBy: sold_by, limit, offset: (page - 1) * limit }),
    supabaseAdmin
      .from("library_categories")
      .select("name_en, name_fr, name_ar, icon")
      .eq("status", "active")
      .order("sort_order", { ascending: true }),
  ]);
  if (error) return c.json({ error }, 400);

  return c.json(
    {
      products: data ?? [],
      pagination: { page, limit, total },
      categories: (cats ?? []).map((r: { name_en: string }) => r.name_en).filter(Boolean),
      // Localized names so the app can label category chips in the user's language.
      category_details: (cats ?? [])
        .filter((r: { name_en: string }) => r.name_en)
        .map((r: any) => ({
          name_en: r.name_en,
          name_fr: r.name_fr ?? "",
          name_ar: r.name_ar ?? "",
          icon: r.icon || "square.grid.2x2.fill",
        })),
    },
    200
  );
});

export default app;
