-- =====================================================================
-- Growth admin: referral settings + hold/cancel, rider perks tables.
-- Additive and idempotent. Mirrors src/db/schema/{referrals,referral-settings,rider-perks}.ts
-- Applied by hand, never automatically. NO seed rows: 00038 seeded fake partner
-- offers, this migration deliberately creates the rider perks tables empty.
-- =====================================================================

-- ─── Referrals: staff hold / cancel ──────────────────────────────────
-- status is now pending | held | completed | cancelled. The customer app only
-- knows the last three: the server reports `held` to it as `pending`.
ALTER TABLE public.referrals ADD COLUMN IF NOT EXISTS status_reason     text;
ALTER TABLE public.referrals ADD COLUMN IF NOT EXISTS status_changed_by uuid REFERENCES public.users(id) ON DELETE SET NULL;
ALTER TABLE public.referrals ADD COLUMN IF NOT EXISTS status_changed_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'referrals_status_check') THEN
    -- NOT VALID: new writes are checked, existing rows are not rescanned.
    ALTER TABLE public.referrals
      ADD CONSTRAINT referrals_status_check
      CHECK (status IN ('pending', 'held', 'completed', 'cancelled')) NOT VALID;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_referrals_status_created ON public.referrals (status, created_at DESC);

-- ─── Referral settings (singleton) ───────────────────────────────────
CREATE TABLE IF NOT EXISTS public.referral_settings (
  id              boolean PRIMARY KEY DEFAULT true CHECK (id),
  reward_amount   numeric(10, 2) NOT NULL DEFAULT 500  CHECK (reward_amount   >= 0 AND reward_amount   <= 5000),
  discount_amount numeric(10, 2) NOT NULL DEFAULT 500  CHECK (discount_amount >= 0 AND discount_amount <= 5000),
  min_order       numeric(10, 2) NOT NULL DEFAULT 1000 CHECK (min_order       >= 0 AND min_order       <= 20000),
  enabled         boolean        NOT NULL DEFAULT true,
  updated_by      uuid REFERENCES public.users(id) ON DELETE SET NULL,
  updated_at      timestamptz    NOT NULL DEFAULT now()
);
-- Server-only (service role): RLS on, no policies.
ALTER TABLE public.referral_settings ENABLE ROW LEVEL SECURITY;
INSERT INTO public.referral_settings (id, reward_amount, discount_amount, min_order, enabled)
VALUES (true, 500, 500, 1000, true)
ON CONFLICT (id) DO NOTHING;

-- ─── Rider perks (as 00038, without the seed) ────────────────────────
CREATE TABLE IF NOT EXISTS "rider_benefits" (
  "id"           uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "partner_name" text NOT NULL,
  "offer_text"   text NOT NULL,
  "offer_title"  text,
  "subtext"      text,
  "category"     text DEFAULT 'other' NOT NULL CHECK ("category" IN ('fuel', 'maintenance', 'other')),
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
ALTER TABLE "rider_benefits" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "rider_benefits_select_active" ON "rider_benefits";
CREATE POLICY "rider_benefits_select_active" ON "rider_benefits" FOR SELECT USING (is_active);
DROP TRIGGER IF EXISTS trg_rider_benefits_updated_at ON "rider_benefits";
CREATE TRIGGER trg_rider_benefits_updated_at
  BEFORE UPDATE ON "rider_benefits" FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE IF NOT EXISTS "rider_challenges" (
  "id"                uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "title"             text NOT NULL,
  "image_url"         text,
  "rules"             text NOT NULL,
  "reward_amount"     numeric(10, 2) NOT NULL CHECK ("reward_amount" >= 0),
  "target_trips"      integer NOT NULL CHECK ("target_trips" > 0),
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
CREATE INDEX IF NOT EXISTS "idx_rider_challenges_ends" ON "rider_challenges" ("ends_at");
ALTER TABLE "rider_challenges" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "rider_challenges_select_active" ON "rider_challenges";
CREATE POLICY "rider_challenges_select_active" ON "rider_challenges" FOR SELECT USING (is_active);
DROP TRIGGER IF EXISTS trg_rider_challenges_updated_at ON "rider_challenges";
CREATE TRIGGER trg_rider_challenges_updated_at
  BEFORE UPDATE ON "rider_challenges" FOR EACH ROW EXECUTE FUNCTION update_updated_at();

CREATE TABLE IF NOT EXISTS "rider_challenge_participants" (
  "challenge_id"  uuid NOT NULL REFERENCES "public"."rider_challenges"("id") ON DELETE CASCADE,
  "rider_id"      uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE CASCADE,
  "status"        text DEFAULT 'joined' NOT NULL CHECK ("status" IN ('joined', 'won', 'lost', 'gave_up')),
  "joined_at"     timestamptz DEFAULT now() NOT NULL,
  "settled_at"    timestamptz,
  "reward_amount" numeric(10, 2),
  PRIMARY KEY ("challenge_id", "rider_id")
);
CREATE INDEX IF NOT EXISTS "idx_rider_challenge_participants_rider" ON "rider_challenge_participants" ("rider_id");
-- Server-only (service role); no client policies.
ALTER TABLE "rider_challenge_participants" ENABLE ROW LEVEL SECURITY;

-- ─── Challenges somebody joined are frozen ───────────────────────────
-- Enforced in the database so a join racing a staff edit can't slip through.
-- Once anyone joined: reward, target, start, hours, max cancellations (and the
-- agent operation type) can't change, ends_at can only move later, and the row
-- can't be deleted (deactivate it instead). The API maps the error to 409.
-- TG_ARGV[0] = participants table, TG_ARGV[1] = comma list of frozen columns.
CREATE OR REPLACE FUNCTION public.perks_guard_challenge()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  has_participants boolean;
  col text;
BEGIN
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE challenge_id = $1)', TG_ARGV[0])
    INTO has_participants USING OLD.id;
  IF NOT has_participants THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'has_participants' USING ERRCODE = 'P0001', HINT = 'Deactivate the challenge instead of deleting it.';
  END IF;

  FOREACH col IN ARRAY string_to_array(TG_ARGV[1], ',') LOOP
    IF (to_jsonb(NEW) -> col) IS DISTINCT FROM (to_jsonb(OLD) -> col) THEN
      RAISE EXCEPTION 'has_participants' USING ERRCODE = 'P0001', HINT = format('%s is frozen once someone joined', col);
    END IF;
  END LOOP;
  IF NEW.ends_at < OLD.ends_at THEN
    RAISE EXCEPTION 'has_participants' USING ERRCODE = 'P0001', HINT = 'ends_at can only move later once someone joined';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.perks_guard_challenge() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.perks_guard_challenge() TO service_role;

DROP TRIGGER IF EXISTS trg_rider_challenges_guard ON "rider_challenges";
CREATE TRIGGER trg_rider_challenges_guard
  BEFORE UPDATE OR DELETE ON "rider_challenges" FOR EACH ROW
  EXECUTE FUNCTION public.perks_guard_challenge('rider_challenge_participants',
    'reward_amount,target_trips,starts_at,hour_from,hour_to,max_cancellations');

DO $$
BEGIN
  IF to_regclass('public.agent_challenges') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_agent_challenges_guard ON public.agent_challenges;
    CREATE TRIGGER trg_agent_challenges_guard
      BEFORE UPDATE OR DELETE ON public.agent_challenges FOR EACH ROW
      EXECUTE FUNCTION public.perks_guard_challenge('agent_challenge_participants',
        'reward_amount,target_operations,operation_type,starts_at,hour_from,hour_to,max_cancellations');
  END IF;
END $$;
