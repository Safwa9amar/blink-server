import { sql } from "drizzle-orm";
import { check, pgPolicy, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { userRole } from "./enums";
import { timestamps } from "./_shared";
import { users } from "./users";

// A partner's BUSINESS number: a second number, never the account's own
// (`users.phone_number`), proved by SMS code when the role is added from
// Become a Partner (POST /auth/partner-roles). One per account and role:
// merchant always has one, agent only on an account that is also a merchant.
// `phone_number` is E.164 and unique across every account and role.
// 20261221120000_business_phones.sql.
export const businessPhones = pgTable(
  "business_phones",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: userRole("role").notNull(),
    phoneNumber: text("phone_number").notNull().unique("business_phones_phone_number_key"),
    verifiedAt: timestamp("verified_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [
    primaryKey({ name: "business_phones_pkey", columns: [t.userId, t.role] }),
    check("business_phones_role_check", sql`${t.role} in ('merchant', 'agent')`),
    pgPolicy("business_phones_select_own", { for: "select", using: sql`auth.uid() = user_id` }),
    // No client write policy or grant: written by blink-server (service role) only.
  ]
);
