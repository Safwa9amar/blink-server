import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgPolicy,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { timestamps } from "./_shared";
import { users } from "./users";

// Merchant perks (20261208110000_merchant_perks_tutorials.sql): partner benefits and order
// challenges shown under the merchant Profile → Benefits / Challenges. Same model as
// rider-perks.ts and the agent equivalents; content is staff-managed (/perks/admin/merchant/*)
// and read through blink-server (/merchant/benefits, /merchant/challenges).

export const merchantBenefits = pgTable(
  "merchant_benefits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    partnerName: text("partner_name").notNull(),
    offerText: text("offer_text").notNull(),
    offerTitle: text("offer_title"),
    subtext: text("subtext"),
    category: text("category").$type<"supplies" | "services" | "other">().notNull().default("other"),
    imageUrl: text("image_url"),
    aboutText: text("about_text"),
    redeemSteps: jsonb("redeem_steps").$type<string[]>().notNull().default([]),
    terms: jsonb("terms").$type<string[]>().notNull().default([]),
    phone: text("phone"),
    location: text("location"),
    validUntil: timestamp("valid_until", { withTimezone: true, mode: "string" }),
    isActive: boolean("is_active").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    ...timestamps,
  },
  () => [pgPolicy("merchant_benefits_select_active", { for: "select", using: sql`is_active` })]
);

export const merchantChallenges = pgTable(
  "merchant_challenges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: text("title").notNull(),
    imageUrl: text("image_url"),
    rules: text("rules").notNull(),
    /** Blink Cash credited when the merchant completes the challenge. */
    rewardAmount: numeric("reward_amount", { precision: 10, scale: 2 }).$type<number>().notNull(),
    /** Delivered orders needed (orders placed with the merchant's stores). */
    targetOrders: integer("target_orders").notNull(),
    hourFrom: smallint("hour_from"),
    hourTo: smallint("hour_to"),
    /** Rejected / canceled-by-store orders allowed before the challenge is lost; null = no limit. */
    maxCancellations: integer("max_cancellations"),
    startsAt: timestamp("starts_at", { withTimezone: true, mode: "string" }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true, mode: "string" }).notNull(),
    isActive: boolean("is_active").notNull().default(true),
    ...timestamps,
  },
  (t) => [
    index("idx_merchant_challenges_ends").on(t.endsAt),
    pgPolicy("merchant_challenges_select_active", { for: "select", using: sql`is_active` }),
  ]
);

export const merchantChallengeParticipants = pgTable(
  "merchant_challenge_participants",
  {
    challengeId: uuid("challenge_id")
      .notNull()
      .references(() => merchantChallenges.id, { onDelete: "cascade" }),
    merchantId: uuid("merchant_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: text("status").$type<"joined" | "won" | "lost" | "gave_up">().notNull().default("joined"),
    joinedAt: timestamp("joined_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true, mode: "string" }),
    rewardAmount: numeric("reward_amount", { precision: 10, scale: 2 }).$type<number>(),
  },
  (t) => [
    primaryKey({ columns: [t.challengeId, t.merchantId] }),
    index("idx_merchant_challenge_participants_merchant").on(t.merchantId),
  ]
);
