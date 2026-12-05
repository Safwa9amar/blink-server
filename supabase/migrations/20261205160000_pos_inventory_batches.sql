-- Blink POS inventory stage A (spec safwanPos/docs/superpowers/specs/2026-12-05-pos-inventory-stage-a-design.md).
-- Every arrival is a batch with its own buy price; every stock change is a movement.
-- A row trigger on store_products.stock does the batch work for EVERY writer (POS SQL
-- functions, merchant app, online orders). Writers describe the change through
-- transaction-local settings: SELECT pos_stock_ctx('{"reason":"sale","ref_type":"sale",...}').
-- Without context a change is 'app_edit' (or 'opening' for a new product).

-- ─── Tables ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.pos_stock_batches (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  product_id    uuid NOT NULL REFERENCES public.store_products(id) ON DELETE CASCADE,
  received_qty  numeric(12,3) NOT NULL CHECK (received_qty > 0),
  remaining_qty numeric(12,3) NOT NULL CHECK (remaining_qty >= 0),
  covered_qty   numeric(12,3) NOT NULL DEFAULT 0,   -- units that went to cover earlier oversold units
  unit_cost     numeric(12,2) CHECK (unit_cost IS NULL OR unit_cost > 0),  -- null = buy price unknown
  expiry_date   date,
  source        text NOT NULL CHECK (source IN ('opening','purchase_order','direct_purchase','adjustment','import','return','backfill')),
  source_id     uuid,
  supplier_id   uuid REFERENCES public.pos_suppliers(id) ON DELETE SET NULL,
  received_at   timestamptz NOT NULL DEFAULT clock_timestamp(),  -- strictly ordered, even within one transaction
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (remaining_qty <= received_qty)
);
CREATE INDEX IF NOT EXISTS idx_pos_stock_batches_open
  ON public.pos_stock_batches (product_id, expiry_date NULLS LAST, received_at, id) WHERE remaining_qty > 0;
CREATE INDEX IF NOT EXISTS idx_pos_stock_batches_store_expiry ON public.pos_stock_batches (store_id, expiry_date) WHERE remaining_qty > 0;
CREATE INDEX IF NOT EXISTS idx_pos_stock_batches_source ON public.pos_stock_batches (source, source_id);

