-- Blink POS: a separate "owner till PIN" per store, so the owner can unlock the till OFFLINE.
-- The owner's Blink ACCOUNT PIN (users.pin_hash) also protects the wallet, so its hash is never sent to a till;
-- this PIN is a different, till-only secret whose hash (`scrypt$salt$key`) the sync pull sends as
-- settings.owner_pin_verifier. Service role only: RLS on, no policies, no grants (like pos_staff).
-- Not a column on stores: that table is readable by app users. Not part of POS backups.
-- Idempotent: safe to run twice. The API treats a missing table as "no owner till PIN" until this is applied.

CREATE TABLE IF NOT EXISTS public.pos_owner_pins (
  store_id    uuid PRIMARY KEY REFERENCES public.stores(id) ON DELETE CASCADE,
  pin_hash    text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.pos_owner_pins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.pos_owner_pins FROM anon, authenticated;

DROP TRIGGER IF EXISTS trg_pos_owner_pins_updated_at ON public.pos_owner_pins;
CREATE TRIGGER trg_pos_owner_pins_updated_at BEFORE UPDATE ON public.pos_owner_pins
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

COMMENT ON TABLE public.pos_owner_pins IS
  'Per-store owner till PIN (scrypt hash), distinct from the Blink account PIN. Lets the till unlock the owner offline. Service role only.';

NOTIFY pgrst, 'reload schema';
