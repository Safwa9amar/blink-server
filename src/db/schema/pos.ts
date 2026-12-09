// Blink POS tables (20261129120000_blink_pos.sql). Service-role only: RLS on, no
// policies — every access goes through blink-server /pos/*. The migration is the
// truth; this file is its Drizzle mirror (types for the routes, drizzle-kit pull).
// Conventions: store_id on every table; `staff_id` = the POS staff member who did it
// (null = the store owner); `actor_user_id` = the Blink user (merchant) behind the till.
// Money numeric(12,2), quantities numeric(12,3), both typed `number` (PostgREST).
// Stored balances (pos_customers.balance, pos_suppliers.balance,
// pos_repair_jobs.paid_amount, store_products.stock) change ONLY in SQL functions.
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { timestamps } from "./_shared";
import { stores, storeProducts } from "./marketplace";
import { storePacks } from "./merchant";
import { users } from "./users";

const money = (name: string) => numeric(name, { precision: 12, scale: 2 }).$type<number>();
const qty = (name: string) => numeric(name, { precision: 12, scale: 3 }).$type<number>();
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
const storeId = () =>
  uuid("store_id")
    .notNull()
    .references(() => stores.id, { onDelete: "cascade" });
const staffRef = (name = "staff_id") =>
  uuid(name).references(() => posStaff.id, { onDelete: "set null" });
const actorRef = (name = "actor_user_id") =>
  uuid(name).references(() => users.id, { onDelete: "set null" });

// ─── Enums ──────────────────────────────────────────────────────────
export const posStaffRole = pgEnum("pos_staff_role", ["manager", "cashier", "repair"]);
export const posPaymentType = pgEnum("pos_payment_type", ["cash", "card", "credit"]);
export const posPaymentKind = pgEnum("pos_payment_kind", ["payment", "write_off"]);
export const posRepairPaymentKind = pgEnum("pos_repair_payment_kind", ["deposit", "payment", "refund"]);
export const posSupplierStatus = pgEnum("pos_supplier_status", ["active", "inactive"]);
export const posPurchaseOrderStatus = pgEnum("pos_purchase_order_status", [
  "pending",
  "partially_received",
  "completed",
  "cancelled",
]);

// ─── Auth / core ────────────────────────────────────────────────────
export const posStaff = pgTable(
  "pos_staff",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    name: text("name").notNull(),
    role: posStaffRole("role").notNull(),
    pinHash: text("pin_hash").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    pinFailedAttempts: integer("pin_failed_attempts").notNull().default(0),
    pinLockedUntil: ts("pin_locked_until"),
    // 20261214120000_pos_staff_permissions.sql: per-staff overrides {key: boolean} over the role defaults (null = defaults) + a display label.
    permissions: jsonb("permissions").$type<Record<string, boolean> | null>(),
    title: text("title"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [index("idx_pos_staff_store").on(t.storeId)]
);

// 20261216130000_pos_owner_till_pin.sql: the owner's till-only PIN (RLS on, no policies: service role only). Never a column on stores.
export const posOwnerPins = pgTable("pos_owner_pins", {
  storeId: uuid("store_id")
    .primaryKey()
    .references(() => stores.id, { onDelete: "cascade" }),
  pinHash: text("pin_hash").notNull(),
  ...timestamps,
});

export const posSessions = pgTable(
  "pos_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    staffId: staffRef(),
    refreshHash: text("refresh_hash").notNull().unique(),
    // Refresh race (20261206120100): siblings handed out while two requests refreshed together, and
    // the token used for the last rotation (valid only inside the grace window).
    altRefreshHashes: text("alt_refresh_hashes").array().notNull().default(sql`'{}'`),
    prevRefreshHash: text("prev_refresh_hash"),
    refreshRotatedAt: ts("refresh_rotated_at"),
    userAgent: text("user_agent"),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
    lastUsedAt: ts("last_used_at"),
    // Till on the PIN screen (server-enforced, see middleware/pos-auth.ts).
    lockedAt: ts("locked_at"),
    ...timestamps,
  },
  (t) => [index("idx_pos_sessions_store").on(t.storeId), index("idx_pos_sessions_user").on(t.userId)]
);

export const posHandoffCodes = pgTable(
  "pos_handoff_codes",
  {
    codeHash: text("code_hash").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    storeId: storeId(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("idx_pos_handoff_store").on(t.storeId)]
);

export const posBarcodes = pgTable(
  "pos_barcodes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    productId: uuid("product_id")
      .notNull()
      .references(() => storeProducts.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    // true = printed on the carton (store_products.pack_qty units); false = a unit code.
    isPack: boolean("is_pack").notNull().default(false),
    ...timestamps,
  },
  (t) => [
    unique("pos_barcodes_store_code_key").on(t.storeId, t.code),
    index("idx_pos_barcodes_store").on(t.storeId),
    index("idx_pos_barcodes_product").on(t.productId),
  ]
);

// ─── Customers & debts ──────────────────────────────────────────────
export const posCustomers = pgTable(
  "pos_customers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    name: text("name").notNull(),
    phone: text("phone"),
    // Last 9 digits (src/lib/phone-key.ts).
    phoneKey: text("phone_key"),
    email: text("email"),
    address: text("address"),
    // 20261217120000_pos_invoices.sql: legal ids printed on invoices (each <= 40 chars).
    nif: text("nif"),
    nis: text("nis"),
    rc: text("rc"),
    ai: text("ai"),
    // What the customer owes the shop — SQL functions only.
    balance: money("balance").notNull().default(0),
    creditLimit: money("credit_limit"),
    lastRemindedAt: ts("last_reminded_at"),
    blinkUserId: uuid("blink_user_id").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    unique("pos_customers_store_email_key").on(t.storeId, t.email),
    index("idx_pos_customers_store").on(t.storeId),
    index("idx_pos_customers_phone").on(t.storeId, t.phoneKey),
    index("idx_pos_customers_blink_user").on(t.blinkUserId),
  ]
);

