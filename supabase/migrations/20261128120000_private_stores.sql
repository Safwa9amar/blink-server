-- Private stores: a merchant can hide their catalog from everyone except the
-- customers in store_customers. The store card stays visible so people can
-- request access. Writes go through blink-server (service role).

DO $$ BEGIN
  CREATE TYPE store_visibility AS ENUM ('public', 'private');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE store_customer_status AS ENUM ('member', 'pending', 'declined', 'blocked');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE store_customer_source AS ENUM ('phone', 'request', 'link');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE public.stores
  ADD COLUMN IF NOT EXISTS visibility store_visibility NOT NULL DEFAULT 'public';

-- Invite link / QR codes live apart from `stores`: that table is readable by
-- anon/authenticated through PostgREST, and the code is the key to the store.
-- RLS on with no policies = service role only.
CREATE TABLE IF NOT EXISTS public.store_invites (
  store_id    uuid PRIMARY KEY REFERENCES public.stores(id) ON DELETE CASCADE,
  code        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT store_invites_code_key UNIQUE (code)
);
ALTER TABLE public.store_invites ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.store_customers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id    uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  -- Null while the merchant added a phone that has no Blink account yet.
  user_id     uuid REFERENCES public.users(id) ON DELETE CASCADE,
  phone_key   text,
  status      store_customer_status NOT NULL,
  source      store_customer_source NOT NULL,
  added_by    uuid REFERENCES public.users(id) ON DELETE SET NULL,
  decided_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_store_customers_user
  ON public.store_customers (store_id, user_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_store_customers_phone
  ON public.store_customers (store_id, phone_key) WHERE user_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_store_customers_user
  ON public.store_customers (user_id);
CREATE INDEX IF NOT EXISTS idx_store_customers_store_status
  ON public.store_customers (store_id, status);

ALTER TABLE public.store_customers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "store_customers_select_own" ON public.store_customers;
CREATE POLICY "store_customers_select_own" ON public.store_customers
  FOR SELECT USING (
    auth.uid() = user_id
    OR EXISTS (SELECT 1 FROM public.stores s WHERE s.id = store_id AND s.owner_id = auth.uid())
  );

DROP TRIGGER IF EXISTS trg_store_customers_updated_at ON public.store_customers;
CREATE TRIGGER trg_store_customers_updated_at
  BEFORE UPDATE ON public.store_customers FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- Catalog rows are readable only with access to the store.
DROP POLICY IF EXISTS "store_products_select_all" ON public.store_products;
CREATE POLICY "store_products_select_all" ON public.store_products
  FOR SELECT USING (
    auth.role() = 'authenticated' AND EXISTS (
      SELECT 1 FROM public.stores s WHERE s.id = store_id AND (
        s.visibility = 'public' OR s.owner_id = auth.uid() OR EXISTS (
          SELECT 1 FROM public.store_customers c
          WHERE c.store_id = s.id AND c.user_id = auth.uid() AND c.status = 'member')))
  );

DROP POLICY IF EXISTS "store_packs_select_all" ON public.store_packs;
CREATE POLICY "store_packs_select_all" ON public.store_packs
  FOR SELECT USING (
    auth.role() = 'authenticated' AND EXISTS (
      SELECT 1 FROM public.stores s WHERE s.id = store_id AND (
        s.visibility = 'public' OR s.owner_id = auth.uid() OR EXISTS (
          SELECT 1 FROM public.store_customers c
          WHERE c.store_id = s.id AND c.user_id = auth.uid() AND c.status = 'member')))
  );
