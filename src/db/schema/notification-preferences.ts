import { sql } from "drizzle-orm";
import { boolean, pgPolicy, pgTable, uuid } from "drizzle-orm/pg-core";
import { timestamps } from "./_shared";
import { users } from "./users";

// A customer's notification settings (Profile -> Settings -> Notifications).
// One row per user, created on the first save; no row means everything on.
// Security alerts (login alerts, account recovery) are not stored here: they
// are never switched off (src/lib/notification-preferences.ts).
export const notificationPreferences = pgTable(
  "notification_preferences",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    muteAll: boolean("mute_all").notNull().default(false),
    pushEnabled: boolean("push_enabled").notNull().default(true),
    smsEnabled: boolean("sms_enabled").notNull().default(true),
    emailEnabled: boolean("email_enabled").notNull().default(true),
    specialOffers: boolean("special_offers").notNull().default(true),
    rewards: boolean("rewards").notNull().default(true),
    ...timestamps,
  },
  () => [
    pgPolicy("notification_preferences_all_own", {
      for: "all",
      using: sql`auth.uid() = user_id`,
      withCheck: sql`auth.uid() = user_id`,
    }),
  ]
);