export const posPayments = pgTable(
  "pos_payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => posCustomers.id, { onDelete: "cascade" }),
    amount: money("amount").notNull(),
    paymentDate: ts("payment_date").notNull().defaultNow(),
    notes: text("notes"),
    staffId: staffRef(),
    actorUserId: actorRef(),
    // payment = money received; write_off forgives debt (never counted as takings).
    kind: posPaymentKind("kind").notNull().default("payment"),
    voidedAt: ts("voided_at"),
    voidReason: text("void_reason"),
    voidedByStaffId: staffRef("voided_by_staff_id"),
    voidedByUserId: actorRef("voided_by_user_id"),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_payments_store").on(t.storeId),
    index("idx_pos_payments_customer").on(t.customerId),
    index("idx_pos_payments_store_date").on(t.storeId, t.paymentDate.desc()),
    index("idx_pos_payments_staff").on(t.staffId),
  ]
);

// ─── Sales ──────────────────────────────────────────────────────────
export const posSales = pgTable(
  "pos_sales",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    staffId: staffRef(),
    actorUserId: actorRef(),
    // Short id on the receipt, unique per store (DB default: 8 hex chars, upper-case).
    receiptNo: text("receipt_no").notNull(),
    customerId: uuid("customer_id").references(() => posCustomers.id, { onDelete: "set null" }),
    totalAmount: money("total_amount").notNull(),
    discount: money("discount").notNull().default(0),
    paymentType: posPaymentType("payment_type").notNull(),
    saleDate: ts("sale_date").notNull().defaultNow(),
    amountPaid: money("amount_paid").notNull(),
    dueDate: ts("due_date"),
    // Cancel / refund (20261130150000_pos_sale_cancel.sql): the sale is kept but excluded from every figure.
    cancelledAt: ts("cancelled_at"),
    cancelledByStaffId: staffRef("cancelled_by_staff_id"),
    cancelledByName: text("cancelled_by_name"),
    cancelReason: text("cancel_reason"),
    cancelNote: text("cancel_note"),
    refundCash: money("refund_cash"),
    refundCredit: money("refund_credit"),
    // Partial returns (20261213130000): money given back by pos_return_sale_items (net sale = total - discount - returned_amount).
    returnedAmount: money("returned_amount").notNull().default(0),
    // Offline (20261207120000): recorded by pos_complete_sale_offline from a till's queue.
    deviceId: uuid("device_id").references((): AnyPgColumn => posDevices.id, { onDelete: "set null" }),
    soldOffline: boolean("sold_offline").notNull().default(false),
    syncedAt: ts("synced_at"),
    // Review flags of an offline sale (20261207120100): returned again when a push is repeated. null = online sale.
    syncFlags: jsonb("sync_flags"),
    ...timestamps,
  },
  (t) => [
    unique("pos_sales_store_receipt_key").on(t.storeId, t.receiptNo),
    index("idx_pos_sales_store").on(t.storeId),
    index("idx_pos_sales_store_date").on(t.storeId, t.saleDate.desc()),
    index("idx_pos_sales_customer").on(t.customerId),
    index("idx_pos_sales_staff").on(t.staffId),
    index("idx_pos_sales_store_date_active").on(t.storeId, t.saleDate.desc()).where(sql`cancelled_at IS NULL`),
  ]
);

export const posSaleItems = pgTable(
  "pos_sale_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    saleId: uuid("sale_id")
      .notNull()
      .references(() => posSales.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => storeProducts.id, { onDelete: "set null" }),
    // Pack lines (20261129130000_pos_sale_packs.sql): product_id is null; pack_items
    // snapshots ONE pack's contents [{product_id, name, quantity, free_qty, unit_cost}].
    packId: uuid("pack_id").references(() => storePacks.id, { onDelete: "set null" }),
    packItems: jsonb("pack_items"),
    productTitle: text("product_title").notNull(),
    quantity: qty("quantity").notNull(),
    price: money("price").notNull(),
    discount: money("discount").notNull().default(0),
    // Cost at sale time, for profit reports.
    unitCost: money("unit_cost"),
    // Inventory A (20261205170000): units sold without a batch / from a batch with no buy price.
    uncostedQty: qty("uncosted_qty").notNull().default(0),
    unknownCostQty: qty("unknown_cost_qty").notNull().default(0),
    // Partial returns (20261213130000): quantity already given back.
    returnedQuantity: qty("returned_quantity").notNull().default(0),
    costKnown: boolean("cost_known").generatedAlwaysAs(sql`uncosted_qty = 0 AND unknown_cost_qty = 0`),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_sale_items_store").on(t.storeId),
    index("idx_pos_sale_items_sale").on(t.saleId),
    index("idx_pos_sale_items_product").on(t.productId),
    index("idx_pos_sale_items_pack").on(t.packId),
  ]
);

