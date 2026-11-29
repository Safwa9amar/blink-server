-- Blink POS — sell customer packs at the till. Idempotent.
--
-- A pack is rung up as ONE sale line at its pack price. The route prices it with
-- src/lib/pack-pricing.ts (the same code online orders use, so till price ==
-- online price) and hands the priced packs to pos_complete_sale in `p_packs`;
-- the function re-checks that every pack is an ACTIVE pack of this store. Each
-- pack sold takes (quantity + free units) x packs from every content product,
-- combined with loose lines of the same product in ONE stock check, under row
-- locks. `pos_sale_items.pack_items` snapshots the contents (per ONE pack) so
-- deleting a sale restores stock even if the pack was edited/deleted since.
--
-- Money: line total = pack price x packs; unit_cost = Σ cost x (qty + free)
-- of one pack, so profit (pos_stats: (price - unit_cost) x quantity) stays right.
-- Sellable packs: status = 'active', every content product visible online
-- (online rule). Pack price uses store_products.price (online), not pos_price.
--
-- New error codes: pack_not_found, invalid_line.

ALTER TABLE public.pos_sale_items
  ADD COLUMN IF NOT EXISTS pack_id    uuid REFERENCES public.store_packs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS pack_items jsonb;  -- [{product_id, name, quantity, free_qty, unit_cost}] per ONE pack
CREATE INDEX IF NOT EXISTS idx_pos_sale_items_pack ON public.pos_sale_items(pack_id);

DROP FUNCTION IF EXISTS public.pos_complete_sale(uuid, uuid, uuid, jsonb, pos_payment_type, uuid, numeric, numeric, timestamptz);

