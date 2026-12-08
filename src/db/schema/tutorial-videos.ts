import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { timestamps } from "./_shared";

// Onboarding tutorial videos per role (20261208110000_merchant_perks_tutorials.sql).
// Staff manage them from the dashboard (/app-preferences/admin/tutorials); the apps read the
// active ones from GET /app-preferences/tutorials. title / description: { en, fr?, ar? }.
export type TutorialText = { en: string; fr?: string; ar?: string };

export const tutorialVideos = pgTable(
  "tutorial_videos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    role: text("role").$type<"customer" | "merchant" | "rider" | "agent">().notNull(),
    title: jsonb("title").$type<TutorialText>().notNull(),
    description: jsonb("description").$type<Partial<TutorialText>>().notNull().default({}),
    youtubeId: text("youtube_id").notNull(),
    durationSeconds: integer("duration_seconds"),
    sortOrder: integer("sort_order").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    ...timestamps,
  },
  (t) => [
    index("idx_tutorial_videos_role").on(t.role, t.sortOrder),
    check("tutorial_videos_youtube_id", sql`${t.youtubeId} ~ '^[A-Za-z0-9_-]{11}$'`),
  ]
);
