import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgPolicy,
  pgTable,
  real,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { timestamps } from "./_shared";
import { users } from "./users";

// Customer-facing marketplace: categories → stores → products. Mirrors the
// mobile app's MarketplaceCategory / MarketplaceStore / MarketplaceProduct
// (blink/types/marketplace.types.ts). Catalog rows are public-read for any
// signed-in user; writes are server-side (service role) — 00032_marketplace.sql.

export interface PosSettings {
  invoice_title?: string;
  invoice_footer?: string;
  tax_id1_label?: string;
  tax_id1_value?: string;
  tax_id2_label?: string;
  tax_id2_value?: string;
  tax_id3_label?: string;
  tax_id3_value?: string;
  tax_id4_label?: string;
  tax_id4_value?: string;
  invoice_prefix?: string;
  stamp_mode?: "none" | "cash";
  stamp_rate?: number;
  stamp_min?: number;
  stamp_max?: number;
  address?: string;
  email?: string;
  website?: string;
}

const money = (name: string) => numeric(name, { precision: 10, scale: 2 }).$type<number>();

// `under_review` = merchant-created, awaiting staff approval (00035_merchant.sql).
export const storeStatus = pgEnum("store_status", ["active", "inactive", "under_review"]);
// Private stores show their card to everyone, their catalog only to members.
export const storeVisibility = pgEnum("store_visibility", ["public", "private"]);
export const storeCustomerStatus = pgEnum("store_customer_status", ["member", "pending", "declined", "blocked"]);
export const storeCustomerSource = pgEnum("store_customer_source", ["phone", "request", "link"]);
// Manual merchant products need staff review before customers see them.
export const productReviewStatus = pgEnum("product_review_status", [
  "approved",
  "pending",
  "rejected",
]);
export const priceSuggestionStatus = pgEnum("price_suggestion_status", [
  "pending",
  "accepted",
  "rejected",
]);

export interface StoreMenuCategory {
  id: string;
  title: string;
}

export interface StoreShift {
  open: string; // "HH:MM"
  close: string; // "HH:MM"
}

/** Weekly opening hours keyed by day (sat..fri) — mirrors the app's WeekHours. */
export type StoreWeekHours = Record<string, { enabled: boolean; shifts: StoreShift[] }>;

export interface StoreAdditionalDoc {
  id: string;
  name: string;
  url: string;
}

export interface StoreDocuments {
  commercial_register_front_url?: string | null;
  commercial_register_back_url?: string | null;
  nif?: string;
  nis?: string;
  additional_docs?: StoreAdditionalDoc[];
}

/** One staff verdict in `stores.document_review` (src/lib/store-documents.ts). */
export interface StoreDocumentReviewEntry {
  status: "verified" | "rejected";
  reason: string | null;
  /** The document value staff looked at (scan URL, or the NIF / NIS number). */
  value: string;
  reviewed_at: string;
  reviewed_by: string | null;
}

/** Keyed by commercial_register_front | commercial_register_back | nif | nis. */
export type StoreDocumentReview = Partial<
  Record<"commercial_register_front" | "commercial_register_back" | "nif" | "nis", StoreDocumentReviewEntry>
>;

export const marketplaceCategories = pgTable(
  "marketplace_categories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Stable key stores reference (stores.category_slugs) and the app routes on.
    slug: text("slug").notNull().unique(),
    // i18n key resolved by the app, e.g. "marketplace.categories.restaurant".
    labelKey: text("label_key").notNull(),
    icon: text("icon").notNull().default("square.grid.2x2"),
    bgColor: text("bg_color").notNull().default("#F2F2F7"),
    iconColor: text("icon_color").notNull().default("#8E8E93"),
    sortOrder: integer("sort_order").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    ...timestamps,
  },
  () => [
    pgPolicy("marketplace_categories_select_all", {
      for: "select",
      using: sql`auth.role() = 'authenticated'`,
    }),
  ]
);