CREATE OR REPLACE FUNCTION public.pos_complete_sale(
  p_store_id      uuid,
  p_staff_id      uuid,
  p_actor_user_id uuid,
  p_items         jsonb,            -- [{ "product_id": uuid, "quantity": n } | { "pack_id": uuid, "quantity": int }]
  p_payment_type  pos_payment_type,
  p_customer_id   uuid DEFAULT NULL,
  p_amount_paid   numeric DEFAULT NULL,
  p_discount      numeric DEFAULT 0,
  p_due_date      timestamptz DEFAULT NULL,
  p_packs         jsonb DEFAULT NULL  -- server-priced packs: [{ pack_id, name, price, items:[{product_id, name, quantity, free_qty}] }]
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  r              record;
  v_total        numeric := 0;
  v_discount     numeric;
  v_final        numeric;
  v_paid         numeric;
  v_debt         numeric;
  v_cust_balance numeric;
  v_cust_limit   numeric;
  v_sale_id      uuid;
  v_receipt      text;
  v_lines        jsonb;
  v_pack_lines   jsonb := '[]'::jsonb;
  v_stock_before jsonb;
  v_n_ids        int;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'POS|empty_cart|Cart is empty';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_items) e
    WHERE (e->>'quantity') IS NULL OR (e->>'quantity')::numeric <= 0
  ) THEN
    RAISE EXCEPTION 'POS|invalid_quantity|Quantity must be greater than zero';
  END IF;

  -- A line is a product XOR a pack; packs are sold whole.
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

  -- Every pack line must be a priced pack of this store that is still active.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_items) e WHERE e->>'pack_id' IS NOT NULL) THEN
    IF p_packs IS NULL OR jsonb_typeof(p_packs) <> 'array' OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_items) e
      WHERE e->>'pack_id' IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_packs) pk WHERE pk->>'pack_id' = e->>'pack_id')
    ) OR (
      SELECT count(*) FROM public.store_packs sp
      WHERE sp.store_id = p_store_id AND sp.status = 'active'
        AND sp.id IN (SELECT (e->>'pack_id')::uuid FROM jsonb_array_elements(p_items) e WHERE e->>'pack_id' IS NOT NULL)
    ) <> (SELECT count(DISTINCT e->>'pack_id') FROM jsonb_array_elements(p_items) e WHERE e->>'pack_id' IS NOT NULL) THEN
      RAISE EXCEPTION 'POS|pack_not_found|One or more packs in the cart are no longer available.';
    END IF;
  END IF;

  -- Duplicate lines are merged so the stock guard sees the true demand per
  -- product: loose units + pack contents ((qty + free) x packs). Rows are
  -- locked (ordered, deadlock-safe) and priced/stocked inside this transaction.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'product_id', l.id, 'plain_qty', l.plain_qty, 'demand', l.demand, 'title', l.title, 'price', l.price,
           'cost', l.cost_price, 'stock', l.stock, 'line_total', round(l.price * l.plain_qty, 2)
         ) ORDER BY l.id), '[]'::jsonb)
    INTO v_lines
  FROM (
    SELECT sp.id, sp.title, sp.stock, sp.cost_price, round(coalesce(sp.pos_price, sp.price), 2) AS price,
           coalesce(pl.qty, 0) AS plain_qty, coalesce(pl.qty, 0) + coalesce(pu.qty, 0) AS demand
    FROM public.store_products sp
    LEFT JOIN (
      SELECT (e->>'product_id')::uuid AS product_id, sum(round((e->>'quantity')::numeric, 3)) AS qty
      FROM jsonb_array_elements(p_items) e WHERE e->>'product_id' IS NOT NULL GROUP BY 1
    ) pl ON pl.product_id = sp.id
    LEFT JOIN (
      SELECT (pi->>'product_id')::uuid AS product_id,
             sum(((pi->>'quantity')::numeric + coalesce((pi->>'free_qty')::numeric, 0)) * pm.qty) AS qty
      FROM (SELECT e->>'pack_id' AS pack_id, sum((e->>'quantity')::numeric) AS qty
            FROM jsonb_array_elements(p_items) e WHERE e->>'pack_id' IS NOT NULL GROUP BY 1) pm
      JOIN jsonb_array_elements(coalesce(p_packs, '[]'::jsonb)) pk ON pk->>'pack_id' = pm.pack_id
      CROSS JOIN LATERAL jsonb_array_elements(pk->'items') pi
      GROUP BY 1
    ) pu ON pu.product_id = sp.id
    WHERE sp.store_id = p_store_id AND (pl.product_id IS NOT NULL OR pu.product_id IS NOT NULL)
    ORDER BY sp.id
    FOR UPDATE OF sp
  ) l;

  SELECT count(*) INTO v_n_ids FROM (
    SELECT (e->>'product_id')::uuid FROM jsonb_array_elements(p_items) e WHERE e->>'product_id' IS NOT NULL
    UNION
    SELECT (pi->>'product_id')::uuid
    FROM jsonb_array_elements(p_items) e
    JOIN jsonb_array_elements(coalesce(p_packs, '[]'::jsonb)) pk ON pk->>'pack_id' = e->>'pack_id'
    CROSS JOIN LATERAL jsonb_array_elements(pk->'items') pi
    WHERE e->>'pack_id' IS NOT NULL
  ) ids;
  IF jsonb_array_length(v_lines) <> v_n_ids THEN
    RAISE EXCEPTION 'POS|product_not_found|One or more products in the cart could not be found.';
  END IF;

  -- Pack lines: merged per pack, priced by the route, cost from the locked product rows.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'pack_id', pm.pack_id, 'name', pk->>'name', 'qty', pm.qty, 'price', round((pk->>'price')::numeric, 2),
           'line_total', round(round((pk->>'price')::numeric, 2) * pm.qty, 2),
           'unit_cost', (SELECT round(coalesce(sum(((pi->>'quantity')::numeric + coalesce((pi->>'free_qty')::numeric, 0))
                                          * coalesce((v->>'cost')::numeric, 0)), 0), 2)
                         FROM jsonb_array_elements(pk->'items') pi
                         LEFT JOIN jsonb_array_elements(v_lines) v ON v->>'product_id' = pi->>'product_id'),
           'items', (SELECT jsonb_agg(jsonb_build_object(
                       'product_id', pi->>'product_id', 'name', pi->>'name', 'quantity', (pi->>'quantity')::numeric,
                       'free_qty', coalesce((pi->>'free_qty')::numeric, 0),
                       'unit_cost', coalesce((v->>'cost')::numeric, 0)))
                     FROM jsonb_array_elements(pk->'items') pi
                     LEFT JOIN jsonb_array_elements(v_lines) v ON v->>'product_id' = pi->>'product_id')
         ) ORDER BY pm.pack_id), '[]'::jsonb)
    INTO v_pack_lines
  FROM (SELECT e->>'pack_id' AS pack_id, sum((e->>'quantity')::numeric) AS qty
        FROM jsonb_array_elements(p_items) e WHERE e->>'pack_id' IS NOT NULL GROUP BY 1) pm
  JOIN jsonb_array_elements(coalesce(p_packs, '[]'::jsonb)) pk ON pk->>'pack_id' = pm.pack_id;

  SELECT coalesce(sum((x->>'line_total')::numeric), 0) INTO v_total FROM jsonb_array_elements(v_lines) x;
  v_total := v_total + coalesce((SELECT sum((x->>'line_total')::numeric) FROM jsonb_array_elements(v_pack_lines) x), 0);

  -- A discount larger than the sale must not produce a negative total.
  v_discount := least(round(greatest(coalesce(p_discount, 0), 0), 2), v_total);
  v_final    := round(v_total - v_discount, 2);

  -- Cash/card settle in full (change is display-only, never stored). A credit
  -- sale defaults to paying NOTHING and is capped at the sale value.
  IF p_payment_type = 'credit' THEN
    v_paid := least(round(greatest(coalesce(p_amount_paid, 0), 0), 2), v_final);
  ELSE
    v_paid := v_final;
  END IF;
  v_debt := round(v_final - v_paid, 2);

  IF p_payment_type = 'credit' THEN
    IF p_customer_id IS NULL THEN RAISE EXCEPTION 'POS|customer_required|A credit sale needs a customer.'; END IF;
    SELECT balance, credit_limit INTO v_cust_balance, v_cust_limit
    FROM public.pos_customers WHERE id = p_customer_id AND store_id = p_store_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'POS|customer_not_found|Customer not found.'; END IF;
    -- NULL limit = no ceiling; 0 = no credit at all.
    IF v_cust_limit IS NOT NULL AND v_debt > 0
       AND round(round(v_cust_balance, 2) + v_debt, 2) > round(v_cust_limit, 2) THEN
      RAISE EXCEPTION 'POS|credit_limit|This sale would take the customer''s balance to %, over their credit limit of %.',
        to_char(round(v_cust_balance, 2) + v_debt, 'FM999999999990.00'), to_char(round(v_cust_limit, 2), 'FM999999999990.00');
    END IF;
  END IF;

  -- Stock guard on the COMBINED demand (rows are locked, so this cannot race another terminal).
  FOR r IN
    SELECT x->>'title' AS title, (x->>'stock')::numeric AS stock, (x->>'demand')::numeric AS qty
    FROM jsonb_array_elements(v_lines) x WHERE (x->>'stock')::numeric < (x->>'demand')::numeric
    ORDER BY 1 LIMIT 1
  LOOP
    RAISE EXCEPTION 'POS|insufficient_stock|Not enough stock for %. Available: %, requested: %.',
      r.title, trim_scale(r.stock), trim_scale(r.qty);
  END LOOP;

  UPDATE public.store_products sp SET stock = round(sp.stock - (x->>'demand')::numeric, 3)
  FROM jsonb_array_elements(v_lines) x
  WHERE sp.id = (x->>'product_id')::uuid AND sp.store_id = p_store_id;

  INSERT INTO public.pos_sales (store_id, staff_id, actor_user_id, customer_id, total_amount, discount,
                                payment_type, amount_paid, due_date)
  VALUES (p_store_id, p_staff_id, p_actor_user_id,
          CASE WHEN p_payment_type = 'credit' THEN p_customer_id ELSE NULL END,
          v_total, v_discount, p_payment_type, v_paid,
          CASE WHEN v_debt > 0 THEN p_due_date ELSE NULL END)
  RETURNING id, receipt_no INTO v_sale_id, v_receipt;

  INSERT INTO public.pos_sale_items (store_id, sale_id, product_id, product_title, quantity, price, discount, unit_cost)
  SELECT p_store_id, v_sale_id, (x->>'product_id')::uuid, x->>'title', (x->>'plain_qty')::numeric,
         (x->>'price')::numeric, 0, (x->>'cost')::numeric
  FROM jsonb_array_elements(v_lines) x WHERE (x->>'plain_qty')::numeric > 0;

  INSERT INTO public.pos_sale_items (store_id, sale_id, product_id, pack_id, product_title, quantity, price, discount, unit_cost, pack_items)
  SELECT p_store_id, v_sale_id, NULL, (x->>'pack_id')::uuid, x->>'name', (x->>'qty')::numeric,
         (x->>'price')::numeric, 0, (x->>'unit_cost')::numeric, x->'items'
  FROM jsonb_array_elements(v_pack_lines) x;

  IF p_payment_type = 'credit' AND v_debt > 0 THEN
    UPDATE public.pos_customers SET balance = round(balance + v_debt, 2) WHERE id = p_customer_id;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object('product_id', x->>'product_id', 'before', (x->>'stock')::numeric)), '[]'::jsonb)
    INTO v_stock_before FROM jsonb_array_elements(v_lines) x;

  RETURN jsonb_build_object(
    'sale_id', v_sale_id, 'receipt_no', v_receipt,
    'total_amount', v_total, 'discount', v_discount, 'final_amount', v_final,
    'amount_paid', v_paid, 'debt', v_debt, 'stock_before', v_stock_before
  );
