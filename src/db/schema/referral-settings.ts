import { boolean, check, numeric, pgTable, timestamp, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./users";

const money = (name: string) => numeric(name, { precision: 10, scale: 2 }).$type<number>();

// Referral programme settings: a one-row table (`id` is always true), editable
// by commerce staff (20261202181000_growth_admin.sql). RLS on, no policies:
// only the server (service role) reads and writes it.
export const referralSettings = pgTable(
  "referral_settings",
  {
    id: boolean("id").primaryKey().default(true),
    rewardAmount: money("reward_amount").notNull().default(500),
    discountAmount: money("discount_amount").notNull().default(500),
    minOrder: money("min_order").notNull().default(1000),
    enabled: boolean("enabled").notNull().default(true),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (t) => [check("referral_settings_singleton", sql`${t.id}`)]
).enableRLS();

export type ReferralSettingsRow = typeof referralSettings.$inferSelect;
