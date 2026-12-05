-- Blink POS — offline mode, stage 0 (routes/pos/sync, rules in src/lib/pos-sync.ts).
--   pos_devices     one row per till (browser install) of a store
--   pos_sync_ops    every operation a till pushed, by its client op_id (idempotency)
--   pos_sync_issues operations the owner must look at (filled from stage 1)
--   pos_tombstones  ids of deleted rows, so tills can drop them from their local copy
-- Service-role only, like every pos_* table (RLS on, no policies).

CREATE TABLE IF NOT EXISTS public.pos_devices (
  id uuid PRIMARY KEY,                       -- generated on the till
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  code integer NOT NULL,                     -- 1, 2, 3… per store; prefixes offline receipt numbers
  name text NOT NULL,
  user_agent text,
  app_version text,
  last_seen_at timestamptz,
  last_sync_at timestamptz,
  pending_count integer NOT NULL DEFAULT 0,
  oldest_pending_at timestamptz,
  closed_cleanly boolean NOT NULL DEFAULT false,
  alert_state text NOT NULL DEFAULT 'none',
  retired_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pos_devices_store_code_key UNIQUE (store_id, code)
);
CREATE INDEX IF NOT EXISTS idx_pos_devices_store ON public.pos_devices (store_id);

CREATE TABLE IF NOT EXISTS public.pos_sync_ops (
  op_id uuid PRIMARY KEY,                    -- generated on the till
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  device_id uuid NOT NULL REFERENCES public.pos_devices(id) ON DELETE CASCADE,
  seq bigint NOT NULL,
  kind text NOT NULL,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL CHECK (status IN ('processing', 'applied', 'review', 'rejected')),
  result jsonb,
  staff_id uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_pos_sync_ops_device ON public.pos_sync_ops (store_id, device_id, seq);

CREATE TABLE IF NOT EXISTS public.pos_sync_issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  device_id uuid REFERENCES public.pos_devices(id) ON DELETE SET NULL,
  op_id uuid REFERENCES public.pos_sync_ops(op_id) ON DELETE CASCADE,
  kind text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('info', 'review', 'rejected')),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  resolved_at timestamptz,
  resolved_by_staff_id uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  resolved_by_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_sync_issues_open ON public.pos_sync_issues (store_id, created_at DESC) WHERE resolved_at IS NULL;

-- No FK on store_id: a store delete cascades into the tracked tables, and the trigger
-- below would then insert a row pointing at the store being deleted.
CREATE TABLE IF NOT EXISTS public.pos_tombstones (
  id bigserial PRIMARY KEY,
  store_id uuid NOT NULL,
  table_name text NOT NULL,
  row_id uuid NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_tombstones_store ON public.pos_tombstones (store_id, deleted_at);

DROP TRIGGER IF EXISTS trg_pos_devices_updated_at ON public.pos_devices;
CREATE TRIGGER trg_pos_devices_updated_at BEFORE UPDATE ON public.pos_devices
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
DROP TRIGGER IF EXISTS trg_pos_sync_issues_updated_at ON public.pos_sync_issues;
CREATE TRIGGER trg_pos_sync_issues_updated_at BEFORE UPDATE ON public.pos_sync_issues
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

ALTER TABLE public.pos_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sync_ops ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_sync_issues ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_tombstones ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pos_devices, public.pos_sync_ops, public.pos_sync_issues, public.pos_tombstones FROM anon, authenticated;
REVOKE ALL ON SEQUENCE public.pos_tombstones_id_seq FROM anon, authenticated;

-- ─── pos_tombstone: remember a deleted row (any table with id + store_id) ──
CREATE OR REPLACE FUNCTION public.pos_tombstone()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  INSERT INTO pos_tombstones (store_id, table_name, row_id) VALUES (OLD.store_id, TG_TABLE_NAME, OLD.id);
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_pos_staff_tombstone ON public.pos_staff;
CREATE TRIGGER trg_pos_staff_tombstone AFTER DELETE ON public.pos_staff
  FOR EACH ROW EXECUTE FUNCTION public.pos_tombstone();

-- ─── pos_device_register: known till -> itself; new till -> next code of the store ──
CREATE OR REPLACE FUNCTION public.pos_device_register(
  p_store_id uuid, p_device_id uuid, p_user_agent text, p_app_version text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v pos_devices%ROWTYPE;
  v_code integer;
BEGIN
  SELECT * INTO v FROM pos_devices WHERE id = p_device_id;
  IF NOT FOUND THEN
    -- One registration per store at a time, so two new tills never get the same code.
    PERFORM pg_advisory_xact_lock(hashtextextended('pos_devices:' || p_store_id::text, 0));
    SELECT COALESCE(MAX(code), 0) + 1 INTO v_code FROM pos_devices WHERE store_id = p_store_id;
    INSERT INTO pos_devices (id, store_id, code, name, user_agent, app_version)
    VALUES (p_device_id, p_store_id, v_code, 'Till ' || v_code, p_user_agent, p_app_version)
    ON CONFLICT (id) DO NOTHING;
    SELECT * INTO v FROM pos_devices WHERE id = p_device_id;
  END IF;
  IF v.store_id <> p_store_id THEN
    RAISE EXCEPTION 'device_store_mismatch';
  END IF;
  RETURN jsonb_build_object('id', v.id, 'code', v.code, 'name', v.name, 'retired', v.retired_at IS NOT NULL);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.pos_device_register(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_device_register(uuid, uuid, text, text) TO service_role;

NOTIFY pgrst, 'reload schema';