END $$;

REVOKE EXECUTE ON FUNCTION public.pos_complete_sale(uuid, uuid, uuid, jsonb, pos_payment_type, uuid, numeric, numeric, timestamptz, jsonb)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_complete_sale(uuid, uuid, uuid, jsonb, pos_payment_type, uuid, numeric, numeric, timestamptz, jsonb)
  TO service_role;

-- Delete a sale: restore loose lines AND pack contents (from the pack_items
-- snapshot, (qty + free) x packs), reverse the credit debt, delete the sale.
CREATE OR REPLACE FUNCTION public.pos_delete_sale(p_store_id uuid, p_sale_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  s record;
  v_debt numeric := 0;
BEGIN
  SELECT * INTO s FROM public.pos_sales WHERE id = p_sale_id AND store_id = p_store_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS|not_found|Sale not found.'; END IF;

  -- Lines of products deleted since the sale have no product left to restock.
  UPDATE public.store_products sp SET stock = round(sp.stock + i.qty, 3)
  FROM (
    SELECT product_id, sum(qty) AS qty FROM (
      SELECT product_id, quantity AS qty FROM public.pos_sale_items
       WHERE sale_id = s.id AND product_id IS NOT NULL
      UNION ALL
      SELECT (pi->>'product_id')::uuid, ((pi->>'quantity')::numeric + coalesce((pi->>'free_qty')::numeric, 0)) * it.quantity
        FROM public.pos_sale_items it
        CROSS JOIN LATERAL jsonb_array_elements(it.pack_items) pi
       WHERE it.sale_id = s.id AND it.pack_items IS NOT NULL
    ) u GROUP BY product_id
  ) i
  WHERE sp.id = i.product_id AND sp.store_id = p_store_id;

  IF s.payment_type = 'credit' AND s.customer_id IS NOT NULL THEN
    v_debt := round((s.total_amount - s.discount) - s.amount_paid, 2);
    IF v_debt > 0 THEN
      UPDATE public.pos_customers SET balance = round(balance - v_debt, 2)
      WHERE id = s.customer_id AND store_id = p_store_id;
    END IF;
  END IF;

  DELETE FROM public.pos_sales WHERE id = s.id;
  RETURN jsonb_build_object('sale_id', s.id, 'reversed_debt', greatest(v_debt, 0));
END $$;

REVOKE EXECUTE ON FUNCTION public.pos_delete_sale(uuid, uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_delete_sale(uuid, uuid) TO service_role;
