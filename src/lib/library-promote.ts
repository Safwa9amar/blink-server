// Pure decisions for adding a reviewed merchant product to the Blink Library
// (POST /merchant/admin/products/{id}/library). Staff do it by hand after a
// review — it is never automatic. Once a product is linked to a library
// product, the existing library rule (product-review.ts merchantWritableFields)
// applies: the merchant can only edit its price / stock / category.

export type PromoteProduct = {
  id: string;
  title: string;
  description: string | null;
  barcode: string | null;
  brand: string | null;
  category: string | null;
  unit: string | null;
  /** How the merchant sells it (store_products.sold_by); the library item keeps it. */
  sold_by?: "unit" | "weight" | null;
  photos: string[] | null;
  image: string | null;
  review_status: string;
  library_product_id: string | null;
};

export type PromoteBody = {
  name_en?: string;
  name_fr?: string;
  name_ar?: string;
  description_en?: string;
  description_fr?: string;
  description_ar?: string;
  category?: string;
  status?: "published" | "draft";
};

/** Why a product can't be promoted, or null when it can. */
export function promoteBlocker(
  p: Pick<PromoteProduct, "review_status" | "library_product_id">
): { code: "not_approved" | "already_in_library"; error: string } | null {
  if (p.review_status !== "approved") {
    return { code: "not_approved", error: "Only an approved product can be added to the Blink Library." };
  }
  if (p.library_product_id) {
    return { code: "already_in_library", error: "This product is already in the Blink Library." };
  }
  return null;
}

/** Canonical (stored) library category name for `wanted`, case-insensitively; null when unknown. */
export function resolveLibraryCategory(
  wanted: string | null | undefined,
  categories: string[]
): string | null {
  const w = (wanted ?? "").trim().toLowerCase();
  if (!w) return null;
  return categories.find((c) => c.trim().toLowerCase() === w) ?? null;
}

/** First non-blank of the body's category then the product's, resolved against the library's. */
export function pickLibraryCategory(
  bodyCategory: string | undefined,
  productCategory: string | null,
  categories: string[]
): string | null {
  return bodyCategory?.trim()
    ? resolveLibraryCategory(bodyCategory, categories)
    : resolveLibraryCategory(productCategory, categories);
}

/** The library_products row for a promoted product (staff edits win, the product fills the gaps). */
export function libraryRowFromProduct(p: PromoteProduct, body: PromoteBody, category: string) {
  const description = p.description || "";
  return {
    name_en: body.name_en || p.title,
    name_fr: body.name_fr || p.title,
    name_ar: body.name_ar || "",
    description_en: body.description_en || description,
    description_fr: body.description_fr || description,
    description_ar: body.description_ar || "",
    barcode: (p.barcode ?? "").trim(),
    brand: p.brand ?? "",
    category,
    unit: p.unit || "",
    sold_by: p.sold_by === "weight" ? "weight" : "unit",
    photos: p.photos?.length ? p.photos.slice(0, 5) : p.image ? [p.image] : [],
    status: body.status ?? "published",
    source: "merchant",
    source_ref: p.id,
    store_count: 1,
  };
}
