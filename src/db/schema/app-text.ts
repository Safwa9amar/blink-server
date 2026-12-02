import { sql } from "drizzle-orm";
import { bigint, check, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { AppTextEntry } from "../../lib/app-text";
import { timestamps } from "./_shared";
import { users } from "./users";

// App text edited from the dashboard (20261202100000_app_text.sql). RLS is
// enabled with NO policies: service role only. Rules: src/lib/app-text.ts.

/** The text built into the app, as of the last `npm run i18n:catalog`. */
export const appTextCatalog = pgTable("app_text_catalog", {
  key: text("key").primaryKey(),
  en: text("en"),
  ar: text("ar"),
  fr: text("fr"),
  ch: text("ch"),
  removedAt: timestamp("removed_at", { withTimezone: true, mode: "string" }),
  syncedAt: timestamp("synced_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}).enableRLS();

/** The working set: drafts plus what is live. */
export const appTextOverrides = pgTable(
  "app_text_overrides",
  {
    key: text("key")
      .notNull()
      .references(() => appTextCatalog.key),
    lang: text("lang").$type<"en" | "ar" | "fr" | "ch">().notNull(),
    value: text("value").notNull(),
    baseValue: text("base_value").notNull(),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (t) => [
    primaryKey({ columns: [t.key, t.lang] }),
    check("app_text_overrides_lang_check", sql`lang in ('en', 'ar', 'fr', 'ch')`),
    check("app_text_overrides_value_check", sql`char_length(value) <= 2000 and btrim(value) <> ''`),
  ]
).enableRLS();

/** Append-only published snapshots; the highest version is live. */
export const appTextReleases = pgTable("app_text_releases", {
  version: bigint("version", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  entries: jsonb("entries").$type<AppTextEntry[]>().notNull(),
  note: text("note"),
  restoredFrom: bigint("restored_from", { mode: "number" }),
  publishedBy: uuid("published_by").references(() => users.id, { onDelete: "set null" }),
  publishedAt: timestamp("published_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}).enableRLS();
