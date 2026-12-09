// Blink POS catalog — request/response schemas (routes/pos/catalog).
import { z } from "../openapi";
import { SALE_UNITS } from "../lib/pos-catalog";
import { SoldBySchema } from "./marketplace";

const unit = z.enum(SALE_UNITS);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

export const PosProductSchema = z
  .object({
    id: z.string().uuid(),
    title: z.string(),
    description: z.string().nullable(),
    image: z.string(),
    photos: z.array(z.string()),
    brand: z.string(),
    category: z.string().openapi({ description: "Store category name ('' = none)" }),
    barcodes: z.array(z.string()).openapi({ description: "Unit codes (carton codes excluded), the primary one first" }),
    pack_barcodes: z.array(z.string()).openapi({ description: "Codes printed on the carton (pos_barcodes.is_pack)" }),
    price: z.number().openapi({ description: "Till price = coalesce(pos_price, online price)" }),
    pos_price: z.number().nullable(),
    pack_qty: z.number().nullable().openapi({ description: "Units inside one carton; null = no carton" }),
    pack_price: z.number().nullable().openapi({ description: "Price of the whole carton at the till" }),
    price_2: z.number().nullable().openapi({ description: "Till price level 2 (semi-wholesale); null = not set" }),
    price_3: z.number().nullable().openapi({ description: "Till price level 3 (wholesale); null = not set" }),
    online_price: z.number().openapi({ description: "What Blink customers pay (store_products.price)" }),
    cost_price: z.number().nullable().openapi({ description: "Hidden (null) from cashiers" }),
    stock: z.number(),
    min_stock: z.number(),
    sale_unit: unit,
    production_date: date.nullable(),
    expiry_date: date.nullable(),
    is_available: z.boolean(),
    review_status: z.enum(["approved", "pending", "rejected"]),
    review_note: z.string().nullable(),
    suggested_price: z.number().nullable(),
    blink_price: z.number().nullable().openapi({ description: "Blink's reference price (the ±20% auto-accept band centres on it); null when unset" }),
    suggestion_status: z.enum(["pending", "accepted", "declined"]).nullable(),
    library_product_id: z.string().uuid().nullable(),
    avg_cost: z.number().nullable().openapi({ description: "Average buy price of the units on the shelf (batches); null when unknown. Hidden (null) from cashiers" }),
    last_cost: z.number().nullable().openapi({ description: "Last / default buy price (store_products.cost_price). Hidden (null) from cashiers" }),
    margin_pct: z.number().nullable().openapi({ description: "Till price vs avg (else last) buy price. Hidden (null) from cashiers" }),
    owed: z.number().openapi({ description: "Units sold past zero, not yet covered by an arrival" }),
    unknown_cost_qty: z.number().openapi({ description: "On-shelf units with no buy price" }),
    next_expiry: z.string().nullable().openapi({ description: "Earliest expiry among the batches on the shelf (YYYY-MM-DD)" }),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi("PosProduct");

export const PosProductListResponse = z
  .object({ products: z.array(PosProductSchema), total: z.number().int() })
  .openapi("PosProductListResponse");
export const PosProductResponse = z.object({ product: PosProductSchema }).openapi("PosProductResponse");

export const posListProductsSchema = z.object({
  q: z.string().optional().openapi({ description: "Name, brand or barcode" }),
  category: z.string().optional(),
  filter: z.enum(["low", "out", "expiring", "expired", "no_cost", "negative"]).optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(5000),
  offset: z.coerce.number().int().min(0).default(0),
});

export const posExpiringSchema = z.object({
  days: z.coerce.number().int().min(0).max(365).default(30).openapi({ description: "Window; past-expiry items are always included" }),
});

const productWriteFields = {
  title: z.string().trim().min(1).max(200),
  description: z.string().nullable().optional(),
  image: z.string().optional().openapi({ description: "Main photo URL ('' = none)" }),
  brand: z.string().optional(),
  category: z.string().trim().optional().openapi({ description: "Category name" }),
  barcodes: z.array(z.string().trim().min(1).max(64)).max(20).optional().openapi({ description: "Unit codes, first = primary. Carton codes are left alone unless pack_barcodes is sent" }),
  pack_barcodes: z.array(z.string().trim().min(1).max(64)).max(20).optional().openapi({ description: "Codes printed on the carton; absent = unchanged, [] = none. A code cannot be both a unit and a pack code" }),
  pos_price: z.number().nonnegative().optional().openapi({ description: "Till price" }),
  pack_qty: z.number().positive().max(999_999_999).nullable().optional().openapi({ description: "Units in one carton; absent = unchanged, null = no carton" }),
  pack_price: z.number().nonnegative().max(99_999_999.99).nullable().optional().openapi({ description: "Carton price at the till; absent = unchanged, null = clear" }),
  price_2: z.number().nonnegative().max(99_999_999.99).nullable().optional().openapi({ description: "Till price level 2; absent = unchanged, null = clear" }),
  price_3: z.number().nonnegative().max(99_999_999.99).nullable().optional().openapi({ description: "Till price level 3; absent = unchanged, null = clear" }),
  cost_price: z.number().nonnegative().nullable().optional(),
  stock: z.number().nonnegative().optional(),
  min_stock: z.number().nonnegative().optional(),
  sale_unit: unit.optional(),
  production_date: date.nullable().optional(),
  expiry_date: date.nullable().optional(),
  is_available: z.boolean().optional(),
};

export const posCreateProductSchema = z
  .object({
    ...productWriteFields,
    online_price: z.number().positive().optional().openapi({
      description: "Blink online price (> 0). Defaults to pos_price. Becomes Blink's reference price; the product waits for review.",
    }),
  })
  .openapi("PosCreateProductBody");

// Stock is not editable on update: it only changes through POST /products/{id}/stock/adjust
// (a stray `stock` key from an older client is stripped, not rejected).
const { stock: _stockOnCreateOnly, ...productUpdateFields } = productWriteFields;

export const posUpdateProductSchema = z
  .object({
    ...productUpdateFields,
    title: productWriteFields.title.optional(),
    online_price: z.number().positive().optional().openapi({
      description: "A different online price is a price suggestion (auto-accepted within ±20% of Blink's reference, else staff review)",
    }),
    expected_updated_at: z.string().optional().openapi({ description: "409 stale if the product changed since this timestamp" }),
  })
  .openapi("PosUpdateProductBody");

export const PosCatalogError = z
  .object({ error: z.string(), code: z.string().optional(), field: z.string().optional() })
  .openapi("PosCatalogError");

export const posDeleteManySchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(1000) }).openapi("PosDeleteManyBody");
export const PosDeleteManyResponse = z
  .object({ success: z.boolean(), deleted: z.number().int() })
  .openapi("PosDeleteManyResponse");