export const stores = pgTable(
  "stores",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The merchant who runs it; null for platform-seeded stores.
    ownerId: uuid("owner_id").references(() => users.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    image: text("image").notNull().default(""),
    rating: real("rating").notNull().default(0),
    reviewCount: integer("review_count").notNull().default(0),
    location: text("location"),
    latitude: doublePrecision("latitude"),
    longitude: doublePrecision("longitude"),
    openingHours: text("opening_hours"),
    isOpen: boolean("is_open").notNull().default(true),
    deliveryFee: money("delivery_fee").notNull().default(0),
    deliveryTime: text("delivery_time"),
    minOrder: money("min_order").notNull().default(0),
    categorySlugs: text("category_slugs").array().notNull().default(sql`'{}'::text[]`),
    isFeatured: boolean("is_featured").notNull().default(false),
    isSupermarket: boolean("is_supermarket").notNull().default(false),
    menuCategories: jsonb("menu_categories").$type<StoreMenuCategory[]>().notNull().default([]),
    status: storeStatus("status").notNull().default("active"),
    // Merchant-managed fields (00035_merchant.sql).
    description: text("description"),
    phone: text("phone"),
    whatsapp: text("whatsapp"),
    email: text("email"),
    logo: text("logo"),
    // Extra storefront photos (the cover is `image`).
    gallery: text("gallery").array().notNull().default(sql`'{}'::text[]`),
    city: text("city"),
    wilaya: text("wilaya"),
    hours: jsonb("hours").$type<StoreWeekHours>(),
    documents: jsonb("documents").$type<StoreDocuments>().notNull().default({}),
    manualOverride: boolean("manual_override").notNull().default(false),
    isPrimary: boolean("is_primary").notNull().default(false),
    // Weekly revenue goal (Strategy → Weekly Goal), 00036_merchant_flows.sql.
    weeklyGoal: money("weekly_goal").notNull().default(0),
    // Why staff rejected / deactivated the store — shown to the merchant, kept
    // while they resubmit, cleared on approval. Null on an inactive store = hidden
    // for another reason (20261010144215_store_review_note.sql, src/lib/store-review.ts).
    reviewNote: text("review_note"),
    // Staff's verdict per required document, valid only while it matches the
    // current value in `documents` (20261010163208_store_document_review.sql,
    // src/lib/store-documents.ts). Server-written only; never sent to the
    // merchant raw (they get the computed `documents_status`).
    documentReview: jsonb("document_review").$type<StoreDocumentReview>().notNull().default({}),
    // Private stores show their card to everyone but their catalog only to
    // members (store_customers). 20261128120000_private_stores.sql
    visibility: storeVisibility("visibility").notNull().default("public"),
    // Blink POS invoice settings (invoice_title, invoice_footer, tax_id1_label/value,
    // tax_id2_label/value, address, email, website) — 20261129120000_blink_pos.sql.
    posSettings: jsonb("pos_settings").$type<PosSettings>().notNull().default({}),
    ...timestamps,
  },
  (t) => [
    index("idx_stores_owner").on(t.ownerId),
    index("idx_stores_status").on(t.status),
    index("idx_stores_category_slugs").using("gin", t.categorySlugs),
    pgPolicy("stores_select_active", {
      for: "select",
      using: sql`status = 'active' OR auth.uid() = owner_id`,
    }),
  ]
);

