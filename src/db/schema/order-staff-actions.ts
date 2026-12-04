import { sql } from "drizzle-orm";
import { check, index, jsonb, numeric, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { orders } from "./orders";
import { customerCoupons } from "./promotions";
import { users } from "./users";

// What console staff did to an order (offer a rider, cancel, change status,
// compensate, note) — the staff timeline of the order page. RLS on with no
// client policies: only the server writes, the dashboard reads (service role).
// 20261202180000_order_staff_actions.sql. The compensation coupon + this row
// are written together by admin_compensate_order (idempotency_key in details).
export const orderStaffActions = pgTable(
  "order_staff_actions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    actorId: uuid("actor_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action")
      .$type<"offer" | "offer_withdraw" | "status" | "cancel" | "compensate" | "note">()
      .notNull(),
    reason: text("reason"),
    amount: numeric("amount", { precision: 10, scale: 2 }).$type<number>(),
    couponId: uuid("coupon_id").references(() => customerCoupons.id, { onDelete: "set null" }),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "order_staff_actions_action_check",
      sql`${t.action} in ('offer', 'offer_withdraw', 'status', 'cancel', 'compensate', 'note')`
    ),
    index("idx_order_staff_actions_order").on(t.orderId, t.createdAt.desc()),
  ]
);