// ─── Partial returns (20261213130000_pos_sale_returns.sql) ──────────
// Written only by pos_return_sale_items (SQL) — never from TS. `lines`: [{ sale_item_id, product_id, title, quantity, unit_price, amount }].
export const posSaleReturns = pgTable(
  "pos_sale_returns",
  {
    id: uuid("id").primaryKey(), // generated by the till (idempotency key)
    storeId: storeId(),
    saleId: uuid("sale_id")
      .notNull()
      .references(() => posSales.id, { onDelete: "cascade" }),
    deviceId: uuid("device_id").references((): AnyPgColumn => posDevices.id, { onDelete: "set null" }),
    staffId: staffRef(),
    staffName: text("staff_name"),
    reason: text("reason").notNull(), // customer_return | wrong_items | damaged | other
    note: text("note"),
    restock: boolean("restock").notNull().default(true),
    lines: jsonb("lines").notNull(),
    amount: money("amount").notNull(),
    refundCash: money("refund_cash").notNull().default(0),
    refundCredit: money("refund_credit").notNull().default(0),
    balanceAfter: money("balance_after"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("idx_pos_sale_returns_sale").on(t.saleId, t.createdAt),
    index("idx_pos_sale_returns_store").on(t.storeId, t.createdAt.desc()),
  ]
);

// ─── Legal sales invoices (20261217120000_pos_invoices.sql) ─────────
// One invoice per sale (unique sale_id), unique number per store. `customer`: { name, address, phone, nif, nis, rc, ai };
// `totals`: { ht, vat, vat_rate, ttc }. Written by the invoice.create / invoice.update sync operations.
export const posInvoices = pgTable(
  "pos_invoices",
  {
    id: uuid("id").primaryKey(), // generated by the till (idempotency key)
    storeId: storeId(),
    saleId: uuid("sale_id")
      .notNull()
      .references(() => posSales.id, { onDelete: "cascade" }),
    number: text("number").notNull(),
    issuedAt: ts("issued_at").notNull(),
    customerId: uuid("customer_id").references(() => posCustomers.id, { onDelete: "set null" }),
    customer: jsonb("customer").notNull(),
    paymentMode: text("payment_mode").notNull(), // cash | card | credit | cheque | transfer
    stamp: money("stamp").notNull().default(0),
    totals: jsonb("totals").notNull(),
    note: text("note"),
    createdByStaff: staffRef("created_by_staff"),
    createdByName: text("created_by_name"),
    ...timestamps,
  },
  (t) => [
    unique("pos_invoices_sale_key").on(t.saleId),
    unique("pos_invoices_number_key").on(t.storeId, t.number),
    index("idx_pos_invoices_store_updated").on(t.storeId, t.updatedAt),
    index("idx_pos_invoices_store_issued").on(t.storeId, t.issuedAt.desc()),
  ]
);

// ─── Stock batches & movements (20261205170000_pos_inventory_batches.sql) ───
// Written only by the trigger pos_stock_track / SQL functions — never from TS.
export const posStockBatches = pgTable(
  "pos_stock_batches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    productId: uuid("product_id")
      .notNull()
      .references(() => storeProducts.id, { onDelete: "cascade" }),
    receivedQty: qty("received_qty").notNull(),
    remainingQty: qty("remaining_qty").notNull(),
    coveredQty: qty("covered_qty").notNull().default(0),
    unitCost: money("unit_cost"),
    expiryDate: date("expiry_date", { mode: "string" }),
    source: text("source").notNull(),
    sourceId: uuid("source_id"),
    supplierId: uuid("supplier_id").references(() => posSuppliers.id, { onDelete: "set null" }),
    receivedAt: ts("received_at").notNull().defaultNow(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("idx_pos_stock_batches_store_expiry").on(t.storeId, t.expiryDate),
    index("idx_pos_stock_batches_source").on(t.source, t.sourceId),
  ]
);

export const posStockMovements = pgTable(
  "pos_stock_movements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    productId: uuid("product_id").references(() => storeProducts.id, { onDelete: "set null" }),
    productTitle: text("product_title"),
    qtyChange: qty("qty_change").notNull(),
    qtyBefore: qty("qty_before").notNull(),
    qtyAfter: qty("qty_after").notNull(),
    reason: text("reason").notNull(),
    subReason: text("sub_reason"),
    refType: text("ref_type"),
    refId: uuid("ref_id"),
    batches: jsonb("batches").notNull().default(sql`'[]'::jsonb`),
    uncostedQty: qty("uncosted_qty").notNull().default(0),
    uncostedOpen: qty("uncosted_open").notNull().default(0),
    coveredCost: numeric("covered_cost", { precision: 14, scale: 2 }).$type<number>().notNull().default(0),
    unknownCostQty: qty("unknown_cost_qty").notNull().default(0),
    costTotal: numeric("cost_total", { precision: 14, scale: 2 }).$type<number>().notNull().default(0),
    reversedAt: ts("reversed_at"),
    note: text("note"),
    staffId: staffRef(),
    actorUserId: actorRef(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("idx_pos_stock_movements_product").on(t.productId, t.createdAt),
    index("idx_pos_stock_movements_store").on(t.storeId, t.createdAt),
    index("idx_pos_stock_movements_ref").on(t.refType, t.refId),
  ]
);

// ─── Suppliers ──────────────────────────────────────────────────────
export const posSuppliers = pgTable(
  "pos_suppliers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    name: text("name").notNull(),
    contactName: text("contact_name"),
    email: text("email"),
    phone: text("phone").notNull(),
    address: text("address"),
    taxId: text("tax_id"),
    // What the shop owes the supplier — SQL functions only.
    balance: money("balance").notNull().default(0),
    category: text("category"),
    paymentTerms: text("payment_terms"),
    deliverySchedule: text("delivery_schedule"),
    communicationChannel: text("communication_channel"),
    status: posSupplierStatus("status").notNull().default("active"),
    logoUrl: text("logo_url"),
    contractStartDate: ts("contract_start_date"),
    contractEndDate: ts("contract_end_date"),
    monthlySupplyQuota: money("monthly_supply_quota"),
    qualityRating: integer("quality_rating"),
    notes: text("notes"),
    ...timestamps,
  },
  (t) => [index("idx_pos_suppliers_store").on(t.storeId)]
);

