-- Blink POS — zakat on trade (routes/pos/zakat, rules in src/lib/pos-zakat.ts).
--   pos_zakat_settings    one row per store: its zakat date (hawl) and calculation choices
--   pos_zakat_assessments one saved calculation per store per zakat date
--   pos_zakat_payments    zakat the merchant gave (recorded, not moved by Blink)
-- Service-role only, like every pos_* table (RLS on, no policies).

CREATE TABLE IF NOT EXISTS public.pos_zakat_settings (
  store_id uuid PRIMARY KEY REFERENCES public.stores(id) ON DELETE CASCADE,
  hawl_date date,
  calendar text NOT NULL DEFAULT 'hijri' CHECK (calendar IN ('hijri', 'gregorian')),
  valuation text NOT NULL DEFAULT 'cost' CHECK (valuation IN ('cost', 'retail')),
  gold_price numeric(12,2) CHECK (gold_price IS NULL OR gold_price > 0),
  include_receivables boolean NOT NULL DEFAULT true,
  deduct_supplier_debts boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.pos_zakat_assessments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  hawl_date date NOT NULL,
  calendar text NOT NULL CHECK (calendar IN ('hijri', 'gregorian')),
  valuation text NOT NULL CHECK (valuation IN ('cost', 'retail')),
  inventory_value numeric(14,2) NOT NULL DEFAULT 0,
  cash numeric(14,2) NOT NULL DEFAULT 0,
  wallet numeric(14,2) NOT NULL DEFAULT 0,
  receivables numeric(14,2) NOT NULL DEFAULT 0,
  other_assets numeric(14,2) NOT NULL DEFAULT 0,
  debts numeric(14,2) NOT NULL DEFAULT 0,
  gold_price numeric(12,2) NOT NULL,
  nisab numeric(14,2) NOT NULL,
  zakatable_assets numeric(14,2) NOT NULL,
  net_wealth numeric(14,2) NOT NULL,
  rate numeric(7,5) NOT NULL,
  zakat_due numeric(14,2) NOT NULL,
  note text,
  staff_id uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pos_zakat_assessments_store_hawl_key UNIQUE (store_id, hawl_date)
);
CREATE INDEX IF NOT EXISTS idx_pos_zakat_assessments_store ON public.pos_zakat_assessments (store_id, hawl_date DESC);

CREATE TABLE IF NOT EXISTS public.pos_zakat_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  assessment_id uuid REFERENCES public.pos_zakat_assessments(id) ON DELETE SET NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  paid_at timestamptz NOT NULL,
  channel text NOT NULL CHECK (channel IN ('zakat_fund', 'mosque', 'direct', 'charity', 'other')),
  recipient text,
  note text,
  staff_id uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_zakat_payments_store ON public.pos_zakat_payments (store_id, paid_at DESC);
CREATE INDEX IF NOT EXISTS idx_pos_zakat_payments_assessment ON public.pos_zakat_payments (assessment_id);

ALTER TABLE public.pos_zakat_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_zakat_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_zakat_payments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pos_zakat_settings, public.pos_zakat_assessments, public.pos_zakat_payments FROM anon, authenticated;

-- ─── pos_zakat_figures: what the store's own books say today ─────────
-- Trade stock (stock > 0) at cost (missing cost → till price) and at the till
-- price, money customers owe the shop, money the shop owes its suppliers.
CREATE OR REPLACE FUNCTION public.pos_zakat_figures(p_store_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'inventory_cost', COALESCE((
      SELECT round(SUM(p.stock * COALESCE(NULLIF(p.cost_price, 0), p.pos_price, p.price, 0)), 2)
        FROM store_products p WHERE p.store_id = p_store_id AND p.stock > 0), 0),
    'inventory_retail', COALESCE((
      SELECT round(SUM(p.stock * COALESCE(p.pos_price, p.price, 0)), 2)
        FROM store_products p WHERE p.store_id = p_store_id AND p.stock > 0), 0),
    'products_in_stock', (SELECT COUNT(*) FROM store_products p WHERE p.store_id = p_store_id AND p.stock > 0),
    'products_missing_cost', (
      SELECT COUNT(*) FROM store_products p
       WHERE p.store_id = p_store_id AND p.stock > 0 AND COALESCE(p.cost_price, 0) = 0),
    'receivables', COALESCE((SELECT SUM(c.balance) FROM pos_customers c WHERE c.store_id = p_store_id AND c.balance > 0), 0),
    'customers_owing', (SELECT COUNT(*) FROM pos_customers c WHERE c.store_id = p_store_id AND c.balance > 0),
    'supplier_debts', COALESCE((SELECT SUM(s.balance) FROM pos_suppliers s WHERE s.store_id = p_store_id AND s.balance > 0), 0),
    'suppliers_owed', (SELECT COUNT(*) FROM pos_suppliers s WHERE s.store_id = p_store_id AND s.balance > 0)
  );
$$;

REVOKE EXECUTE ON FUNCTION public.pos_zakat_figures(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_zakat_figures(uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
