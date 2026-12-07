-- Blink POS — cash drawer sessions and cash in / out (routes/pos/cash, rules in src/lib/pos-cash.ts).
--   pos_cash_sessions   one row per drawer opening of a till (open -> counted at close)
--   pos_cash_movements  cash put in / taken out of the drawer during a session
-- Tables only, no function: the till chooses every id (idempotent inserts), the API enforces the rest.
-- Service-role only, like every pos_* table (RLS on, no policies).

CREATE TABLE IF NOT EXISTS public.pos_cash_sessions (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  device_id uuid REFERENCES public.pos_devices(id) ON DELETE SET NULL,
  opened_at timestamptz NOT NULL,
  opened_by_staff_id uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  opened_by_name text,
  opening_float numeric(12,2) NOT NULL DEFAULT 0 CHECK (opening_float >= 0),
  open_note text,
  closed_at timestamptz,
  closed_by_staff_id uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  closed_by_name text,
  counted_cash numeric(12,2) CHECK (counted_cash IS NULL OR counted_cash >= 0),
  expected_cash numeric(12,2),
  difference numeric(12,2),
  summary jsonb,
  close_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_cash_sessions_store ON public.pos_cash_sessions (store_id, opened_at DESC);
-- At most one OPEN session per till (a till with no device id counts as one till of the store).
CREATE UNIQUE INDEX IF NOT EXISTS uq_pos_cash_sessions_one_open
  ON public.pos_cash_sessions (store_id, COALESCE(device_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE closed_at IS NULL;

CREATE TABLE IF NOT EXISTS public.pos_cash_movements (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES public.pos_cash_sessions(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('in', 'out')),
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  reason text NOT NULL CHECK (reason IN ('change', 'supplier', 'expense', 'bank', 'owner', 'other')),
  note text,
  staff_id uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  staff_name text,
  created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pos_cash_movements_session ON public.pos_cash_movements (session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_pos_cash_movements_store ON public.pos_cash_movements (store_id);

ALTER TABLE public.pos_cash_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_cash_movements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pos_cash_sessions, public.pos_cash_movements FROM anon, authenticated;

COMMENT ON TABLE public.pos_cash_sessions IS 'POS cash drawer sessions: opened by a till with a float, closed with the counted cash. Ids come from the till.';
COMMENT ON COLUMN public.pos_cash_sessions.summary IS 'The till''s own breakdown at close (cash sales, deposits, debt payments, cash in/out, refunds, expected_cash), stored as sent after validation.';
COMMENT ON COLUMN public.pos_cash_sessions.difference IS 'counted_cash - expected_cash, computed by the server at close.';
COMMENT ON TABLE public.pos_cash_movements IS 'Cash put in / taken out of the drawer during a session. Ids come from the till.';

NOTIFY pgrst, 'reload schema';