export const posSupplierPayments = pgTable(
  "pos_supplier_payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    supplierId: uuid("supplier_id")
      .notNull()
      .references(() => posSuppliers.id, { onDelete: "cascade" }),
    amount: money("amount").notNull(),
    paymentDate: ts("payment_date").notNull().defaultNow(),
    notes: text("notes"),
    staffId: staffRef(),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_supplier_payments_store").on(t.storeId),
    index("idx_pos_supplier_payments_supplier").on(t.supplierId),
    index("idx_pos_supplier_payments_date").on(t.storeId, t.paymentDate.desc()),
  ]
);

export const posSupplierCredits = pgTable(
  "pos_supplier_credits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    supplierId: uuid("supplier_id")
      .notNull()
      .references(() => posSuppliers.id, { onDelete: "cascade" }),
    amount: money("amount").notNull(),
    reason: text("reason").notNull(),
    adjustmentDate: ts("adjustment_date").notNull().defaultNow(),
    staffId: staffRef(),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_supplier_credits_store").on(t.storeId),
    index("idx_pos_supplier_credits_supplier").on(t.supplierId),
  ]
);

// ─── Purchases ──────────────────────────────────────────────────────
export const posPurchaseOrders = pgTable(
  "pos_purchase_orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    supplierId: uuid("supplier_id")
      .notNull()
      .references(() => posSuppliers.id),
    orderDate: ts("order_date").notNull().defaultNow(),
    expectedDeliveryDate: ts("expected_delivery_date"),
    status: posPurchaseOrderStatus("status").notNull().default("pending"),
    totalCost: money("total_cost").notNull(),
    notes: text("notes"),
    // Printed on the supplier's invoice (set by a scanned invoice, 20261205140000).
    invoiceNumber: text("invoice_number"),
    invoiceDate: date("invoice_date", { mode: "string" }),
    scanId: uuid("scan_id").references((): AnyPgColumn => posInvoiceScans.id, { onDelete: "set null" }),
    staffId: staffRef(),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_purchase_orders_invoice").on(t.storeId, t.invoiceNumber),
    index("idx_pos_purchase_orders_store").on(t.storeId),
    index("idx_pos_purchase_orders_supplier").on(t.supplierId),
    index("idx_pos_purchase_orders_date").on(t.storeId, t.orderDate.desc()),
  ]
);

export const posPurchaseOrderItems = pgTable(
  "pos_purchase_order_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    purchaseOrderId: uuid("purchase_order_id")
      .notNull()
      .references(() => posPurchaseOrders.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => storeProducts.id, { onDelete: "set null" }),
    productTitle: text("product_title").notNull(),
    quantity: qty("quantity").notNull(),
    receivedQuantity: qty("received_quantity").notNull().default(0),
    costPrice: money("cost_price").notNull(),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_po_items_store").on(t.storeId),
    index("idx_pos_po_items_order").on(t.purchaseOrderId),
    index("idx_pos_po_items_product").on(t.productId),
  ]
);

export const posDirectPurchases = pgTable(
  "pos_direct_purchases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    // Prisma DirectPurchase.storeName: the shop the goods were bought from.
    vendorName: text("vendor_name"),
    notes: text("notes"),
    totalCost: money("total_cost").notNull(),
    purchaseDate: ts("purchase_date").notNull().defaultNow(),
    invoiceNumber: text("invoice_number"),
    invoiceDate: date("invoice_date", { mode: "string" }),
    scanId: uuid("scan_id").references((): AnyPgColumn => posInvoiceScans.id, { onDelete: "set null" }),
    staffId: staffRef(),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_direct_purchases_invoice").on(t.storeId, t.invoiceNumber),
    index("idx_pos_direct_purchases_store").on(t.storeId),
    index("idx_pos_direct_purchases_date").on(t.storeId, t.purchaseDate.desc()),
  ]
);

export const posDirectPurchaseItems = pgTable(
  "pos_direct_purchase_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    directPurchaseId: uuid("direct_purchase_id")
      .notNull()
      .references(() => posDirectPurchases.id, { onDelete: "cascade" }),
    productId: uuid("product_id").references(() => storeProducts.id, { onDelete: "set null" }),
    productTitle: text("product_title").notNull(),
    quantity: qty("quantity").notNull(),
    costPrice: money("cost_price").notNull(),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_dp_items_store").on(t.storeId),
    index("idx_pos_dp_items_purchase").on(t.directPurchaseId),
    index("idx_pos_dp_items_product").on(t.productId),
  ]
);