export const posImportRowSchema = z.object({
  name: z.string().trim().min(1, "is required").max(200, "must be 200 characters or fewer"),
  barcode: z
    .union([z.string(), z.number()])
    .transform((v) => String(v).trim())
    .pipe(z.string().min(1, "is required").max(64, "must be 64 characters or fewer")),
  price: z.coerce.number().finite("must be a number").min(0, "cannot be negative"),
  cost_price: z.coerce.number().finite("must be a number").min(0, "cannot be negative").optional(),
  stock: z.coerce.number().finite("must be a number").min(0, "cannot be negative"),
  min_stock: z.coerce.number().finite("must be a number").min(0, "cannot be negative").optional(),
  unit: z.string().optional(),
  image: z.string().url("must be a valid URL").optional(),
  category: z.string().optional(),
});

export const posImportProductsSchema = z
  .object({ rows: z.array(z.record(z.string(), z.unknown())).min(1).max(5000) })
  .openapi("PosImportProductsBody");
export const PosImportResponse = z
  .object({
    processed: z.number().int(),
    errors: z.array(z.object({ row: z.number().int(), error: z.string() })),
  })
  .openapi("PosImportResponse");

export const posExportSchema = z.object({
  ids: z.string().optional().openapi({ description: "Comma-separated product ids; their order is kept" }),
});
export const PosExportResponse = z
  .object({
    rows: z.array(
      z.object({
        name: z.string(),
        barcode: z.string(),
        price: z.number(),
        cost_price: z.number(),
        stock: z.number(),
        min_stock: z.number(),
        unit: z.string(),
        image: z.string(),
        category: z.string(),
      })
    ),
  })
  .openapi("PosExportResponse");

