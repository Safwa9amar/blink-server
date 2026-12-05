-- Blink POS offline, stage 4 — limits and alerts. ADDITIVE ONLY: nothing existing changes meaning.
--   pos_devices         what the alert check remembers about an outage (rules: src/lib/pos-offline-alerts.ts)
--   pos_sync_ops        which till's rescue upload delivered an operation
--   pos_rescue_uploads  one row per uploaded slice of a rescue file
-- Service-role only, like every pos_* table.

ALTER TABLE public.pos_devices
  ADD COLUMN IF NOT EXISTS lang text NOT NULL DEFAULT 'fr',                 -- language the till last reported (SMS language)
  ADD COLUMN IF NOT EXISTS outage_started_at timestamptz,                  -- first backlog push or first alert of this outage
  ADD COLUMN IF NOT EXISTS quiet_open_min integer NOT NULL DEFAULT 0,       -- minutes of silence while the store was open
  ADD COLUMN IF NOT EXISTS last_check_at timestamptz,                      -- last cron tick that looked at this till
  ADD COLUMN IF NOT EXISTS sms_sent integer NOT NULL DEFAULT 0,            -- SMS sent in this outage (max 2)
  ADD COLUMN IF NOT EXISTS backlog_ops integer NOT NULL DEFAULT 0,         -- operations that arrived late in this outage
  ADD COLUMN IF NOT EXISTS review_notified_at timestamptz;                 -- last "records need review" notification

ALTER TABLE public.pos_devices DROP CONSTRAINT IF EXISTS pos_devices_lang_check;
ALTER TABLE public.pos_devices ADD CONSTRAINT pos_devices_lang_check CHECK (lang IN ('en', 'fr', 'ar'));
-- alert_state existed since stage 0 and was never written; every row is 'none'.
ALTER TABLE public.pos_devices DROP CONSTRAINT IF EXISTS pos_devices_alert_state_check;
ALTER TABLE public.pos_devices ADD CONSTRAINT pos_devices_alert_state_check CHECK (alert_state IN ('none', 'warned', 'last_warning', 'blocked'));

CREATE INDEX IF NOT EXISTS idx_pos_devices_last_seen ON public.pos_devices (last_seen_at) WHERE retired_at IS NULL;

ALTER TABLE public.pos_sync_ops
  ADD COLUMN IF NOT EXISTS rescued_by_device_id uuid REFERENCES public.pos_devices(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS public.pos_rescue_uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  file_id uuid NOT NULL,                                   -- one per upload run; its slices share it
  source_device_id uuid NOT NULL REFERENCES public.pos_devices(id) ON DELETE CASCADE,
  uploaded_by_device_id uuid REFERENCES public.pos_devices(id) ON DELETE SET NULL,
  uploaded_by_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  uploaded_by_staff_id uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  ops integer NOT NULL,
  applied integer NOT NULL DEFAULT 0,
  duplicates integer NOT NULL DEFAULT 0,
  review integer NOT NULL DEFAULT 0,
  rejected integer NOT NULL DEFAULT 0,
  retry integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_rescue_uploads_store ON public.pos_rescue_uploads (store_id, created_at DESC);

ALTER TABLE public.pos_rescue_uploads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pos_rescue_uploads FROM anon, authenticated;

NOTIFY pgrst, 'reload schema';