export const posPurchasePriceHistory = pgTable(
  "pos_purchase_price_history",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    productId: uuid("product_id").references(() => storeProducts.id, { onDelete: "set null" }),
    productTitle: text("product_title").notNull(),
    price: money("price").notNull(),
    purchaseDate: ts("purchase_date").notNull().defaultNow(),
    purchaseOrderItemId: uuid("purchase_order_item_id")
      .unique()
      .references(() => posPurchaseOrderItems.id, { onDelete: "set null" }),
    directPurchaseItemId: uuid("direct_purchase_item_id")
      .unique()
      .references(() => posDirectPurchaseItems.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_pph_store").on(t.storeId),
    index("idx_pos_pph_product").on(t.productId, t.purchaseDate.desc()),
  ]
);

// ─── Repairs ────────────────────────────────────────────────────────
export const posRepairJobs = pgTable(
  "pos_repair_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    // Per-shop ticket number, never reused.
    ticketNumber: integer("ticket_number").notNull(),
    customerName: text("customer_name").notNull(),
    customerPhone: text("customer_phone").notNull(),
    customerId: uuid("customer_id").references(() => posCustomers.id, { onDelete: "set null" }),
    deviceModel: text("device_model").notNull(),
    imei: text("imei"),
    reportedProblem: text("reported_problem").notNull(),
    notes: text("notes"),
    // One of REPAIR_STATUSES (domain code, src/lib/pos-repairs.ts).
    status: text("status").notNull(),
    estimatedCost: money("estimated_cost"),
    finalCost: money("final_cost"),
    boxNumber: integer("box_number"),
    deviceCondition: text("device_condition"),
    accessories: text("accessories"),
    passcode: text("passcode"),
    laborCost: money("labor_cost").notNull().default(0),
    discount: money("discount").notNull().default(0),
    readyAt: ts("ready_at"),
    notifiedAt: ts("notified_at"),
    collectedAt: ts("collected_at"),
    creditAmount: money("credit_amount").notNull().default(0),
    dueDate: ts("due_date"),
    warrantyDays: integer("warranty_days").notNull().default(0),
    warrantyOfId: uuid("warranty_of_id").references((): any => posRepairJobs.id, { onDelete: "set null" }),
    // Net money taken (deposits + payments - refunds) — SQL functions only.
    paidAmount: money("paid_amount").notNull().default(0),
    staffId: staffRef(),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [
    unique("pos_repair_jobs_store_ticket_key").on(t.storeId, t.ticketNumber),
    index("idx_pos_repair_jobs_store").on(t.storeId),
    index("idx_pos_repair_jobs_status").on(t.storeId, t.status),
    index("idx_pos_repair_jobs_customer").on(t.customerId),
    index("idx_pos_repair_jobs_warranty").on(t.warrantyOfId),
  ]
);

export const posRepairStatusEvents = pgTable(
  "pos_repair_status_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => posRepairJobs.id, { onDelete: "cascade" }),
    status: text("status").notNull(),
    note: text("note"),
    byStaffId: staffRef("by_staff_id"),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [index("idx_pos_repair_events_store").on(t.storeId), index("idx_pos_repair_events_job").on(t.jobId)]
);

export const posPartPurchases = pgTable(
  "pos_part_purchases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    supplierId: uuid("supplier_id")
      .notNull()
      .references(() => posSuppliers.id),
    receiptNumber: text("receipt_number"),
    purchaseDate: ts("purchase_date").notNull().defaultNow(),
    totalAmount: money("total_amount").notNull(),
    amountPaid: money("amount_paid").notNull(),
    notes: text("notes"),
    scanData: jsonb("scan_data"),
    // Prisma createdById.
    staffId: staffRef(),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_part_purchases_store").on(t.storeId),
    index("idx_pos_part_purchases_supplier").on(t.supplierId),
    index("idx_pos_part_purchases_date").on(t.storeId, t.purchaseDate.desc()),
  ]
);

export const posPartPurchaseItems = pgTable(
  "pos_part_purchase_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    purchaseId: uuid("purchase_id")
      .notNull()
      .references(() => posPartPurchases.id, { onDelete: "cascade" }),
    description: text("description").notNull(),
    quantity: qty("quantity").notNull(),
    unitCost: money("unit_cost").notNull(),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_part_purchase_items_store").on(t.storeId),
    index("idx_pos_part_purchase_items_purchase").on(t.purchaseId),
  ]
);

export const posReceiptImages = pgTable(
  "pos_receipt_images",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    purchaseId: uuid("purchase_id")
      .notNull()
      .unique()
      .references(() => posPartPurchases.id, { onDelete: "cascade" }),
    mimeType: text("mime_type").notNull(),
    // Base64, without the `data:` prefix.
    data: text("data").notNull(),
    ...timestamps,
  },
  (t) => [index("idx_pos_receipt_images_store").on(t.storeId)]
);

export const posRepairParts = pgTable(
  "pos_repair_parts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => posRepairJobs.id, { onDelete: "cascade" }),
    description: text("description").notNull(),
    quantity: qty("quantity").notNull(),
    unitCost: money("unit_cost").notNull(),
    unitPrice: money("unit_price").notNull(),
    productId: uuid("product_id").references(() => storeProducts.id, { onDelete: "set null" }),
    purchaseItemId: uuid("purchase_item_id")
      .unique()
      .references(() => posPartPurchaseItems.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_repair_parts_store").on(t.storeId),
    index("idx_pos_repair_parts_job").on(t.jobId),
    index("idx_pos_repair_parts_product").on(t.productId),
  ]
);

