-- Blink POS foundation (docs: ~/blink/docs/superpowers/specs/2026-11-29-blink-pos-design.md).
-- Hand-written (drizzle:generate is unusable here): Drizzle mirror = src/db/schema/pos.ts.
-- 1. store_products / stores changes   2. POS auth tables   3. every domain pos_* table
-- All pos_* tables: RLS on, NO policies, revoked from anon/authenticated -> service role only
-- (everything goes through blink-server /pos/*). Domain SQL functions live in later migrations.

-- ─── 1. Existing tables ─────────────────────────────────────────────
-- The till sells by kg / l / m: stock becomes fractional.
ALTER TABLE public.store_products
  ALTER COLUMN stock DROP DEFAULT,
  ALTER COLUMN stock TYPE numeric(12,3) USING stock::numeric(12,3),
  ALTER COLUMN stock SET DEFAULT 0;

ALTER TABLE public.store_products
  ADD COLUMN IF NOT EXISTS pos_price       numeric(10,2),
  ADD COLUMN IF NOT EXISTS cost_price      numeric(10,2),
  ADD COLUMN IF NOT EXISTS min_stock       numeric(12,3) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sale_unit       text NOT NULL DEFAULT 'each',
  ADD COLUMN IF NOT EXISTS production_date date,
  ADD COLUMN IF NOT EXISTS expiry_date     date;
DO $$ BEGIN
  ALTER TABLE public.store_products
    ADD CONSTRAINT store_products_sale_unit_check CHECK (sale_unit IN ('each','kg','g','l','ml','m','box','pack'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CompanyProfile / invoice settings (name, logo, phone already live on stores).
ALTER TABLE public.stores
  ADD COLUMN IF NOT EXISTS pos_settings jsonb NOT NULL DEFAULT '{}'::jsonb;

-- ─── 2. Enums ───────────────────────────────────────────────────────
DO $$ BEGIN CREATE TYPE pos_staff_role AS ENUM ('manager','cashier','repair'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE pos_payment_type AS ENUM ('cash','card','credit'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE pos_payment_kind AS ENUM ('payment','write_off'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE pos_repair_payment_kind AS ENUM ('deposit','payment','refund'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE pos_supplier_status AS ENUM ('active','inactive'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE pos_purchase_order_status AS ENUM ('pending','partially_received','completed','cancelled'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─── 3. Auth / core ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.pos_staff (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id        uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  name            text NOT NULL,
  role            pos_staff_role NOT NULL,
  pin_hash        text NOT NULL,
  is_active       boolean NOT NULL DEFAULT true,
  -- PIN lockout (5 wrong tries -> 15 min), same rule as users.pin_*.
  pin_failed_attempts integer NOT NULL DEFAULT 0,
  pin_locked_until    timestamptz,
  created_by      uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_staff_store ON public.pos_staff(store_id);

CREATE TABLE IF NOT EXISTS public.pos_sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  staff_id      uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  refresh_hash  text NOT NULL UNIQUE,
  user_agent    text,
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  last_used_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_sessions_store ON public.pos_sessions(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_sessions_user ON public.pos_sessions(user_id);

-- One-time app -> POS handoff: only sha256(code) is stored; 60 s, single use.
CREATE TABLE IF NOT EXISTS public.pos_handoff_codes (
  code_hash   text PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  store_id    uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_handoff_store ON public.pos_handoff_codes(store_id);

-- Every barcode of a product (incl. the primary store_products.barcode).
CREATE TABLE IF NOT EXISTS public.pos_barcodes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id    uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  product_id  uuid NOT NULL REFERENCES public.store_products(id) ON DELETE CASCADE,
  code        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pos_barcodes_store_code_key UNIQUE (store_id, code)
);
CREATE INDEX IF NOT EXISTS idx_pos_barcodes_store ON public.pos_barcodes(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_barcodes_product ON public.pos_barcodes(product_id);

-- ─── 4. Customers & debts ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.pos_customers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id         uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  name             text NOT NULL,
  phone            text,
  phone_key        text,                       -- last 9 digits (src/lib/phone-key.ts)
  email            text,
  address          text,
  -- What the customer owes the shop. Changed ONLY inside SQL functions.
  balance          numeric(12,2) NOT NULL DEFAULT 0,
  credit_limit     numeric(12,2),              -- null = no limit
  last_reminded_at timestamptz,
  blink_user_id    uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pos_customers_store_email_key UNIQUE (store_id, email)
);
CREATE INDEX IF NOT EXISTS idx_pos_customers_store ON public.pos_customers(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_customers_phone ON public.pos_customers(store_id, phone_key);
CREATE INDEX IF NOT EXISTS idx_pos_customers_blink_user ON public.pos_customers(blink_user_id);

-- Debt payments / write-offs. Voided (never deleted) so the audit trail stays.
CREATE TABLE IF NOT EXISTS public.pos_payments (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id              uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  customer_id           uuid NOT NULL REFERENCES public.pos_customers(id) ON DELETE CASCADE,
  amount                numeric(12,2) NOT NULL,
  payment_date          timestamptz NOT NULL DEFAULT now(),
  notes                 text,
  staff_id              uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,   -- who took the money
  actor_user_id         uuid REFERENCES public.users(id) ON DELETE SET NULL,
  kind                  pos_payment_kind NOT NULL DEFAULT 'payment',
  voided_at             timestamptz,
  void_reason           text,
  voided_by_staff_id    uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  voided_by_user_id     uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_payments_store ON public.pos_payments(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_payments_customer ON public.pos_payments(customer_id);
CREATE INDEX IF NOT EXISTS idx_pos_payments_store_date ON public.pos_payments(store_id, payment_date DESC);
CREATE INDEX IF NOT EXISTS idx_pos_payments_staff ON public.pos_payments(staff_id);

-- ─── 5. Sales ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.pos_sales (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  staff_id      uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,   -- cashier (null = owner)
  actor_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  -- Short id printed on the receipt, unique per store.
  receipt_no    text NOT NULL DEFAULT upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8)),
  customer_id   uuid REFERENCES public.pos_customers(id) ON DELETE SET NULL,
  total_amount  numeric(12,2) NOT NULL,
  discount      numeric(12,2) NOT NULL DEFAULT 0,
  payment_type  pos_payment_type NOT NULL,
  sale_date     timestamptz NOT NULL DEFAULT now(),
  amount_paid   numeric(12,2) NOT NULL,
  due_date      timestamptz,                  -- unpaid part of a credit sale
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pos_sales_store_receipt_key UNIQUE (store_id, receipt_no)
);
CREATE INDEX IF NOT EXISTS idx_pos_sales_store ON public.pos_sales(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_sales_store_date ON public.pos_sales(store_id, sale_date DESC);
CREATE INDEX IF NOT EXISTS idx_pos_sales_customer ON public.pos_sales(customer_id);
CREATE INDEX IF NOT EXISTS idx_pos_sales_staff ON public.pos_sales(staff_id);

CREATE TABLE IF NOT EXISTS public.pos_sale_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id       uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  sale_id        uuid NOT NULL REFERENCES public.pos_sales(id) ON DELETE CASCADE,
  product_id     uuid REFERENCES public.store_products(id) ON DELETE SET NULL,
  product_title  text NOT NULL,                -- snapshot (the merchant app can delete products)
  quantity       numeric(12,3) NOT NULL,
  price          numeric(12,2) NOT NULL,       -- unit price charged
  discount       numeric(12,2) NOT NULL DEFAULT 0,
  unit_cost      numeric(12,2),                -- cost snapshot at sale time (profit reports)
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_sale_items_store ON public.pos_sale_items(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_sale_items_sale ON public.pos_sale_items(sale_id);
CREATE INDEX IF NOT EXISTS idx_pos_sale_items_product ON public.pos_sale_items(product_id);

-- ─── 6. Suppliers ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.pos_suppliers (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id              uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  name                  text NOT NULL,
  contact_name          text,
  email                 text,
  phone                 text NOT NULL,
  address               text,
  tax_id                text,
  -- What the shop owes the supplier. Changed ONLY inside SQL functions.
  balance               numeric(12,2) NOT NULL DEFAULT 0,
  category              text,
  payment_terms         text,
  delivery_schedule     text,
  communication_channel text,
  status                pos_supplier_status NOT NULL DEFAULT 'active',
  logo_url              text,
  contract_start_date   timestamptz,
  contract_end_date     timestamptz,
  monthly_supply_quota  numeric(12,2),
  quality_rating        integer,
  notes                 text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_suppliers_store ON public.pos_suppliers(store_id);

CREATE TABLE IF NOT EXISTS public.pos_supplier_payments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  supplier_id   uuid NOT NULL REFERENCES public.pos_suppliers(id) ON DELETE CASCADE,
  amount        numeric(12,2) NOT NULL,
  payment_date  timestamptz NOT NULL DEFAULT now(),
  notes         text,
  staff_id      uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_supplier_payments_store ON public.pos_supplier_payments(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_supplier_payments_supplier ON public.pos_supplier_payments(supplier_id);
CREATE INDEX IF NOT EXISTS idx_pos_supplier_payments_date ON public.pos_supplier_payments(store_id, payment_date DESC);

CREATE TABLE IF NOT EXISTS public.pos_supplier_credits (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id        uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  supplier_id     uuid NOT NULL REFERENCES public.pos_suppliers(id) ON DELETE CASCADE,
  amount          numeric(12,2) NOT NULL,
  reason          text NOT NULL,
  adjustment_date timestamptz NOT NULL DEFAULT now(),
  staff_id        uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  actor_user_id   uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_supplier_credits_store ON public.pos_supplier_credits(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_supplier_credits_supplier ON public.pos_supplier_credits(supplier_id);

-- ─── 7. Purchases ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.pos_purchase_orders (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id               uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  supplier_id            uuid NOT NULL REFERENCES public.pos_suppliers(id),
  order_date             timestamptz NOT NULL DEFAULT now(),
  expected_delivery_date timestamptz,
  status                 pos_purchase_order_status NOT NULL DEFAULT 'pending',
  total_cost             numeric(12,2) NOT NULL,
  notes                  text,
  staff_id               uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  actor_user_id          uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_purchase_orders_store ON public.pos_purchase_orders(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_purchase_orders_supplier ON public.pos_purchase_orders(supplier_id);
CREATE INDEX IF NOT EXISTS idx_pos_purchase_orders_date ON public.pos_purchase_orders(store_id, order_date DESC);

CREATE TABLE IF NOT EXISTS public.pos_purchase_order_items (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  purchase_order_id  uuid NOT NULL REFERENCES public.pos_purchase_orders(id) ON DELETE CASCADE,
  product_id         uuid REFERENCES public.store_products(id) ON DELETE SET NULL,
  product_title      text NOT NULL,
  quantity           numeric(12,3) NOT NULL,
  received_quantity  numeric(12,3) NOT NULL DEFAULT 0,
  cost_price         numeric(12,2) NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_po_items_store ON public.pos_purchase_order_items(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_po_items_order ON public.pos_purchase_order_items(purchase_order_id);
CREATE INDEX IF NOT EXISTS idx_pos_po_items_product ON public.pos_purchase_order_items(product_id);

CREATE TABLE IF NOT EXISTS public.pos_direct_purchases (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  vendor_name   text,                          -- Prisma DirectPurchase.storeName (the shop bought from)
  notes         text,
  total_cost    numeric(12,2) NOT NULL,
  purchase_date timestamptz NOT NULL DEFAULT now(),
  staff_id      uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_direct_purchases_store ON public.pos_direct_purchases(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_direct_purchases_date ON public.pos_direct_purchases(store_id, purchase_date DESC);

CREATE TABLE IF NOT EXISTS public.pos_direct_purchase_items (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id            uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  direct_purchase_id  uuid NOT NULL REFERENCES public.pos_direct_purchases(id) ON DELETE CASCADE,
  product_id          uuid REFERENCES public.store_products(id) ON DELETE SET NULL,
  product_title       text NOT NULL,
  quantity            numeric(12,3) NOT NULL,
  cost_price          numeric(12,2) NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_dp_items_store ON public.pos_direct_purchase_items(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_dp_items_purchase ON public.pos_direct_purchase_items(direct_purchase_id);
CREATE INDEX IF NOT EXISTS idx_pos_dp_items_product ON public.pos_direct_purchase_items(product_id);

CREATE TABLE IF NOT EXISTS public.pos_purchase_price_history (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id                uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  product_id              uuid REFERENCES public.store_products(id) ON DELETE SET NULL,
  product_title           text NOT NULL,
  price                   numeric(12,2) NOT NULL,
  purchase_date           timestamptz NOT NULL DEFAULT now(),
  purchase_order_item_id  uuid UNIQUE REFERENCES public.pos_purchase_order_items(id) ON DELETE SET NULL,
  direct_purchase_item_id uuid UNIQUE REFERENCES public.pos_direct_purchase_items(id) ON DELETE SET NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_pph_store ON public.pos_purchase_price_history(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_pph_product ON public.pos_purchase_price_history(product_id, purchase_date DESC);

-- ─── 8. Repairs ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.pos_repair_jobs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id         uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  -- Short per-shop number on the ticket / device label. Never reused within a shop.
  ticket_number    integer NOT NULL,
  customer_name    text NOT NULL,
  customer_phone   text NOT NULL,
  customer_id      uuid REFERENCES public.pos_customers(id) ON DELETE SET NULL,
  device_model     text NOT NULL,
  imei             text,
  reported_problem text NOT NULL,
  notes            text,
  status           text NOT NULL,              -- one of REPAIR_STATUSES (domain code)
  estimated_cost   numeric(12,2),
  final_cost       numeric(12,2),              -- fixed when the device is collected
  box_number       integer,
  device_condition text,
  accessories      text,
  passcode         text,                       -- wiped at collection
  labor_cost       numeric(12,2) NOT NULL DEFAULT 0,
  discount         numeric(12,2) NOT NULL DEFAULT 0,
  ready_at         timestamptz,
  notified_at      timestamptz,
  collected_at     timestamptz,
  credit_amount    numeric(12,2) NOT NULL DEFAULT 0,   -- put on the customer's account at collection
  due_date         timestamptz,
  warranty_days    integer NOT NULL DEFAULT 0,
  warranty_of_id   uuid REFERENCES public.pos_repair_jobs(id) ON DELETE SET NULL,
  -- Net money taken so far (deposits + payments - refunds). Changed ONLY inside SQL functions.
  paid_amount      numeric(12,2) NOT NULL DEFAULT 0,
  staff_id         uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,   -- who opened the ticket
  actor_user_id    uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pos_repair_jobs_store_ticket_key UNIQUE (store_id, ticket_number)
);
CREATE INDEX IF NOT EXISTS idx_pos_repair_jobs_store ON public.pos_repair_jobs(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_repair_jobs_status ON public.pos_repair_jobs(store_id, status);
CREATE INDEX IF NOT EXISTS idx_pos_repair_jobs_customer ON public.pos_repair_jobs(customer_id);
CREATE INDEX IF NOT EXISTS idx_pos_repair_jobs_warranty ON public.pos_repair_jobs(warranty_of_id);

CREATE TABLE IF NOT EXISTS public.pos_repair_status_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  job_id        uuid NOT NULL REFERENCES public.pos_repair_jobs(id) ON DELETE CASCADE,
  status        text NOT NULL,
  note          text,
  by_staff_id   uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_repair_events_store ON public.pos_repair_status_events(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_repair_events_job ON public.pos_repair_status_events(job_id);

-- Parts bought from another shop on a receipt (the shop is a pos_suppliers row).
CREATE TABLE IF NOT EXISTS public.pos_part_purchases (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id       uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  supplier_id    uuid NOT NULL REFERENCES public.pos_suppliers(id),
  receipt_number text,
  purchase_date  timestamptz NOT NULL DEFAULT now(),
  total_amount   numeric(12,2) NOT NULL,
  amount_paid    numeric(12,2) NOT NULL,
  notes          text,
  scan_data      jsonb,                         -- what the receipt scanner read
  staff_id       uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,  -- Prisma createdById
  actor_user_id  uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_part_purchases_store ON public.pos_part_purchases(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_part_purchases_supplier ON public.pos_part_purchases(supplier_id);
CREATE INDEX IF NOT EXISTS idx_pos_part_purchases_date ON public.pos_part_purchases(store_id, purchase_date DESC);

CREATE TABLE IF NOT EXISTS public.pos_part_purchase_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id     uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  purchase_id  uuid NOT NULL REFERENCES public.pos_part_purchases(id) ON DELETE CASCADE,
  description  text NOT NULL,
  quantity     numeric(12,3) NOT NULL,
  unit_cost    numeric(12,2) NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_part_purchase_items_store ON public.pos_part_purchase_items(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_part_purchase_items_purchase ON public.pos_part_purchase_items(purchase_id);

-- The receipt photo, apart from pos_part_purchases so listing never loads the bytes.
CREATE TABLE IF NOT EXISTS public.pos_receipt_images (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id     uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  purchase_id  uuid NOT NULL UNIQUE REFERENCES public.pos_part_purchases(id) ON DELETE CASCADE,
  mime_type    text NOT NULL,
  data         text NOT NULL,                  -- base64, no data: prefix
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_receipt_images_store ON public.pos_receipt_images(store_id);

CREATE TABLE IF NOT EXISTS public.pos_repair_parts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id         uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  job_id           uuid NOT NULL REFERENCES public.pos_repair_jobs(id) ON DELETE CASCADE,
  description      text NOT NULL,
  quantity         numeric(12,3) NOT NULL,
  unit_cost        numeric(12,2) NOT NULL,
  unit_price       numeric(12,2) NOT NULL,
  product_id       uuid REFERENCES public.store_products(id) ON DELETE SET NULL,   -- from inventory (stock decremented)
  purchase_item_id uuid UNIQUE REFERENCES public.pos_part_purchase_items(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_repair_parts_store ON public.pos_repair_parts(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_repair_parts_job ON public.pos_repair_parts(job_id);
CREATE INDEX IF NOT EXISTS idx_pos_repair_parts_product ON public.pos_repair_parts(product_id);

CREATE TABLE IF NOT EXISTS public.pos_repair_payments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  job_id        uuid NOT NULL REFERENCES public.pos_repair_jobs(id),
  kind          pos_repair_payment_kind NOT NULL,
  amount        numeric(12,2) NOT NULL,          -- always positive; a refund is money given back
  method        pos_payment_type NOT NULL,
  staff_id      uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,   -- who took the money
  actor_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_repair_payments_store ON public.pos_repair_payments(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_repair_payments_job ON public.pos_repair_payments(job_id);
CREATE INDEX IF NOT EXISTS idx_pos_repair_payments_date ON public.pos_repair_payments(store_id, created_at DESC);

-- ─── 9. Finance ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.pos_expense_categories (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id   uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pos_expense_categories_store_name_key UNIQUE (store_id, name)
);
CREATE INDEX IF NOT EXISTS idx_pos_expense_categories_store ON public.pos_expense_categories(store_id);

CREATE TABLE IF NOT EXISTS public.pos_expenses (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  category_id   uuid NOT NULL REFERENCES public.pos_expense_categories(id),
  description   text NOT NULL,
  amount        numeric(12,2) NOT NULL,
  expense_date  timestamptz NOT NULL,
  person_name   text,                           -- who took the money out, as typed
  staff_id      uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_expenses_store ON public.pos_expenses(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_expenses_category ON public.pos_expenses(category_id);
CREATE INDEX IF NOT EXISTS idx_pos_expenses_date ON public.pos_expenses(store_id, expense_date DESC);

CREATE TABLE IF NOT EXISTS public.pos_income_categories (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id   uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pos_income_categories_store_name_key UNIQUE (store_id, name)
);
CREATE INDEX IF NOT EXISTS idx_pos_income_categories_store ON public.pos_income_categories(store_id);

CREATE TABLE IF NOT EXISTS public.pos_capital_entries (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id            uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  income_category_id  uuid NOT NULL REFERENCES public.pos_income_categories(id),
  details             text NOT NULL,
  amount              numeric(12,2) NOT NULL,
  entry_date          timestamptz NOT NULL,
  person_name         text,                     -- who put the money in, as typed
  staff_id            uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  actor_user_id       uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_capital_entries_store ON public.pos_capital_entries(store_id);
CREATE INDEX IF NOT EXISTS idx_pos_capital_entries_category ON public.pos_capital_entries(income_category_id);
CREATE INDEX IF NOT EXISTS idx_pos_capital_entries_date ON public.pos_capital_entries(store_id, entry_date DESC);

CREATE TABLE IF NOT EXISTS public.pos_reports (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  title         text NOT NULL,
  content       text NOT NULL,
  staff_id      uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pos_reports_store ON public.pos_reports(store_id, created_at DESC);

-- ─── 10. updated_at triggers + RLS (on, no policies) + revoke ───────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'pos_staff','pos_sessions','pos_handoff_codes','pos_barcodes','pos_customers','pos_payments',
    'pos_sales','pos_sale_items','pos_suppliers','pos_supplier_payments','pos_supplier_credits',
    'pos_purchase_orders','pos_purchase_order_items','pos_direct_purchases','pos_direct_purchase_items',
    'pos_purchase_price_history','pos_repair_jobs','pos_repair_status_events','pos_part_purchases',
    'pos_part_purchase_items','pos_receipt_images','pos_repair_parts','pos_repair_payments',
    'pos_expense_categories','pos_expenses','pos_income_categories','pos_capital_entries','pos_reports'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', t);
    IF t <> 'pos_handoff_codes' THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_updated_at ON public.%I', t, t);
      EXECUTE format('CREATE TRIGGER trg_%s_updated_at BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION update_updated_at()', t, t);
    END IF;
  END LOOP;
END $$;

-- Server-side till lock: while set, a POS token only reaches the lock-screen
-- endpoints (/pos/staff/{pick,unlock,lock}, /pos/me, /pos/auth/logout).
alter table public.pos_sessions add column if not exists locked_at timestamptz;
