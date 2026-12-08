-- Blink POS: per-staff permissions. `pos_staff.role` stays the base role (enum unchanged); `permissions` holds
-- per-staff overrides { key: boolean } on top of that role's defaults (NULL = the role defaults, i.e. exactly
-- today's behaviour); `title` is a free label the till shows instead of the role name.
-- The keys are validated by the API (src/lib/pos-permissions.ts), not here: only the shape is enforced.
-- Idempotent: safe to run twice. The API reads fall back to "no overrides" until this has been applied.

ALTER TABLE public.pos_staff
  ADD COLUMN IF NOT EXISTS permissions jsonb,
  ADD COLUMN IF NOT EXISTS title text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'pos_staff_permissions_object' AND conrelid = 'public.pos_staff'::regclass
  ) THEN
    ALTER TABLE public.pos_staff
      ADD CONSTRAINT pos_staff_permissions_object
      CHECK (permissions IS NULL OR jsonb_typeof(permissions) = 'object');
  END IF;
END $$;

COMMENT ON COLUMN public.pos_staff.permissions IS
  'Per-staff permission overrides {key: boolean} over the base role defaults; NULL = role defaults. Keys: src/lib/pos-permissions.ts. Only the owner may write it.';
COMMENT ON COLUMN public.pos_staff.title IS
  'Free label shown instead of the role name (e.g. "Stock keeper"); display only, grants nothing.';

NOTIFY pgrst, 'reload schema';