export const posRepairPayments = pgTable(
  "pos_repair_payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => posRepairJobs.id),
    kind: posRepairPaymentKind("kind").notNull(),
    amount: money("amount").notNull(),
    method: posPaymentType("method").notNull(),
    staffId: staffRef(),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_repair_payments_store").on(t.storeId),
    index("idx_pos_repair_payments_job").on(t.jobId),
    index("idx_pos_repair_payments_date").on(t.storeId, t.createdAt.desc()),
  ]
);

// ─── Finance ────────────────────────────────────────────────────────
export const posExpenseCategories = pgTable(
  "pos_expense_categories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    name: text("name").notNull(),
    ...timestamps,
  },
  (t) => [
    unique("pos_expense_categories_store_name_key").on(t.storeId, t.name),
    index("idx_pos_expense_categories_store").on(t.storeId),
  ]
);

export const posExpenses = pgTable(
  "pos_expenses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    categoryId: uuid("category_id")
      .notNull()
      .references(() => posExpenseCategories.id),
    description: text("description").notNull(),
    amount: money("amount").notNull(),
    expenseDate: ts("expense_date").notNull(),
    personName: text("person_name"),
    staffId: staffRef(),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_expenses_store").on(t.storeId),
    index("idx_pos_expenses_category").on(t.categoryId),
    index("idx_pos_expenses_date").on(t.storeId, t.expenseDate.desc()),
  ]
);

export const posIncomeCategories = pgTable(
  "pos_income_categories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    name: text("name").notNull(),
    ...timestamps,
  },
  (t) => [
    unique("pos_income_categories_store_name_key").on(t.storeId, t.name),
    index("idx_pos_income_categories_store").on(t.storeId),
  ]
);

export const posCapitalEntries = pgTable(
  "pos_capital_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    incomeCategoryId: uuid("income_category_id")
      .notNull()
      .references(() => posIncomeCategories.id),
    details: text("details").notNull(),
    amount: money("amount").notNull(),
    entryDate: ts("entry_date").notNull(),
    personName: text("person_name"),
    staffId: staffRef(),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_capital_entries_store").on(t.storeId),
    index("idx_pos_capital_entries_category").on(t.incomeCategoryId),
    index("idx_pos_capital_entries_date").on(t.storeId, t.entryDate.desc()),
  ]
);

export const posReports = pgTable(
  "pos_reports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    title: text("title").notNull(),
    content: text("content").notNull(),
    staffId: staffRef(),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [index("idx_pos_reports_store").on(t.storeId, t.createdAt.desc())]
);

// ─── Zakat (20261205120000_pos_zakat.sql, rules in src/lib/pos-zakat.ts) ─
const bigMoney = (name: string) => numeric(name, { precision: 14, scale: 2 }).$type<number>();
const day = (name: string) => date(name, { mode: "string" }); // YYYY-MM-DD

export const posZakatSettings = pgTable("pos_zakat_settings", {
  storeId: uuid("store_id")
    .primaryKey()
    .references(() => stores.id, { onDelete: "cascade" }),
  hawlDate: day("hawl_date"),
  calendar: text("calendar").$type<"hijri" | "gregorian">().notNull().default("hijri"),
  valuation: text("valuation").$type<"cost" | "retail">().notNull().default("cost"),
  goldPrice: money("gold_price"),
  includeReceivables: boolean("include_receivables").notNull().default(true),
  deductSupplierDebts: boolean("deduct_supplier_debts").notNull().default(true),
  ...timestamps,
});

export const posZakatAssessments = pgTable(
  "pos_zakat_assessments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    hawlDate: day("hawl_date").notNull(),
    calendar: text("calendar").$type<"hijri" | "gregorian">().notNull(),
    valuation: text("valuation").$type<"cost" | "retail">().notNull(),
    inventoryValue: bigMoney("inventory_value").notNull().default(0),
    cash: bigMoney("cash").notNull().default(0),
    wallet: bigMoney("wallet").notNull().default(0),
    receivables: bigMoney("receivables").notNull().default(0),
    otherAssets: bigMoney("other_assets").notNull().default(0),
    debts: bigMoney("debts").notNull().default(0),
    goldPrice: money("gold_price").notNull(),
    nisab: bigMoney("nisab").notNull(),
    zakatableAssets: bigMoney("zakatable_assets").notNull(),
    netWealth: bigMoney("net_wealth").notNull(),
    rate: numeric("rate", { precision: 7, scale: 5 }).$type<number>().notNull(),
    zakatDue: bigMoney("zakat_due").notNull(),
    note: text("note"),
    staffId: staffRef(),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [
    unique("pos_zakat_assessments_store_hawl_key").on(t.storeId, t.hawlDate),
    index("idx_pos_zakat_assessments_store").on(t.storeId, t.hawlDate.desc()),
  ]
);

export const posZakatPayments = pgTable(
  "pos_zakat_payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    assessmentId: uuid("assessment_id").references(() => posZakatAssessments.id, { onDelete: "set null" }),
    amount: bigMoney("amount").notNull(),
    paidAt: ts("paid_at").notNull(),
    channel: text("channel").$type<"zakat_fund" | "mosque" | "direct" | "charity" | "other">().notNull(),
    recipient: text("recipient"),
    note: text("note"),
    staffId: staffRef(),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_zakat_payments_store").on(t.storeId, t.paidAt.desc()),
    index("idx_pos_zakat_payments_assessment").on(t.assessmentId),
  ]
);