// ─── Categories ──────────────────────────────────────────────────────
export const PosCategorySchema = z
  .object({ id: z.string().openapi({ description: "Same as name (names are unique per store)" }), name: z.string(), product_count: z.number().int() })
  .openapi("PosCategory");
export const PosCategoryListResponse = z.object({ categories: z.array(PosCategorySchema) }).openapi("PosCategoryListResponse");
export const posSaveCategorySchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    rename_from: z.string().trim().min(1).optional().openapi({ description: "Rename this category (products follow)" }),
  })
  .openapi("PosSaveCategoryBody");
export const posDeleteCategorySchema = z.object({ name: z.string().trim().min(1) }).openapi("PosDeleteCategoryBody");
export const posImportCategoriesSchema = z
  .object({ rows: z.array(z.record(z.string(), z.unknown())).min(1).max(5000) })
  .openapi("PosImportCategoriesBody");

// ─── Discovery (Blink library) ───────────────────────────────────────
export const posLibrarySearchSchema = z.object({
  q: z.string().optional(),
  category: z.string().optional(),
});
export const PosLibraryProductSchema = z
  .object({
    id: z.string().uuid(),
    name_en: z.string().nullable(),
    name_fr: z.string().nullable(),
    name_ar: z.string().nullable(),
    description_en: z.string().nullable(),
    description_fr: z.string().nullable(),
    description_ar: z.string().nullable(),
    barcode: z.string().nullable(),
    brand: z.string().nullable(),
    category: z.string().nullable(),
    unit: z.string().nullable(),
    sold_by: SoldBySchema,
    photos: z.array(z.string()),
    in_store: z.boolean().openapi({ description: "Already in this store's catalog" }),
  })
  .openapi("PosLibraryProduct");
export const PosLibraryCategorySchema = z
  .object({
    name_en: z.string(),
    name_fr: z.string(),
    name_ar: z.string(),
    icon: z.string().openapi({ description: "SF-Symbol name (the app's icon vocabulary)" }),
  })
  .openapi("PosLibraryCategory");
export const PosLibraryListResponse = z
  .object({
    products: z.array(PosLibraryProductSchema),
    categories: z.array(z.string()),
    category_details: z.array(PosLibraryCategorySchema),
  })
  .openapi("PosLibraryListResponse");
export const posLibraryAddSchema = z
  .object({
    online_price: z.number().positive().openapi({ description: "Required (> 0): the online price waits for staff review (suggested_price, pending)" }),
    pos_price: z.number().nonnegative().optional(),
    cost_price: z.number().nonnegative().nullable().optional(),
    stock: z.number().nonnegative().optional(),
    min_stock: z.number().nonnegative().optional(),
    category: z.string().trim().optional(),
    sale_unit: unit.optional(),
  })
  .openapi("PosLibraryAddBody");

export const posImageFromUrlSchema = z
  .object({ url: z.string().trim().min(1).max(2048) })
  .openapi("PosImageFromUrlBody");
export const PosImageFromUrlResponse = z
  .object({ url: z.string().openapi({ description: "Public URL in Blink storage" }) })
  .openapi("PosImageFromUrlResponse");
