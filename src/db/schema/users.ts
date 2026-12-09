import { sql } from "drizzle-orm";
import { date, index, integer, pgPolicy, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { gender, staffRole, userRole } from "./enums";
import { timestamps } from "./_shared";

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().default(sql`auth.uid()`),
    // Nullable: OAuth (Google) users authenticate by email and have no phone.
    // Nullable-unique is valid in Postgres (multiple NULLs allowed).
    phoneNumber: text("phone_number").unique(),
    firstName: text("first_name"),
    lastName: text("last_name"),
    middleName: text("middle_name"),
    email: text("email"),
    role: userRole("role").notNull().default("customer"),
    // Multi-role: every role unlocked on the account (Become a Partner); `role`
    // above is the ACTIVE one. Always ⊇ {role, customer} — the
    // trg_users_normalize_granted_roles trigger (20261010232026_users_granted_roles.sql).
    grantedRoles: userRole("granted_roles").array().notNull().default(sql`'{customer}'::user_role[]`),
    // The role chosen at sign-up. Only a customer sign-up is multi-role in the
    // app; a rider / merchant / agent sign-up is that partner only (its
    // granted `customer` stays hidden). 20261011134918_signup_role_and_role_deletion.sql.
    signupRole: userRole("signup_role").notNull().default("customer"),
    // Console / ERP authority, NULL for app users. Separate axis from `role`.
    staffRole: staffRole("staff_role"),
    gender: gender("gender"),
    birthday: date("birthday"),
    profilePicture: text("profile_picture"),
    // Common/repeated fields shared across roles live here (not duplicated in
    // role tables): address, home province, payout account.
    address: text("address"),
    wilaya: text("wilaya"),
    wilayaCode: text("wilaya_code"),
    bankRib: text("bank_rib"),
    pinHash: text("pin_hash"),
    // PIN lockout (20261016120000_blink_cash_full.sql): 5 failures lock it for 15 min.
    pinFailedAttempts: integer("pin_failed_attempts").notNull().default(0),
    pinLockedUntil: timestamp("pin_locked_until", { withTimezone: true, mode: "string" }),
    // Last PIN attempt reservation (20261215120000_pin_attempt_atomic.sql): tells in-flight
    // verifications from a crashed request when the counter sits at the maximum.
    pinLastAttemptAt: timestamp("pin_last_attempt_at", { withTimezone: true, mode: "string" }),
    // Set by a fresh SMS code (POST /auth/pin/reset/verify): the one-time window in which
    // POST /auth/pin/setup may REPLACE an existing PIN (20261208100000_pin_reset_and_notification_preferences.sql).
    pinResetVerifiedUntil: timestamp("pin_reset_verified_until", { withTimezone: true, mode: "string" }),
    // Forgot-PIN abuse limits (src/lib/pin-reset.ts), same migration; service role only.
    pinResetFailedAttempts: integer("pin_reset_failed_attempts").notNull().default(0),
    pinResetLockedUntil: timestamp("pin_reset_locked_until", { withTimezone: true, mode: "string" }),
    pinResetLastSentAt: timestamp("pin_reset_last_sent_at", { withTimezone: true, mode: "string" }),
    pinResetSendWindowStart: timestamp("pin_reset_send_window_start", { withTimezone: true, mode: "string" }),
    pinResetSendCount: integer("pin_reset_send_count").notNull().default(0),
    ...timestamps,
  },
  (t) => [
    index("idx_users_phone").on(t.phoneNumber),
    index("idx_users_role").on(t.role),
    pgPolicy("users_select_own", { for: "select", using: sql`auth.uid() = id` }),
    // Column-level grants limit clients to display fields; role / granted_roles /
    // staff_role / pin_hash / bank_rib / phone_number / email are service-role
    // only (20261006215408_users_privileged_columns.sql, 20261010232026_users_granted_roles.sql).
    pgPolicy("users_update_own", {
      for: "update",
      to: "authenticated",
      using: sql`auth.uid() = id`,
      withCheck: sql`auth.uid() = id`,
    }),
  ]
);