export type PosStaffRow = typeof posStaff.$inferSelect;
export type PosStaffRoleValue = (typeof posStaffRole.enumValues)[number];

// ─── Scanned supplier invoices (20261205140000_pos_invoice_scans.sql) ───
export const posInvoiceScans = pgTable(
  "pos_invoice_scans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    // ready = read and waiting for review; saved = booked as a purchase.
    status: text("status").$type<"ready" | "failed" | "saved" | "discarded">().notNull().default("ready"),
    source: text("source").$type<"upload" | "camera" | "phone">().notNull().default("upload"),
    // `<store_id>/<scan_id>/<n>.jpg` in the private `pos-invoices` bucket.
    pagePaths: text("page_paths").array().notNull().default(sql`'{}'`),
    pageSizes: jsonb("page_sizes").notNull().default(sql`'[]'::jsonb`),
    ocr: jsonb("ocr"),
    result: jsonb("result"),
    error: text("error"),
    model: text("model"),
    savedKind: text("saved_kind").$type<"supplier" | "direct">(),
    purchaseOrderId: uuid("purchase_order_id").references((): AnyPgColumn => posPurchaseOrders.id, { onDelete: "set null" }),
    directPurchaseId: uuid("direct_purchase_id").references((): AnyPgColumn => posDirectPurchases.id, { onDelete: "set null" }),
    staffId: staffRef(),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [index("idx_pos_invoice_scans_store").on(t.storeId, t.createdAt.desc())]
);

// "Send from phone": a 10-minute single-use QR link; only the sha256 of the token is stored.
export const posScanLinks = pgTable(
  "pos_scan_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: ts("expires_at").notNull(),
    scanId: uuid("scan_id").references(() => posInvoiceScans.id, { onDelete: "set null" }),
    usedAt: ts("used_at"),
    staffId: staffRef(),
    actorUserId: actorRef(),
    ...timestamps,
  },
  (t) => [index("idx_pos_scan_links_store").on(t.storeId, t.createdAt.desc())]
);

// What a supplier's (or, for direct purchases, a vendor's) line wording means in this store.
export const posSupplierAliases = pgTable(
  "pos_supplier_aliases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    supplierId: uuid("supplier_id").references(() => posSuppliers.id, { onDelete: "cascade" }),
    vendorKey: text("vendor_key").notNull().default(""),
    rawKey: text("raw_key").notNull(),
    productId: uuid("product_id")
      .notNull()
      .references(() => storeProducts.id, { onDelete: "cascade" }),
    packSize: qty("pack_size").notNull().default(1),
    hits: integer("hits").notNull().default(1),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("uq_pos_supplier_aliases_key").on(t.storeId, sql`(coalesce(${t.supplierId}::text, ''))`, t.vendorKey, t.rawKey),
    index("idx_pos_supplier_aliases_product").on(t.productId),
  ]
);

// ─── Offline sync (20261206120000_pos_offline_sync.sql) ─────────────
export const posDevices = pgTable(
  "pos_devices",
  {
    id: uuid("id").primaryKey(),
    storeId: storeId(),
    code: integer("code").notNull(),
    name: text("name").notNull(),
    userAgent: text("user_agent"),
    appVersion: text("app_version"),
    lastSeenAt: ts("last_seen_at"),
    lastSyncAt: ts("last_sync_at"),
    pendingCount: integer("pending_count").notNull().default(0),
    oldestPendingAt: ts("oldest_pending_at"),
    closedCleanly: boolean("closed_cleanly").notNull().default(false),
    alertState: text("alert_state").notNull().default("none"),
    lang: text("lang").notNull().default("fr"),
    outageStartedAt: ts("outage_started_at"),
    quietOpenMin: integer("quiet_open_min").notNull().default(0),
    lastCheckAt: ts("last_check_at"),
    smsSent: integer("sms_sent").notNull().default(0),
    backlogOps: integer("backlog_ops").notNull().default(0),
    reviewNotifiedAt: ts("review_notified_at"),
    retiredAt: ts("retired_at"),
    ...timestamps,
  },
  (t) => [index("idx_pos_devices_store").on(t.storeId), unique("pos_devices_store_code_key").on(t.storeId, t.code)]
);

export const posSyncOps = pgTable(
  "pos_sync_ops",
  {
    opId: uuid("op_id").primaryKey(),
    storeId: storeId(),
    deviceId: uuid("device_id")
      .notNull()
      .references(() => posDevices.id, { onDelete: "cascade" }),
    seq: bigint("seq", { mode: "number" }).notNull(),
    kind: text("kind").notNull(),
    occurredAt: ts("occurred_at").notNull(),
    receivedAt: ts("received_at").notNull().defaultNow(),
    status: text("status").notNull(),
    result: jsonb("result"),
    staffId: staffRef(),
    actorUserId: actorRef(),
    rescuedByDeviceId: uuid("rescued_by_device_id").references((): AnyPgColumn => posDevices.id, { onDelete: "set null" }),
  },
  (t) => [index("idx_pos_sync_ops_device").on(t.storeId, t.deviceId, t.seq)]
);

