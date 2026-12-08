-- =====================================================================
-- Merchant perks (partner benefits + order challenges) and tutorial videos.
-- Mirrors src/db/schema/merchant-perks.ts and src/db/schema/tutorial-videos.ts.
-- Additive and idempotent. Applied by hand, never automatically.
-- NO seed rows: the app shows an empty state until staff add content.
-- =====================================================================

-- ─── Merchant benefits (as rider_benefits / agent_benefits) ──────────
CREATE TABLE IF NOT EXISTS "merchant_benefits" (
  "id"           uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "partner_name" text NOT NULL,
  "offer_text"   text NOT NULL,
  "offer_title"  text,
  "subtext"      text,
  "category"     text DEFAULT 'other' NOT NULL CHECK ("category" IN ('supplies', 'services', 'other')),
  "image_url"    text,
  "about_text"   text,
  "redeem_steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "terms"        jsonb DEFAULT '[]'::jsonb NOT NULL,
  "phone"        text,
  "location"     text,
  "valid_until"  timestamptz,
  "is_active"    boolean DEFAULT true NOT NULL,
  "sort_order"   integer DEFAULT 0 NOT NULL,
  "created_at"   timestamptz DEFAULT now() NOT NULL,
  "updated_at"   timestamptz DEFAULT now() NOT NULL
);
ALTER TABLE "merchant_benefits" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "merchant_benefits_select_active" ON "merchant_benefits";
CREATE POLICY "merchant_benefits_select_active" ON "merchant_benefits" FOR SELECT USING (is_active);
DROP TRIGGER IF EXISTS trg_merchant_benefits_updated_at ON "merchant_benefits";
CREATE TRIGGER trg_merchant_benefits_updated_at
  BEFORE UPDATE ON "merchant_benefits" FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- ─── Merchant challenges: complete N orders in a window ──────────────
CREATE TABLE IF NOT EXISTS "merchant_challenges" (
  "id"                uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "title"             text NOT NULL,
  "image_url"         text,
  "rules"             text NOT NULL,
  "reward_amount"     numeric(10, 2) NOT NULL CHECK ("reward_amount" >= 0),
  "target_orders"     integer NOT NULL CHECK ("target_orders" > 0),
  "hour_from"         smallint CHECK ("hour_from" BETWEEN 0 AND 23),
  "hour_to"           smallint CHECK ("hour_to" BETWEEN 1 AND 24),
  "max_cancellations" integer CHECK ("max_cancellations" >= 0),
  "starts_at"         timestamptz NOT NULL,
  "ends_at"           timestamptz NOT NULL,
  "is_active"         boolean DEFAULT true NOT NULL,
  "created_at"        timestamptz DEFAULT now() NOT NULL,
  "updated_at"        timestamptz DEFAULT now() NOT NULL,
  CHECK ("ends_at" > "starts_at")
);
CREATE INDEX IF NOT EXISTS "idx_merchant_challenges_ends" ON "merchant_challenges" ("ends_at");
ALTER TABLE "merchant_challenges" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "merchant_challenges_select_active" ON "merchant_challenges";
CREATE POLICY "merchant_challenges_select_active" ON "merchant_challenges" FOR SELECT USING (is_active);
DROP TRIGGER IF EXISTS trg_merchant_challenges_updated_at ON "merchant_challenges";
CREATE TRIGGER trg_merchant_challenges_updated_at
  BEFORE UPDATE ON "merchant_challenges" FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE IF NOT EXISTS "merchant_challenge_participants" (
  "challenge_id"  uuid NOT NULL REFERENCES "public"."merchant_challenges"("id") ON DELETE CASCADE,
  "merchant_id"   uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE CASCADE,
  "status"        text DEFAULT 'joined' NOT NULL CHECK ("status" IN ('joined', 'won', 'lost', 'gave_up')),
  "joined_at"     timestamptz DEFAULT now() NOT NULL,
  "settled_at"    timestamptz,
  "reward_amount" numeric(10, 2),
  PRIMARY KEY ("challenge_id", "merchant_id")
);
CREATE INDEX IF NOT EXISTS "idx_merchant_challenge_participants_merchant" ON "merchant_challenge_participants" ("merchant_id");
-- Server-only (service role); no client policies.
ALTER TABLE "merchant_challenge_participants" ENABLE ROW LEVEL SECURITY;

-- Challenges somebody joined are frozen (same guard as rider / agent, see growth_admin).
DO $$
BEGIN
  IF to_regprocedure('public.perks_guard_challenge()') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_merchant_challenges_guard ON public.merchant_challenges;
    CREATE TRIGGER trg_merchant_challenges_guard
      BEFORE UPDATE OR DELETE ON public.merchant_challenges FOR EACH ROW
      EXECUTE FUNCTION public.perks_guard_challenge('merchant_challenge_participants',
        'reward_amount,target_orders,starts_at,hour_from,hour_to,max_cancellations');
  END IF;
END $$;

-- ─── Tutorial videos, managed per role from the dashboard ────────────
-- title / description are { "en": "...", "fr": "...", "ar": "..." }; en is required.
CREATE TABLE IF NOT EXISTS "tutorial_videos" (
  "id"               uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "role"             text NOT NULL CHECK ("role" IN ('customer', 'merchant', 'rider', 'agent')),
  "title"            jsonb NOT NULL,
  "description"      jsonb DEFAULT '{}'::jsonb NOT NULL,
  "youtube_id"       text NOT NULL CHECK ("youtube_id" ~ '^[A-Za-z0-9_-]{11}$'),
  "duration_seconds" integer CHECK ("duration_seconds" IS NULL OR "duration_seconds" > 0),
  "sort_order"       integer DEFAULT 0 NOT NULL,
  "is_active"        boolean DEFAULT true NOT NULL,
  "created_at"       timestamptz DEFAULT now() NOT NULL,
  "updated_at"       timestamptz DEFAULT now() NOT NULL,
  CHECK (jsonb_typeof("title") = 'object' AND coalesce("title" ->> 'en', '') <> '')
);
CREATE INDEX IF NOT EXISTS "idx_tutorial_videos_role" ON "tutorial_videos" ("role", "sort_order");
-- Read and written by the server only (service role); no client policies.
ALTER TABLE "tutorial_videos" ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS trg_tutorial_videos_updated_at ON "tutorial_videos";
CREATE TRIGGER trg_tutorial_videos_updated_at
  BEFORE UPDATE ON "tutorial_videos" FOR EACH ROW EXECUTE FUNCTION update_updated_at();
