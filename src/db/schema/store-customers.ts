import { sql } from "drizzle-orm";
import { index, pgPolicy, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { timestamps } from "./_shared";
import { storeCustomerSource, storeCustomerStatus, stores } from "./marketplace";
import { users } from "./users";

// Who may see a private store's catalog (stores.visibility = 'private').
// Rows are written by blink-server (service role); a customer reads their own
// rows and the store owner reads the store's. 20261128120000_private_stores.sql
export const storeCustomers = pgTable(
  "store_customers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    // Null while the merchant added a phone that has no Blink account yet.
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    phoneKey: text("phone_key"),
    status: storeCustomerStatus("status").notNull(),
    source: storeCustomerSource("source").notNull(),
    addedBy: uuid("added_by").references(() => users.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true, mode: "string" }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("uq_store_customers_user").on(t.storeId, t.userId),
    uniqueIndex("uq_store_customers_phone").on(t.storeId, t.phoneKey).where(sql`user_id IS NULL`),
    index("idx_store_customers_user").on(t.userId),
    index("idx_store_customers_store_status").on(t.storeId, t.status),
    pgPolicy("store_customers_select_own", {
      for: "select",
      using: sql`auth.uid() = user_id OR EXISTS (SELECT 1 FROM stores s WHERE s.id = store_id AND s.owner_id = auth.uid())`,
    }),
  ]
);
export type StoreCustomerRow = typeof storeCustomers.$inferSelect;
