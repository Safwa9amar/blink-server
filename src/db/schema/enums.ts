import { pgEnum } from "drizzle-orm/pg-core";

// ─── Enums ───────────────────────────────────────────────────────────
// Mirrors blink-server/supabase/migrations/00001_initial_schema.sql exactly.
// The Postgres type name (first arg) must match the existing DB type.

export const userRole = pgEnum("user_role", ["customer", "rider", "merchant", "agent"]);

// Console / ERP authority — a SEPARATE axis from `userRole` (the mobile-app persona).
// NULL on a user = not a console operator (the app's customers/riders/merchants/agents).
// A non-null value grants dashboard access at the level the dashboard's
// src/lib/auth/access.ts maps. Added in migration 00021_staff_roles.sql.
export const staffRole = pgEnum("staff_role", [
  "super_admin",
  "ops_admin",
  "finance_admin",
  "support_admin",
  "commerce_admin",
  "hr_admin",
]);

export const gender = pgEnum("gender", ["male", "female"]);
export const vehicleType = pgEnum("vehicle_type", ["bicycle", "motorcycle", "car"]);
export const vehicleCategory = pgEnum("vehicle_category", ["standard", "electric", "hybrid"]);
export const documentStatus = pgEnum("document_status", [
  "approved",
  "needs_update",
  "pending",
  "not_uploaded",
]);
export const tripStatus = pgEnum("trip_status", [
  "upcoming",
  "completed",
  "under_review",
  "canceled",
]);
export const disputeStatus = pgEnum("dispute_status", [
  "under_review",
  "pending",
  "decision_issued",
]);
export const transactionStatus = pgEnum("transaction_status", [
  "completed",
  "cancelled",
  "pending",
  // Blink Cash (20261016120000_blink_cash_full.sql): an electronic request
  // awaiting staff, and a completed one staff reversed.
  "review",
  "reversed",
]);
export const transactionType = pgEnum("transaction_type", ["deposit", "withdrawal"]);
export const depositMethod = pgEnum("deposit_method", ["electronic", "agent", "online"]);
export const orderStatus = pgEnum("order_status", [
  "searching",
  "heading_to_store",
  "preparation",
  "pickup",
  "on_the_way",
  "delivered",
  "canceled",
  "merchant_rejected",
  "processing",
]);
export const orderType = pgEnum("order_type", ["merchant", "shopper", "courier", "ride"]);
export const notificationType = pgEnum("notification_type", [
  "courier",
  "promo",
  "offer",
  "order",
  "security",
  "news",
  "alert",
  "announcement",
  "benefit",
  "deposit",
  // Merchant "Efficiency" tab — strategy nudges (00036_merchant_flows.sql).
  "improvement",
  // Ride (passenger moto-taxi) updates (20261009230356_ride_enums.sql).
  "ride",
]);
export const addressType = pgEnum("address_type", ["home", "work", "other"]);
export const agentShopStatus = pgEnum("agent_shop_status", ["open", "closed"]);

// NOTE: news_status lives in ./news.ts (with its table) so it stays out of the
// baseline snapshot and ships in the additive `news` migration instead.

// Online payment gateways (20261020120000_payment_gateways.sql).
export const paymentProvider = pgEnum("payment_provider", ["chargily", "stripe", "satim"]);
export const paymentStatus = pgEnum("payment_status", ["pending", "paid", "failed", "canceled", "expired"]);
export const paymentPurpose = pgEnum("payment_purpose", ["wallet_topup", "agent_dues", "merchant_dues", "merchant_wallet_topup"]);