export const storeProducts = pgTable(
  "store_products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description"),
    price: money("price").notNull().default(0),
    image: text("image").notNull().default(""),
    tag: text("tag"),
    // Matches one of stores.menu_categories[].id.
    menuCategory: text("menu_category"),
    rating: real("rating"),
    unit: text("unit"),
    isAvailable: boolean("is_available").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    // Merchant catalog fields (00035_merchant.sql). `price` is the live
    // selling price; `blink_price` is Blink's reference price.
    barcode: text("barcode").notNull().default(""),
    brand: text("brand").notNull().default(""),
    category: text("category").notNull().default(""),
    // numeric(12,3): the POS sells by kg / l / m (20261129120000_blink_pos.sql).
    // PostgREST returns it as a JS number.
    stock: numeric("stock", { precision: 12, scale: 3 }).$type<number>().notNull().default(0),
    // In-store till price (null = use `price`); merchant-controlled, no Blink review.
    posPrice: numeric("pos_price", { precision: 10, scale: 2 }).$type<number>(),
    costPrice: numeric("cost_price", { precision: 10, scale: 2 }).$type<number>(),
    // Till cartons and price levels (20261216120000_pos_cartons_price_levels.sql); all null = not set.
    // packQty = units inside one carton; packPrice = price of the whole carton;
    // price2 / price3 = till price levels 2 (semi-wholesale) and 3 (wholesale).
    packQty: numeric("pack_qty", { precision: 12, scale: 3 }).$type<number>(),
    packPrice: numeric("pack_price", { precision: 10, scale: 2 }).$type<number>(),
    price2: numeric("price_2", { precision: 10, scale: 2 }).$type<number>(),
    price3: numeric("price_3", { precision: 10, scale: 2 }).$type<number>(),
    minStock: numeric("min_stock", { precision: 12, scale: 3 }).$type<number>().notNull().default(0),
    // each | kg | g | l | ml | m | box | pack
    saleUnit: text("sale_unit").notNull().default("each"),
    // unit | weight: whole pieces, or decimal kg (customers order 1.5 kg).
    soldBy: text("sold_by").$type<"unit" | "weight">().notNull().default("unit"),
    productionDate: date("production_date"),
    expiryDate: date("expiry_date"),
    photos: text("photos").array().notNull().default(sql`'{}'::text[]`),
    // Plain uuid (FK in the migration) — library_products isn't in this barrel.
    libraryProductId: uuid("library_product_id"),
    reviewStatus: productReviewStatus("review_status").notNull().default("approved"),
    blinkPrice: money("blink_price").notNull().default(0),
    suggestedPrice: numeric("suggested_price", { precision: 10, scale: 2 }).$type<number>(),
    suggestionStatus: priceSuggestionStatus("suggestion_status"),
    // Why staff rejected the product or its price suggestion — shown to the
    // merchant, cleared when they resubmit (20261010130645_merchant_catalog_review.sql).
    reviewNote: text("review_note"),
    // Who last set price / blink_price and through what — every writer sets
    // both with the price; the audit trigger copies them into
    // store_product_price_changes (20261019130000_product_price_history.sql).
    priceUpdatedBy: uuid("price_updated_by").references(() => users.id, { onDelete: "set null" }),
    priceUpdateSource: text("price_update_source").$type<PriceChangeSource>(),
    ...timestamps,
  },
  (t) => [
    index("idx_store_products_store").on(t.storeId),
    check("store_products_pack_qty_check", sql`${t.packQty} IS NULL OR ${t.packQty} > 0`),
    check("store_products_pack_price_check", sql`${t.packPrice} IS NULL OR ${t.packPrice} >= 0`),
    check("store_products_price_2_check", sql`${t.price2} IS NULL OR ${t.price2} >= 0`),
    check("store_products_price_3_check", sql`${t.price3} IS NULL OR ${t.price3} >= 0`),
    pgPolicy("store_products_select_all", {
      for: "select",
      using: sql`auth.role() = 'authenticated' AND EXISTS (SELECT 1 FROM stores s WHERE s.id = store_id AND (s.visibility = 'public' OR s.owner_id = auth.uid() OR EXISTS (SELECT 1 FROM store_customers c WHERE c.store_id = s.id AND c.user_id = auth.uid() AND c.status = 'member')))`,
    }),
  ]
);

export type PriceChangeSource = "created" | "merchant" | "staff" | "library" | "system" | "baseline";

// Append-only price log, written by a trigger on store_products (never by a
// client): one row per insert and per price / blink_price change.
export const storeProductPriceChanges = pgTable(
  "store_product_price_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    productId: uuid("product_id")
      .notNull()
      .references(() => storeProducts.id, { onDelete: "cascade" }),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    // Null on the first row of a product (insert / baseline).
    oldPrice: money("old_price"),
    newPrice: money("new_price").notNull(),
    oldBlinkPrice: money("old_blink_price"),
    newBlinkPrice: money("new_blink_price").notNull(),
    source: text("source").$type<PriceChangeSource>().notNull(),
    changedBy: uuid("changed_by").references(() => users.id, { onDelete: "set null" }),
    changedAt: timestamp("changed_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_price_changes_product").on(t.productId, t.changedAt.desc()),
    index("idx_price_changes_store").on(t.storeId, t.changedAt.desc()),
    pgPolicy("price_changes_select_owner", {
      for: "select",
      using: sql`exists (select 1 from stores s where s.id = store_id and s.owner_id = auth.uid())`,
    }),
  ]
);

// Invite link / QR code per private store. RLS on with no policies: only the
// server (service role) reads it, since `stores` is readable through PostgREST.
export const storeInvites = pgTable(
  "store_invites",
  {
    storeId: uuid("store_id")
      .primaryKey()
      .references(() => stores.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("store_invites_code_key").on(t.code)]
).enableRLS();
