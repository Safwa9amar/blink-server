// Blink POS Flexy / cards (20261130170000_flexy.sql is the truth; this is its Drizzle
// mirror). Service-role only: RLS on, no policies. Balances change ONLY in the SQL
// functions flexy_reserve / flexy_settle (through the merchant blink_wallets ledger).
import { index, integer, jsonb, numeric, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { stores } from "./marketplace";
import { posStaff } from "./pos";
import { users } from "./users";

const money = (name: string) => numeric(name, { precision: 12, scale: 2 }).$type<number>();
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

export const FLEXY_STATUSES = ["pending", "sent", "failed", "rejected", "expired", "unknown", "refunded"] as const;
export type FlexyStatus = (typeof FLEXY_STATUSES)[number];
export type FlexyKind = "topup" | "voucher";

/** Merchant commission (% off the face value) per kind; null = env FLEXY_MERCHANT_COMMISSION_PCT. */
export const flexySettings = pgTable("flexy_settings", {
  kind: text("kind").$type<FlexyKind>().primaryKey(),
  commissionPct: numeric("commission_pct", { precision: 5, scale: 2 }).$type<number>(),
  updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const flexyOrders = pgTable(
  "flexy_orders",
  {
    /** Also the Chargily `request_number`. */
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    merchantId: uuid("merchant_id").notNull().references(() => users.id),
    staffId: uuid("staff_id").references(() => posStaff.id, { onDelete: "set null" }),
    kind: text("kind").$type<FlexyKind>().notNull(),
    operator: text("operator"),
    mode: text("mode"),
    phone: text("phone"),
    voucherId: text("voucher_id"),
    voucherName: text("voucher_name"),
    voucherCategory: text("voucher_category"),
    quantity: integer("quantity").notNull().default(1),
    faceValue: money("face_value").notNull(),
    /** What the merchant pays (face value minus the Blink-set commission). */
    price: money("price").notNull(),
    commissionPct: numeric("commission_pct", { precision: 5, scale: 2 }).$type<number>().notNull().default(0),
    /** Chargily's cost, for reconciliation with Blink's Chargily balance. */
    providerAmount: money("provider_amount"),
    status: text("status").$type<FlexyStatus>().notNull().default("pending"),
    providerStatus: text("provider_status"),
    providerPayload: jsonb("provider_payload").$type<Record<string, unknown>>(),
    voucherSerial: text("voucher_serial"),
    /** Sensitive (it is money): masked in lists, revealed on demand + audited. Never logged. */
    voucherKey: text("voucher_key"),
    customerName: text("customer_name"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    settledAt: ts("settled_at"),
  },
  (t) => [
    unique("flexy_orders_store_id_idempotency_key_key").on(t.storeId, t.idempotencyKey),
    index("idx_flexy_orders_store_created").on(t.storeId, t.createdAt.desc()),
    index("idx_flexy_orders_open").on(t.status).where(sql`status in ('pending', 'unknown')`),
  ]
);
