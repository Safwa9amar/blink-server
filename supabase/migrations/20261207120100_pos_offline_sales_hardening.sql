-- Blink POS — offline sales hardening (stage 1 review fixes). Additive to 20261207120000_pos_offline_sales.sql,
-- which is already applied and must not change.
--   * pos_sales.sync_flags: the review flags of an offline sale, kept so a retry returns the same issues
--   * pos_complete_sale_offline: stores the flags, returns them again on a duplicate, refuses a quantity that
--     rounds to 0, flags pack contents that no longer exist, 8-hex renumber suffix (full replaced function)
--   * uq_pos_sync_issues_op_kind: a review item is recorded once per (operation, kind)
--   * trg_pos_barcodes_touch_product: a barcode change bumps the product's updated_at so tills pull it

ALTER TABLE public.pos_sales ADD COLUMN IF NOT EXISTS sync_flags jsonb;

-- One review item per (operation, kind): lets the server insert them idempotently before marking an op done.
-- Not partial: PostgREST's on_conflict cannot infer a partial index, and NULL op_ids never collide anyway.
DELETE FROM public.pos_sync_issues a USING public.pos_sync_issues b
 WHERE a.op_id IS NOT NULL AND a.op_id = b.op_id AND a.kind = b.kind
   AND (a.created_at, a.id) > (b.created_at, b.id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_pos_sync_issues_op_kind ON public.pos_sync_issues (op_id, kind);

-- Barcodes live in their own table: tills pull products by updated_at, so touch the product.
-- clock_timestamp(): two changes in one transaction still move the value (store_products' own
-- BEFORE UPDATE trigger may set it back to now(), which is just as good across transactions).
CREATE OR REPLACE FUNCTION public.pos_barcode_touch_product()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    UPDATE store_products SET updated_at = clock_timestamp() WHERE id = OLD.product_id AND store_id = OLD.store_id;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND (TG_OP = 'INSERT' OR NEW.product_id IS DISTINCT FROM OLD.product_id) THEN
    UPDATE store_products SET updated_at = clock_timestamp() WHERE id = NEW.product_id AND store_id = NEW.store_id;
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_pos_barcodes_touch_product ON public.pos_barcodes;
CREATE TRIGGER trg_pos_barcodes_touch_product AFTER INSERT OR UPDATE OR DELETE ON public.pos_barcodes
  FOR EACH ROW EXECUTE FUNCTION public.pos_barcode_touch_product();

CREATE OR REPLACE FUNCTION public.pos_complete_sale_offline(
  p_store_id      uuid,
  p_staff_id      uuid,
  p_actor_user_id uuid,
  p_device_id     uuid,
  p_sale_id       uuid,          -- generated on the till; also the idempotency key
  p_occurred_at   timestamptz,   -- when the sale happened (already corrected for a wrong till clock)
  p_receipt_no    text,          -- printed on the receipt: "<till code>-<counter>"
  p_items         jsonb,         -- [{ product_id, quantity, price, title }
                                 --  | { pack_id, quantity, price, name, items:[{product_id, name, quantity, free_qty}] }]
  p_payment_type  pos_payment_type,
  p_customer_id   uuid DEFAULT NULL,
  p_amount_paid   numeric DEFAULT NULL,
  p_discount      numeric DEFAULT 0,
  p_due_date      timestamptz DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_existing         pos_sales%ROWTYPE;
  v_total            numeric := 0;
  v_discount         numeric;
  v_final            numeric;
  v_paid             numeric;
  v_debt             numeric;
  v_cust_balance     numeric;
  v_cust_limit       numeric;
  v_customer         uuid := NULL;
  v_customer_missing boolean := false;
  v_over_limit       boolean := false;
  v_receipt          text := p_receipt_no;
  v_renumbered       boolean := false;
  v_lines            jsonb;
  v_costs            jsonb;
  v_stock_before     jsonb;
  v_warnings         jsonb;
  v_price_diffs      jsonb;
  v_missing          jsonb;
  v_flags            jsonb;
BEGIN
  -- Already recorded (a push repeated after a lost answer): say so, change nothing.
  SELECT * INTO v_existing FROM pos_sales WHERE id = p_sale_id;
  IF FOUND THEN
    IF v_existing.store_id <> p_store_id THEN
      RAISE EXCEPTION 'POS|sale_id_conflict|This sale id is already used.';
    END IF;
    -- The flags stored with the sale are returned again, so a retry after a lost answer yields the same review items.
    RETURN coalesce(v_existing.sync_flags, '{}'::jsonb)
           || jsonb_build_object('sale_id', v_existing.id, 'receipt_no', v_existing.receipt_no, 'duplicate', true);
  END IF;

  -- Only a malformed operation is refused (our till never sends one).
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'POS|empty_cart|Cart is empty';
  END IF;
  IF p_receipt_no IS NULL OR btrim(p_receipt_no) = '' THEN
    RAISE EXCEPTION 'POS|invalid_line|The sale has no receipt number.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_items) e
    WHERE (e->>'quantity') IS NULL OR (e->>'quantity')::numeric <= 0
       OR round((e->>'quantity')::numeric, 3) <= 0
       OR (e->>'price') IS NULL OR (e->>'price')::numeric < 0
  ) THEN
    RAISE EXCEPTION 'POS|invalid_quantity|Every line needs a quantity above zero and a price.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_items) e
    WHERE (e->>'product_id' IS NULL) = (e->>'pack_id' IS NULL)
  ) THEN
    RAISE EXCEPTION 'POS|invalid_line|Each line needs a product or a pack.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_items) e
    WHERE e->>'pack_id' IS NOT NULL AND (e->>'quantity')::numeric <> trunc((e->>'quantity')::numeric)
  ) THEN
    RAISE EXCEPTION 'POS|invalid_quantity|Packs are sold whole.';
  END IF;

  -- The products of this store the sale touches: loose units + pack contents ((qty + free) x packs).
  -- Rows are locked in id order. A product that no longer exists is simply absent from v_lines.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'product_id', l.id, 'demand', l.demand, 'title', l.title, 'stock', l.stock, 'catalog_price', l.catalog_price
         ) ORDER BY l.id), '[]'::jsonb)
    INTO v_lines
  FROM (
    SELECT sp.id, sp.title, sp.stock, round(coalesce(sp.pos_price, sp.price), 2) AS catalog_price, d.qty AS demand
    FROM store_products sp
    JOIN (
      SELECT u.product_id, sum(u.qty) AS qty
      FROM (
        SELECT (e->>'product_id')::uuid AS product_id, round((e->>'quantity')::numeric, 3) AS qty
          FROM jsonb_array_elements(p_items) e
         WHERE e->>'product_id' IS NOT NULL
        UNION ALL
        SELECT (pi->>'product_id')::uuid,
               ((pi->>'quantity')::numeric + coalesce((pi->>'free_qty')::numeric, 0)) * (e->>'quantity')::numeric
          FROM jsonb_array_elements(p_items) e
          CROSS JOIN LATERAL jsonb_array_elements(coalesce(e->'items', '[]'::jsonb)) pi
         WHERE e->>'pack_id' IS NOT NULL AND pi->>'product_id' IS NOT NULL
      ) u
      GROUP BY u.product_id
    ) d ON d.product_id = sp.id
    WHERE sp.store_id = p_store_id
    ORDER BY sp.id
    FOR UPDATE OF sp
  ) l;

  -- Totals from what the till charged: each line rounded, then summed (same as the online till).
  SELECT coalesce(sum(round(round((e->>'price')::numeric, 2) * round((e->>'quantity')::numeric, 3), 2)), 0)
    INTO v_total
    FROM jsonb_array_elements(p_items) e;

  v_discount := least(round(greatest(coalesce(p_discount, 0), 0), 2), v_total);
  v_final    := round(v_total - v_discount, 2);
  IF p_payment_type = 'credit' THEN
    v_paid := least(round(greatest(coalesce(p_amount_paid, 0), 0), 2), v_final);
  ELSE
    v_paid := v_final;
  END IF;
  v_debt := round(v_final - v_paid, 2);

  -- Credit: the debt goes on the customer when they still exist. Over the limit is a flag, not an error.
  IF p_payment_type = 'credit' THEN
    IF p_customer_id IS NOT NULL THEN
      SELECT balance, credit_limit INTO v_cust_balance, v_cust_limit
        FROM pos_customers WHERE id = p_customer_id AND store_id = p_store_id FOR UPDATE;
      IF FOUND THEN
        v_customer := p_customer_id;
        v_over_limit := v_cust_limit IS NOT NULL AND v_debt > 0
                        AND round(round(v_cust_balance, 2) + v_debt, 2) > round(v_cust_limit, 2);
      ELSE
        v_customer_missing := true;
      END IF;
    ELSE
      v_customer_missing := true;
    END IF;
  END IF;

  -- The printed number is kept. Only if another sale of this store already has it (should not
  -- happen: the till code is unique per store) is a suffix added, so the sale is never lost.
  IF EXISTS (SELECT 1 FROM pos_sales WHERE store_id = p_store_id AND receipt_no = v_receipt) THEN
    v_receipt := v_receipt || '-' || upper(substr(replace(p_sale_id::text, '-', ''), 1, 8));
    v_renumbered := true;
  END IF;

  INSERT INTO pos_sales (id, store_id, staff_id, actor_user_id, customer_id, total_amount, discount,
                         payment_type, amount_paid, due_date, sale_date, receipt_no,
                         device_id, sold_offline, synced_at)
  VALUES (p_sale_id, p_store_id, p_staff_id, p_actor_user_id, v_customer, v_total, v_discount,
          p_payment_type, v_paid, CASE WHEN v_debt > 0 THEN p_due_date ELSE NULL END,
          least(coalesce(p_occurred_at, now()), now()), v_receipt,
          p_device_id, true, now());

  PERFORM pos_stock_ctx(jsonb_build_object('reason', 'sale', 'ref_type', 'sale', 'ref_id', p_sale_id,
                                           'staff', p_staff_id, 'actor', p_actor_user_id));
  UPDATE store_products sp SET stock = round(sp.stock - (x->>'demand')::numeric, 3)
    FROM jsonb_array_elements(v_lines) x
   WHERE sp.id = (x->>'product_id')::uuid AND sp.store_id = p_store_id;
  PERFORM pos_stock_ctx('{}'::jsonb);

  -- What the batches said each product cost (expiry first, then oldest).
  SELECT coalesce(jsonb_object_agg(m.product_id::text, jsonb_build_object(
           'demand', -m.qty_change, 'unknown', m.unknown_cost_qty, 'uncosted', m.uncosted_qty,
           'avg', CASE WHEN (-m.qty_change - m.unknown_cost_qty - m.uncosted_qty) > 0
                       THEN round(m.cost_total / (-m.qty_change - m.unknown_cost_qty - m.uncosted_qty), 2) END,
           'after', m.qty_after, 'title', m.product_title)), '{}'::jsonb)
    INTO v_costs
    FROM pos_stock_movements m WHERE m.ref_type = 'sale' AND m.ref_id = p_sale_id;
  SELECT coalesce(jsonb_agg(jsonb_build_object('product_id', t.k, 'title', t.v->>'title', 'stock_after', (t.v->>'after')::numeric)), '[]'::jsonb)
    INTO v_warnings FROM jsonb_each(v_costs) AS t(k, v) WHERE (t.v->>'after')::numeric < 0;

  -- Product lines, one per till line. A deleted product keeps its title and has no cost.
  INSERT INTO pos_sale_items (store_id, sale_id, product_id, product_title, quantity, price, discount,
                              unit_cost, uncosted_qty, unknown_cost_qty)
  SELECT p_store_id, p_sale_id, (v.x->>'product_id')::uuid,
         coalesce(nullif(btrim(e->>'title'), ''), v.x->>'title', 'Deleted product'),
         round((e->>'quantity')::numeric, 3), round((e->>'price')::numeric, 2), 0,
         (cc.c->>'avg')::numeric,
         CASE WHEN v.x IS NULL THEN round((e->>'quantity')::numeric, 3)
              ELSE coalesce(round((cc.c->>'uncosted')::numeric * round((e->>'quantity')::numeric, 3) / nullif((cc.c->>'demand')::numeric, 0), 3), 0) END,
         CASE WHEN v.x IS NULL THEN 0
              ELSE coalesce(round((cc.c->>'unknown')::numeric * round((e->>'quantity')::numeric, 3) / nullif((cc.c->>'demand')::numeric, 0), 3), 0) END
    FROM jsonb_array_elements(p_items) e
    LEFT JOIN LATERAL (SELECT x FROM jsonb_array_elements(v_lines) x WHERE x->>'product_id' = e->>'product_id' LIMIT 1) v ON true
    CROSS JOIN LATERAL (SELECT v_costs -> (e->>'product_id') AS c) cc
   WHERE e->>'product_id' IS NOT NULL;

  -- Pack lines from the till's snapshot of the pack. pack_id is kept only while the pack exists.
  INSERT INTO pos_sale_items (store_id, sale_id, product_id, pack_id, product_title, quantity, price, discount,
                              unit_cost, unknown_cost_qty, pack_items)
  SELECT p_store_id, p_sale_id, NULL,
         (SELECT sp.id FROM store_packs sp WHERE sp.id = (e->>'pack_id')::uuid AND sp.store_id = p_store_id),
         coalesce(nullif(btrim(e->>'name'), ''), 'Pack'),
         (e->>'quantity')::numeric, round((e->>'price')::numeric, 2), 0,
         (SELECT round(coalesce(sum(((pi->>'quantity')::numeric + coalesce((pi->>'free_qty')::numeric, 0))
                           * coalesce((v_costs -> (pi->>'product_id') ->> 'avg')::numeric, 0)), 0), 2)
            FROM jsonb_array_elements(coalesce(e->'items', '[]'::jsonb)) pi),
         CASE WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(e->'items', '[]'::jsonb)) pi
                            WHERE coalesce((v_costs -> (pi->>'product_id') ->> 'unknown')::numeric, 0)
                                + coalesce((v_costs -> (pi->>'product_id') ->> 'uncosted')::numeric, 0) > 0
                               OR (v_costs -> (pi->>'product_id')) IS NULL)
              THEN (e->>'quantity')::numeric ELSE 0 END,
         coalesce((SELECT jsonb_agg(jsonb_build_object(
                     'product_id', pi->>'product_id', 'name', pi->>'name', 'quantity', (pi->>'quantity')::numeric,
                     'free_qty', coalesce((pi->>'free_qty')::numeric, 0),
                     'unit_cost', coalesce((v_costs -> (pi->>'product_id') ->> 'avg')::numeric, 0)))
                     FROM jsonb_array_elements(coalesce(e->'items', '[]'::jsonb)) pi), '[]'::jsonb)
    FROM jsonb_array_elements(p_items) e
   WHERE e->>'pack_id' IS NOT NULL;

  IF v_customer IS NOT NULL AND v_debt > 0 THEN
    UPDATE pos_customers SET balance = round(balance + v_debt, 2) WHERE id = v_customer;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object('product_id', x->>'product_id', 'before', (x->>'stock')::numeric)), '[]'::jsonb)
    INTO v_stock_before FROM jsonb_array_elements(v_lines) x;

  -- Flags for the owner's review list.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'product_id', e->>'product_id', 'title', coalesce(nullif(btrim(e->>'title'), ''), v.x->>'title'),
           'charged', round((e->>'price')::numeric, 2), 'catalog', (v.x->>'catalog_price')::numeric,
           'quantity', round((e->>'quantity')::numeric, 3))), '[]'::jsonb)
    INTO v_price_diffs
    FROM jsonb_array_elements(p_items) e
    JOIN LATERAL (SELECT x FROM jsonb_array_elements(v_lines) x WHERE x->>'product_id' = e->>'product_id' LIMIT 1) v ON true
   WHERE e->>'product_id' IS NOT NULL
     AND round((e->>'price')::numeric, 2) <> (v.x->>'catalog_price')::numeric;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'title', coalesce(nullif(btrim(e->>'title'), ''), 'Deleted product'),
           'quantity', round((e->>'quantity')::numeric, 3), 'price', round((e->>'price')::numeric, 2))), '[]'::jsonb)
    INTO v_missing
    FROM jsonb_array_elements(p_items) e
   WHERE e->>'product_id' IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_lines) x WHERE x->>'product_id' = e->>'product_id');

  -- Pack contents that no longer exist (deleted, or not of this store) were not taken from stock: flag them too.
  v_missing := v_missing || coalesce((
    SELECT jsonb_agg(jsonb_build_object(
             'title', coalesce(nullif(btrim(e->>'name'), ''), 'Pack') || ': ' || coalesce(nullif(btrim(pi->>'name'), ''), 'Deleted product'),
             'quantity', round(((pi->>'quantity')::numeric + coalesce((pi->>'free_qty')::numeric, 0)) * (e->>'quantity')::numeric, 3),
             'price', 0))
      FROM jsonb_array_elements(p_items) e
      CROSS JOIN LATERAL jsonb_array_elements(coalesce(e->'items', '[]'::jsonb)) pi
     WHERE e->>'pack_id' IS NOT NULL AND pi->>'product_id' IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_lines) x WHERE x->>'product_id' = pi->>'product_id')
  ), '[]'::jsonb);

  v_flags := jsonb_build_object(
    'total_amount', v_total, 'discount', v_discount, 'final_amount', v_final,
    'amount_paid', v_paid, 'debt', v_debt,
    'warnings', v_warnings, 'price_diffs', v_price_diffs, 'missing_products', v_missing,
    'over_limit', v_over_limit,
    'balance_after', CASE WHEN v_customer IS NOT NULL THEN round(round(v_cust_balance, 2) + v_debt, 2) END,
    'credit_limit', v_cust_limit,
    'customer_missing', v_customer_missing, 'renumbered', v_renumbered);
  UPDATE pos_sales SET sync_flags = v_flags WHERE id = p_sale_id;

  RETURN v_flags || jsonb_build_object('sale_id', p_sale_id, 'receipt_no', v_receipt, 'duplicate', false, 'stock_before', v_stock_before);
END $$;

REVOKE EXECUTE ON FUNCTION public.pos_complete_sale_offline(uuid, uuid, uuid, uuid, uuid, timestamptz, text, jsonb, pos_payment_type, uuid, numeric, numeric, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_complete_sale_offline(uuid, uuid, uuid, uuid, uuid, timestamptz, text, jsonb, pos_payment_type, uuid, numeric, numeric, timestamptz)
  TO service_role;

NOTIFY pgrst, 'reload schema';