CREATE TABLE IF NOT EXISTS public.pos_stock_movements (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id         uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  product_id       uuid REFERENCES public.store_products(id) ON DELETE SET NULL,
  product_title    text,
  qty_change       numeric(12,3) NOT NULL CHECK (qty_change <> 0),
  qty_before       numeric(12,3) NOT NULL,
  qty_after        numeric(12,3) NOT NULL,
  reason           text NOT NULL CHECK (reason IN (
                     'sale','sale_cancel','online_order','online_order_cancel',
                     'purchase_receive','direct_purchase','direct_purchase_reverse',
                     'repair_part','repair_part_return','adjustment_in','adjustment_out',
                     'import','opening','app_edit','backup_restore')),
  sub_reason       text CHECK (sub_reason IS NULL OR sub_reason IN (
                     'damaged','lost','expired','theft','own_use','found','customer_return','correction','opening')),
  ref_type         text,
  ref_id           uuid,
  batches          jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{batch_id, qty, unit_cost}] taken (out) or filled (in)
  uncosted_qty     numeric(12,3) NOT NULL DEFAULT 0,      -- out: units with no batch behind them (stock went negative)
  uncosted_open    numeric(12,3) NOT NULL DEFAULT 0,      -- of those, not yet covered by a later arrival
  covered_cost     numeric(14,2) NOT NULL DEFAULT 0,      -- cost of the later arrivals that covered them
  unknown_cost_qty numeric(12,3) NOT NULL DEFAULT 0,      -- units taken from batches whose buy price is unknown
  cost_total       numeric(14,2) NOT NULL DEFAULT 0,      -- Σ qty × unit_cost over batches with a known cost
  reversed_at      timestamptz,                           -- out reversed by a later in (cancel / return)
  note             text,
  staff_id         uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  actor_user_id    uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_pos_stock_movements_product ON public.pos_stock_movements (product_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pos_stock_movements_store ON public.pos_stock_movements (store_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pos_stock_movements_ref ON public.pos_stock_movements (ref_type, ref_id);
CREATE INDEX IF NOT EXISTS idx_pos_stock_movements_open ON public.pos_stock_movements (product_id, created_at) WHERE uncosted_open > 0;

ALTER TABLE public.pos_stock_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_stock_movements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pos_stock_batches, public.pos_stock_movements FROM anon, authenticated;

-- Sale lines: which units had no known buy price. cost_known follows.
ALTER TABLE public.pos_sale_items
  ADD COLUMN IF NOT EXISTS uncosted_qty numeric(12,3) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS unknown_cost_qty numeric(12,3) NOT NULL DEFAULT 0;
-- Old lines without a cost are unknown.
UPDATE public.pos_sale_items SET unknown_cost_qty = quantity WHERE unit_cost IS NULL AND unknown_cost_qty = 0;
ALTER TABLE public.pos_sale_items
  ADD COLUMN IF NOT EXISTS cost_known boolean GENERATED ALWAYS AS (uncosted_qty = 0 AND unknown_cost_qty = 0) STORED;

-- ─── Context (transaction-local settings) ────────────────────────────
CREATE OR REPLACE FUNCTION public.pos_stock_ctx(p jsonb) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE k text;
BEGIN
  FOREACH k IN ARRAY ARRAY['reason','sub_reason','ref_type','ref_id','unit_cost','expiry','source','source_id',
                           'supplier','staff','actor','note','take_source_id'] LOOP
    PERFORM set_config('blink.stock_' || k, coalesce(p->>k, ''), true);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.pos_stock_ctx_get(k text) RETURNS text
LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT nullif(current_setting('blink.stock_' || k, true), '')
$$;

-- ─── Back-fill a sale line's cost once its units get one ─────────────
-- p_from 'uncosted' = units sold with no batch (covered by a later arrival);
-- 'unknown' = units from a batch whose buy price was set afterwards. Loose
-- product lines only (pack lines keep their snapshot).
CREATE OR REPLACE FUNCTION public.pos_sale_item_add_cost(
  p_sale uuid, p_product uuid, p_qty numeric, p_cost numeric, p_from text
) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE it record; q numeric; costed numeric;
BEGIN
  SELECT * INTO it FROM pos_sale_items
   WHERE sale_id = p_sale AND product_id = p_product AND pack_id IS NULL
     AND (CASE WHEN p_from = 'uncosted' THEN uncosted_qty ELSE unknown_cost_qty END) > 0
   ORDER BY id LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  q := least(p_qty, CASE WHEN p_from = 'uncosted' THEN it.uncosted_qty ELSE it.unknown_cost_qty END);
  costed := it.quantity - it.uncosted_qty - it.unknown_cost_qty;
  IF p_cost IS NULL THEN
    -- covered by an arrival of unknown cost: still unknown
    IF p_from = 'uncosted' THEN
      UPDATE pos_sale_items SET uncosted_qty = round(uncosted_qty - q, 3), unknown_cost_qty = round(unknown_cost_qty + q, 3)
       WHERE id = it.id;
    END IF;
    RETURN;
  END IF;
  UPDATE pos_sale_items SET
    uncosted_qty     = CASE WHEN p_from = 'uncosted' THEN round(uncosted_qty - q, 3) ELSE uncosted_qty END,
    unknown_cost_qty = CASE WHEN p_from = 'unknown'  THEN round(unknown_cost_qty - q, 3) ELSE unknown_cost_qty END,
    unit_cost        = round((coalesce(unit_cost, 0) * costed + p_cost * q) / nullif(costed + q, 0), 2)
   WHERE id = it.id;
END $$;

-- ─── The trigger: batches + movement for every stock change ──────────
CREATE OR REPLACE FUNCTION public.pos_stock_track() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_old      numeric := CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE coalesce(OLD.stock, 0) END;
  v_new      numeric := coalesce(NEW.stock, 0);
  v_delta    numeric := round(v_new - v_old, 3);
  v_reason   text := coalesce(pos_stock_ctx_get('reason'), CASE WHEN TG_OP = 'INSERT' THEN 'opening' ELSE 'app_edit' END);
  v_ref_type text := pos_stock_ctx_get('ref_type');
  v_ref_id   uuid := pos_stock_ctx_get('ref_id')::uuid;
  v_cost     numeric := coalesce(nullif(pos_stock_ctx_get('unit_cost')::numeric, 0), nullif(NEW.cost_price, 0));
  v_expiry   date := coalesce(pos_stock_ctx_get('expiry')::date, CASE WHEN TG_OP = 'INSERT' THEN NEW.expiry_date END);
  v_source   text := coalesce(pos_stock_ctx_get('source'), CASE WHEN TG_OP = 'INSERT' THEN 'opening' ELSE 'adjustment' END);
  v_take_src uuid := pos_stock_ctx_get('take_source_id')::uuid;
  v_batches  jsonb := '[]'::jsonb;
  v_known_cost numeric := 0;
  v_unknown  numeric := 0;
  v_uncosted numeric := 0;
  v_left     numeric;
  v_need     numeric;
  v_take     numeric;
  v_owed     numeric;
  v_cover    numeric;
  v_c        numeric;
  v_covered  numeric;
  v_bid      uuid;
  v_mv       uuid;
  b record; m record; e jsonb;
BEGIN
  IF v_delta = 0 THEN RETURN NULL; END IF;

  IF v_delta > 0 THEN
    v_left := v_delta;
    -- 1. A reversal (sale cancel, part returned…): put the units back exactly where
    --    an earlier decrease with the same reference took them.
    IF v_ref_id IS NOT NULL THEN
      FOR m IN SELECT * FROM pos_stock_movements
                WHERE product_id = NEW.id AND ref_type = v_ref_type AND ref_id = v_ref_id
                  AND qty_change < 0 AND reversed_at IS NULL
                ORDER BY created_at FOR UPDATE LOOP
        EXIT WHEN v_left < -m.qty_change;
        FOR e IN SELECT * FROM jsonb_array_elements(m.batches) LOOP
          v_bid := NULL;
          UPDATE pos_stock_batches SET remaining_qty = round(remaining_qty + (e->>'qty')::numeric, 3)
           WHERE id = (e->>'batch_id')::uuid RETURNING id INTO v_bid;
          IF v_bid IS NULL THEN  -- the batch is gone: recreate it at the same cost
            INSERT INTO pos_stock_batches (store_id, product_id, received_qty, remaining_qty, unit_cost, source, source_id)
            VALUES (NEW.store_id, NEW.id, (e->>'qty')::numeric, (e->>'qty')::numeric, (e->>'unit_cost')::numeric, 'return', v_ref_id)
            RETURNING id INTO v_bid;
          END IF;
          v_batches := v_batches || jsonb_build_object('batch_id', v_bid, 'qty', (e->>'qty')::numeric, 'unit_cost', e->'unit_cost');
          IF e->>'unit_cost' IS NULL THEN v_unknown := v_unknown + (e->>'qty')::numeric;
          ELSE v_known_cost := v_known_cost + (e->>'qty')::numeric * (e->>'unit_cost')::numeric; END IF;
        END LOOP;
        -- Oversold units later covered by an arrival come back as a batch at that arrival's cost.
        v_covered := m.uncosted_qty - m.uncosted_open;
        IF v_covered > 0 THEN
          INSERT INTO pos_stock_batches (store_id, product_id, received_qty, remaining_qty, unit_cost, source, source_id)
          VALUES (NEW.store_id, NEW.id, v_covered, v_covered,
                  CASE WHEN m.covered_cost > 0 THEN round(m.covered_cost / v_covered, 2) END, 'return', v_ref_id)
          RETURNING id INTO v_bid;
          v_batches := v_batches || jsonb_build_object('batch_id', v_bid, 'qty', v_covered,
                         'unit_cost', CASE WHEN m.covered_cost > 0 THEN round(m.covered_cost / v_covered, 2) END);
          v_known_cost := v_known_cost + m.covered_cost;
        END IF;
        -- Still-open oversold units never had a batch: they just shrink what is owed.
        UPDATE pos_stock_movements SET reversed_at = now(), uncosted_open = 0 WHERE id = m.id;
        v_left := round(v_left - (-m.qty_change), 3);
      END LOOP;
    END IF;

    -- 2. Anything else is an arrival: cover oversold units first, the rest is a batch.
    IF v_left > 0 THEN
      v_owed  := greatest(-(v_old + (v_delta - v_left)), 0);
      v_cover := least(v_owed, v_left);
      v_c := v_cover;
      FOR m IN SELECT id, ref_type, ref_id, uncosted_open FROM pos_stock_movements
                WHERE product_id = NEW.id AND uncosted_open > 0 AND reversed_at IS NULL
                ORDER BY created_at, id FOR UPDATE LOOP
        EXIT WHEN v_c <= 0;
        v_take := least(m.uncosted_open, v_c);
        UPDATE pos_stock_movements SET uncosted_open = round(uncosted_open - v_take, 3),
               covered_cost = round(covered_cost + coalesce(v_cost, 0) * v_take, 2)
         WHERE id = m.id;
        IF m.ref_type = 'sale' THEN PERFORM pos_sale_item_add_cost(m.ref_id, NEW.id, v_take, v_cost, 'uncosted'); END IF;
        v_c := round(v_c - v_take, 3);
      END LOOP;
      INSERT INTO pos_stock_batches (store_id, product_id, received_qty, remaining_qty, covered_qty, unit_cost,
                                     expiry_date, source, source_id, supplier_id)
      VALUES (NEW.store_id, NEW.id, v_left, round(v_left - v_cover, 3), v_cover, round(v_cost, 2),
              v_expiry, v_source, pos_stock_ctx_get('source_id')::uuid, pos_stock_ctx_get('supplier')::uuid)
      RETURNING id INTO v_bid;
      v_batches := v_batches || jsonb_build_object('batch_id', v_bid, 'qty', v_left, 'unit_cost', round(v_cost, 2));
      IF v_cost IS NULL THEN v_unknown := v_unknown + v_left; ELSE v_known_cost := v_known_cost + v_left * v_cost; END IF;
    END IF;
  ELSE
    -- Out: a purchase reversal takes its own batches first; otherwise earliest expiry, then oldest.
    v_need := -v_delta;
    FOR b IN SELECT id, remaining_qty, unit_cost FROM pos_stock_batches
              WHERE product_id = NEW.id AND remaining_qty > 0
              ORDER BY CASE WHEN v_take_src IS NOT NULL AND source_id = v_take_src THEN 0 ELSE 1 END,
                       expiry_date NULLS LAST, received_at, id
              FOR UPDATE LOOP
      EXIT WHEN v_need <= 0;
      v_take := least(b.remaining_qty, v_need);
      UPDATE pos_stock_batches SET remaining_qty = round(remaining_qty - v_take, 3) WHERE id = b.id;
      v_batches := v_batches || jsonb_build_object('batch_id', b.id, 'qty', v_take, 'unit_cost', b.unit_cost);
      IF b.unit_cost IS NULL THEN v_unknown := v_unknown + v_take; ELSE v_known_cost := v_known_cost + v_take * b.unit_cost; END IF;
      v_need := round(v_need - v_take, 3);
    END LOOP;
    v_uncosted := greatest(v_need, 0);  -- sold past zero: nothing to take, costed later
  END IF;

  INSERT INTO pos_stock_movements (store_id, product_id, product_title, qty_change, qty_before, qty_after, reason, sub_reason,
                                   ref_type, ref_id, batches, uncosted_qty, uncosted_open, unknown_cost_qty, cost_total,
                                   note, staff_id, actor_user_id)
  VALUES (NEW.store_id, NEW.id, NEW.title, v_delta, v_old, v_new, v_reason, pos_stock_ctx_get('sub_reason'),
          v_ref_type, v_ref_id, v_batches, v_uncosted, v_uncosted, v_unknown, round(v_known_cost, 2),
          pos_stock_ctx_get('note'), pos_stock_ctx_get('staff')::uuid, pos_stock_ctx_get('actor')::uuid)
  RETURNING id INTO v_mv;
  PERFORM set_config('blink.stock_last_movement', v_mv::text, true);
  RETURN NULL;
END $$;

-- ─── One stock change from TypeScript (adjust, online order, opening) ─
-- Locks the product, applies the context, moves stock by p_delta, returns the movement.
CREATE OR REPLACE FUNCTION public.pos_stock_change(p_store uuid, p_product uuid, p_delta numeric, p_ctx jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE v_mv jsonb;
BEGIN
  IF p_delta IS NULL OR round(p_delta, 3) = 0 THEN RAISE EXCEPTION 'POS|invalid_quantity|Quantity must not be zero.'; END IF;
  PERFORM 1 FROM store_products WHERE id = p_product AND store_id = p_store FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS|product_not_found|Product not found.'; END IF;
  PERFORM pos_stock_ctx(coalesce(p_ctx, '{}'::jsonb));
  UPDATE store_products SET stock = round(stock + p_delta, 3) WHERE id = p_product;
  PERFORM pos_stock_ctx('{}'::jsonb);
  SELECT to_jsonb(m) INTO v_mv FROM pos_stock_movements m WHERE id = current_setting('blink.stock_last_movement')::uuid;
  RETURN v_mv;
END $$;

-- ─── Set the buy price of a batch whose price was unknown ────────────
-- Sales that already took units from it get that cost back-filled.
CREATE OR REPLACE FUNCTION public.pos_stock_batch_set_cost(p_store uuid, p_batch uuid, p_cost numeric)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE b record; m record; e jsonb; q numeric;
BEGIN
  IF p_cost IS NULL OR p_cost <= 0 THEN RAISE EXCEPTION 'POS|invalid_cost|The buy price must be greater than zero.'; END IF;
  SELECT * INTO b FROM pos_stock_batches WHERE id = p_batch AND store_id = p_store FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS|not_found|Batch not found.'; END IF;
  IF b.unit_cost IS NOT NULL THEN RAISE EXCEPTION 'POS|cost_already_set|This batch already has a buy price.'; END IF;
  UPDATE pos_stock_batches SET unit_cost = round(p_cost, 2) WHERE id = b.id;
  FOR m IN SELECT * FROM pos_stock_movements
            WHERE product_id = b.product_id AND qty_change < 0 AND reversed_at IS NULL
              AND batches @> jsonb_build_array(jsonb_build_object('batch_id', b.id)) FOR UPDATE LOOP
    q := 0;
    FOR e IN SELECT * FROM jsonb_array_elements(m.batches) WHERE value->>'batch_id' = b.id::text LOOP
      q := q + (e->>'qty')::numeric;
    END LOOP;
    UPDATE pos_stock_movements SET
      unknown_cost_qty = greatest(round(unknown_cost_qty - q, 3), 0),
      cost_total = round(cost_total + q * p_cost, 2),
      batches = (SELECT jsonb_agg(CASE WHEN x->>'batch_id' = b.id::text THEN x || jsonb_build_object('unit_cost', round(p_cost, 2)) ELSE x END)
                   FROM jsonb_array_elements(m.batches) x)
     WHERE id = m.id;
    IF m.ref_type = 'sale' THEN PERFORM pos_sale_item_add_cost(m.ref_id, b.product_id, q, round(p_cost, 2), 'unknown'); END IF;
  END LOOP;
  RETURN jsonb_build_object('batch_id', b.id, 'unit_cost', round(p_cost, 2));
END $$;

-- ─── Cost summary per product (avg of what is on the shelf) ──────────
CREATE OR REPLACE FUNCTION public.pos_product_cost_summary(p_store uuid, p_ids uuid[])
RETURNS TABLE (product_id uuid, avg_cost numeric, value_at_cost numeric, known_qty numeric, unknown_qty numeric, next_expiry date)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  SELECT b.product_id,
         round(sum(b.remaining_qty * b.unit_cost) FILTER (WHERE b.unit_cost IS NOT NULL)
               / nullif(sum(b.remaining_qty) FILTER (WHERE b.unit_cost IS NOT NULL), 0), 2),
         round(coalesce(sum(b.remaining_qty * b.unit_cost) FILTER (WHERE b.unit_cost IS NOT NULL), 0), 2),
         coalesce(sum(b.remaining_qty) FILTER (WHERE b.unit_cost IS NOT NULL), 0),
         coalesce(sum(b.remaining_qty) FILTER (WHERE b.unit_cost IS NULL), 0),
         min(b.expiry_date)
    FROM pos_stock_batches b
   WHERE b.store_id = p_store AND b.remaining_qty > 0 AND (p_ids IS NULL OR b.product_id = ANY(p_ids))
   GROUP BY b.product_id
$$;

-- ─── Backfill: today's stock becomes one opening batch per product ───
INSERT INTO public.pos_stock_batches (store_id, product_id, received_qty, remaining_qty, unit_cost, expiry_date, source, received_at)
SELECT sp.store_id, sp.id, sp.stock, sp.stock, nullif(round(sp.cost_price, 2), 0), sp.expiry_date, 'backfill', now()
  FROM public.store_products sp
 WHERE sp.stock > 0
   AND NOT EXISTS (SELECT 1 FROM public.pos_stock_batches x WHERE x.product_id = sp.id);
INSERT INTO public.pos_stock_movements (store_id, product_id, product_title, qty_change, qty_before, qty_after, reason, sub_reason,
                                        batches, unknown_cost_qty, cost_total, note)
SELECT b.store_id, b.product_id, sp.title, b.received_qty, 0, b.received_qty, 'opening', 'opening',
       jsonb_build_array(jsonb_build_object('batch_id', b.id, 'qty', b.received_qty, 'unit_cost', b.unit_cost)),
       CASE WHEN b.unit_cost IS NULL THEN b.received_qty ELSE 0 END,
       coalesce(round(b.received_qty * b.unit_cost, 2), 0), 'Stock when stock history started'
  FROM public.pos_stock_batches b JOIN public.store_products sp ON sp.id = b.product_id
 WHERE b.source = 'backfill';

-- ─── Triggers (after the backfill so it is not double-counted) ───────
DROP TRIGGER IF EXISTS store_products_stock_track_ins ON public.store_products;
CREATE TRIGGER store_products_stock_track_ins AFTER INSERT ON public.store_products
  FOR EACH ROW WHEN (NEW.stock IS NOT NULL AND NEW.stock <> 0) EXECUTE FUNCTION public.pos_stock_track();
DROP TRIGGER IF EXISTS store_products_stock_track_upd ON public.store_products;
CREATE TRIGGER store_products_stock_track_upd AFTER UPDATE OF stock ON public.store_products
  FOR EACH ROW WHEN (NEW.stock IS DISTINCT FROM OLD.stock) EXECUTE FUNCTION public.pos_stock_track();

-- ─── Grants ──────────────────────────────────────────────────────────
REVOKE EXECUTE ON FUNCTION public.pos_stock_ctx(jsonb), public.pos_stock_ctx_get(text),
  public.pos_sale_item_add_cost(uuid, uuid, numeric, numeric, text), public.pos_stock_track(),
  public.pos_stock_change(uuid, uuid, numeric, jsonb), public.pos_stock_batch_set_cost(uuid, uuid, numeric),
  public.pos_product_cost_summary(uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_stock_ctx(jsonb), public.pos_stock_ctx_get(text),
  public.pos_sale_item_add_cost(uuid, uuid, numeric, numeric, text),
  public.pos_stock_change(uuid, uuid, numeric, jsonb), public.pos_stock_batch_set_cost(uuid, uuid, numeric),
  public.pos_product_cost_summary(uuid, uuid[]) TO service_role;

NOTIFY pgrst, 'reload schema';