export const posSyncIssues = pgTable("pos_sync_issues", {
  id: uuid("id").primaryKey().defaultRandom(),
  storeId: storeId(),
  deviceId: uuid("device_id").references(() => posDevices.id, { onDelete: "set null" }),
  opId: uuid("op_id").references(() => posSyncOps.opId, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  severity: text("severity").notNull(),
  details: jsonb("details").notNull().default(sql`'{}'::jsonb`),
  resolvedAt: ts("resolved_at"),
  resolvedByStaffId: staffRef("resolved_by_staff_id"),
  resolvedByUserId: actorRef("resolved_by_user_id"),
  ...timestamps,
}, (t) => [uniqueIndex("uq_pos_sync_issues_op_kind").on(t.opId, t.kind)]);

export const posTombstones = pgTable(
  "pos_tombstones",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    storeId: uuid("store_id").notNull(),
    tableName: text("table_name").notNull(),
    rowId: uuid("row_id").notNull(),
    deletedAt: ts("deleted_at").notNull().defaultNow(),
  },
  (t) => [index("idx_pos_tombstones_store").on(t.storeId, t.deletedAt)]
);

// Offline stock (20261209120000). pos_sync_aliases is shared with stage 2 (same table, same migration text):
// ids a till invented that were merged into an existing row. pos_op_done: the once-marks of the SQL wrappers.
export const posSyncAliases = pgTable(
  "pos_sync_aliases",
  {
    storeId: storeId(),
    entity: text("entity").notNull(),
    clientId: uuid("client_id").notNull(),
    serverId: uuid("server_id").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.storeId, t.entity, t.clientId] }), index("idx_pos_sync_aliases_since").on(t.storeId, t.createdAt)]
);

export const posOpDone = pgTable("pos_op_done", {
  opId: uuid("op_id").primaryKey(),
  storeId: storeId(),
  createdAt: ts("created_at").notNull().defaultNow(),
});


// ─── Offline alerts (20261211120000_pos_offline_alerts.sql) ─────────
export const posRescueUploads = pgTable(
  "pos_rescue_uploads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: storeId(),
    fileId: uuid("file_id").notNull(),
    sourceDeviceId: uuid("source_device_id")
      .notNull()
      .references(() => posDevices.id, { onDelete: "cascade" }),
    uploadedByDeviceId: uuid("uploaded_by_device_id").references(() => posDevices.id, { onDelete: "set null" }),
    uploadedByUserId: actorRef("uploaded_by_user_id"),
    uploadedByStaffId: staffRef("uploaded_by_staff_id"),
    ops: integer("ops").notNull(),
    applied: integer("applied").notNull().default(0),
    duplicates: integer("duplicates").notNull().default(0),
    review: integer("review").notNull().default(0),
    rejected: integer("rejected").notNull().default(0),
    retry: integer("retry").notNull().default(0),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("idx_pos_rescue_uploads_store").on(t.storeId, t.createdAt)]
);

// ─── Cash drawer sessions (20261213120000_pos_cash_sessions.sql, rules in src/lib/pos-cash.ts) ───
export const posCashSessions = pgTable(
  "pos_cash_sessions",
  {
    id: uuid("id").primaryKey(), // generated by the till
    storeId: storeId(),
    deviceId: uuid("device_id").references(() => posDevices.id, { onDelete: "set null" }),
    openedAt: ts("opened_at").notNull(),
    openedByStaffId: staffRef("opened_by_staff_id"),
    openedByName: text("opened_by_name"),
    openingFloat: money("opening_float").notNull().default(0),
    openNote: text("open_note"),
    closedAt: ts("closed_at"),
    closedByStaffId: staffRef("closed_by_staff_id"),
    closedByName: text("closed_by_name"),
    countedCash: money("counted_cash"),
    expectedCash: money("expected_cash"),
    difference: money("difference"),
    summary: jsonb("summary").$type<Record<string, number>>(),
    closeNote: text("close_note"),
    ...timestamps,
  },
  (t) => [
    index("idx_pos_cash_sessions_store").on(t.storeId, t.openedAt.desc()),
    // At most one open session per till (no device id = one till of the store).
    uniqueIndex("uq_pos_cash_sessions_one_open")
      .on(t.storeId, sql`(coalesce(${t.deviceId}, '00000000-0000-0000-0000-000000000000'::uuid))`)
      .where(sql`${t.closedAt} is null`),
  ]
);

export const posCashMovements = pgTable(
  "pos_cash_movements",
  {
    id: uuid("id").primaryKey(), // generated by the till
    storeId: storeId(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => posCashSessions.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"in" | "out">().notNull(),
    amount: money("amount").notNull(),
    reason: text("reason").$type<"change" | "supplier" | "expense" | "bank" | "owner" | "other">().notNull(),
    note: text("note"),
    staffId: staffRef(),
    staffName: text("staff_name"),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [index("idx_pos_cash_movements_session").on(t.sessionId, t.createdAt), index("idx_pos_cash_movements_store").on(t.storeId)]
);

// 20261218120000_pos_usage_stats.sql: per-store daily counters of which pages / features the till uses (counts only, no personal data). Service role only.
export const posUsageDaily = pgTable(
  "pos_usage_daily",
  {
    storeId: storeId(),
    day: date("day", { mode: "string" }).notNull(),
    kind: text("kind").$type<"page" | "feature">().notNull(),
    key: text("key").notNull(),
    count: integer("count").notNull().default(0),
    updatedAt: ts("updated_at").notNull().default(sql`now()`),
  },
  (t) => [primaryKey({ columns: [t.storeId, t.day, t.kind, t.key] }), index("idx_pos_usage_daily_day_kind").on(t.day, t.kind)]
);
