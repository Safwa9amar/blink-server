-- Blink POS inventory stage A — existing stock writers describe their change via

-- pos_stock_ctx(...) so the pos_stock_track trigger (20261205170000) records the right

-- reason/ref/cost and consumes batches (expiry first, then oldest). Signatures unchanged,

-- so CREATE OR REPLACE keeps the service_role-only grants.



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
  v_costs        jsonb;
  v_warnings     jsonb;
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

  -- No stock guard: the till may sell past zero (those units are costed by the next arrival).


  INSERT INTO public.pos_sales (store_id, staff_id, actor_user_id, customer_id, total_amount, discount,
                                payment_type, amount_paid, due_date)
  VALUES (p_store_id, p_staff_id, p_actor_user_id,
          CASE WHEN p_payment_type = 'credit' THEN p_customer_id ELSE NULL END,
          v_total, v_discount, p_payment_type, v_paid,
          CASE WHEN v_debt > 0 THEN p_due_date ELSE NULL END)
  RETURNING id, receipt_no INTO v_sale_id, v_receipt;

  PERFORM pos_stock_ctx(jsonb_build_object('reason','sale','ref_type','sale','ref_id',v_sale_id,
                                           'staff',p_staff_id,'actor',p_actor_user_id));
  UPDATE public.store_products sp SET stock = round(sp.stock - (x->>'demand')::numeric, 3)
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
    FROM public.pos_stock_movements m WHERE m.ref_type = 'sale' AND m.ref_id = v_sale_id;
  SELECT coalesce(jsonb_agg(jsonb_build_object('product_id', t.k, 'title', t.v->>'title', 'stock_after', (t.v->>'after')::numeric)), '[]'::jsonb)
    INTO v_warnings FROM jsonb_each(v_costs) AS t(k, v) WHERE (t.v->>'after')::numeric < 0;


  INSERT INTO public.pos_sale_items (store_id, sale_id, product_id, product_title, quantity, price, discount,
                                     unit_cost, uncosted_qty, unknown_cost_qty)
  SELECT p_store_id, v_sale_id, (x->>'product_id')::uuid, x->>'title', (x->>'plain_qty')::numeric,
         (x->>'price')::numeric, 0, (cc.c->>'avg')::numeric,
         coalesce(round((cc.c->>'uncosted')::numeric * (x->>'plain_qty')::numeric / nullif((cc.c->>'demand')::numeric, 0), 3), 0),
         coalesce(round((cc.c->>'unknown')::numeric  * (x->>'plain_qty')::numeric / nullif((cc.c->>'demand')::numeric, 0), 3), 0)
  FROM jsonb_array_elements(v_lines) x
  CROSS JOIN LATERAL (SELECT v_costs -> (x->>'product_id') AS c) cc
  WHERE (x->>'plain_qty')::numeric > 0;

  INSERT INTO public.pos_sale_items (store_id, sale_id, product_id, pack_id, product_title, quantity, price, discount,
                                     unit_cost, unknown_cost_qty, pack_items)
  SELECT p_store_id, v_sale_id, NULL, (x->>'pack_id')::uuid, x->>'name', (x->>'qty')::numeric,
         (x->>'price')::numeric, 0,
         (SELECT round(coalesce(sum(((pi->>'quantity')::numeric + coalesce((pi->>'free_qty')::numeric, 0))
                           * coalesce((v_costs -> (pi->>'product_id') ->> 'avg')::numeric, 0)), 0), 2)
            FROM jsonb_array_elements(x->'items') pi),
         CASE WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(x->'items') pi
                            WHERE coalesce((v_costs -> (pi->>'product_id') ->> 'unknown')::numeric, 0)
                                + coalesce((v_costs -> (pi->>'product_id') ->> 'uncosted')::numeric, 0) > 0)
              THEN (x->>'qty')::numeric ELSE 0 END,
         (SELECT jsonb_agg(pi || jsonb_build_object('unit_cost', coalesce((v_costs -> (pi->>'product_id') ->> 'avg')::numeric, 0)))
            FROM jsonb_array_elements(x->'items') pi)
  FROM jsonb_array_elements(v_pack_lines) x;

  IF p_payment_type = 'credit' AND v_debt > 0 THEN
    UPDATE public.pos_customers SET balance = round(balance + v_debt, 2) WHERE id = p_customer_id;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object('product_id', x->>'product_id', 'before', (x->>'stock')::numeric)), '[]'::jsonb)
    INTO v_stock_before FROM jsonb_array_elements(v_lines) x;

  RETURN jsonb_build_object(
    'sale_id', v_sale_id, 'receipt_no', v_receipt,
    'total_amount', v_total, 'discount', v_discount, 'final_amount', v_final,
    'amount_paid', v_paid, 'debt', v_debt, 'stock_before', v_stock_before,
    'warnings', v_warnings
  );
END $$;

CREATE OR REPLACE FUNCTION public.pos_cancel_sale(
  p_store_id   uuid,
  p_sale_id    uuid,
  p_reason     text,
  p_note       text,
  p_staff_id   uuid,
  p_actor_name text
)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  s record;
  v_debt numeric := 0;
  v_balance numeric;
  v_removed numeric := 0;
  v_cash numeric;
  v_items int;
BEGIN
  IF p_reason IS NULL OR p_reason NOT IN ('mistake','customer_return','wrong_items','duplicate','other') THEN
    RAISE EXCEPTION 'POS|invalid_reason|Pick a reason for the cancellation.';
  END IF;

  SELECT * INTO s FROM public.pos_sales WHERE id = p_sale_id AND store_id = p_store_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS|not_found|Sale not found.'; END IF;
  IF s.cancelled_at IS NOT NULL THEN RAISE EXCEPTION 'POS|already_cancelled|This sale is already cancelled.'; END IF;

  -- Stock back (same as pos_delete_sale): loose lines + pack contents incl. free units.
  -- Lines of products deleted since the sale have no product left to restock.
  PERFORM pos_stock_ctx(jsonb_build_object('reason','sale_cancel','ref_type','sale','ref_id',s.id,
                                           'staff',p_staff_id,'note',p_reason));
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
  PERFORM pos_stock_ctx('{}'::jsonb);

  SELECT count(*) INTO v_items FROM public.pos_sale_items WHERE sale_id = s.id;

  v_cash := coalesce(s.amount_paid, 0);

  IF s.payment_type = 'credit' AND s.customer_id IS NOT NULL THEN
    v_debt := round((s.total_amount - s.discount) - s.amount_paid, 2);
    IF v_debt > 0 THEN
      SELECT balance INTO v_balance FROM public.pos_customers
       WHERE id = s.customer_id AND store_id = p_store_id FOR UPDATE;
      IF FOUND THEN
        v_removed := least(v_debt, greatest(coalesce(v_balance, 0), 0));
        UPDATE public.pos_customers SET balance = round(balance - v_removed, 2)
         WHERE id = s.customer_id AND store_id = p_store_id;
        -- The customer already paid this much of the debt: the shop hands it back.
        v_cash := v_cash + (v_debt - v_removed);
      ELSE
        v_cash := v_cash + v_debt;
      END IF;
    END IF;
  END IF;

  UPDATE public.pos_sales SET
    cancelled_at = now(),
    cancelled_by_staff_id = p_staff_id,
    cancelled_by_name = nullif(btrim(coalesce(p_actor_name, '')), ''),
    cancel_reason = p_reason,
    cancel_note = nullif(btrim(coalesce(p_note, '')), ''),
    refund_cash = round(v_cash, 2),
    refund_credit = round(v_removed, 2),
    updated_at = now()
  WHERE id = s.id;

  RETURN jsonb_build_object(
    'sale_id', s.id,
    'receipt_no', s.receipt_no,
    'restocked_items', v_items,
    'refund_cash', round(v_cash, 2),
    'refund_credit', round(v_removed, 2)
  );
END $$;

CREATE OR REPLACE FUNCTION public.pos_delete_sale(p_store_id uuid, p_sale_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  s record;
  v_debt numeric := 0;
BEGIN
  SELECT * INTO s FROM public.pos_sales WHERE id = p_sale_id AND store_id = p_store_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS|not_found|Sale not found.'; END IF;

  -- Lines of products deleted since the sale have no product left to restock.
  PERFORM pos_stock_ctx(jsonb_build_object('reason','sale_cancel','ref_type','sale','ref_id',s.id,'note','deleted'));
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
  PERFORM pos_stock_ctx('{}'::jsonb);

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

create or replace function public.pos_purchase_order_receive(
  p_store_id uuid, p_po_id uuid, p_lines jsonb
) returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  v_po public.pos_purchase_orders;
  v_line record;
  v_item public.pos_purchase_order_items;
  v_before numeric(12,3);
  v_charge numeric(12,2) := 0;
  v_changes jsonb := '[]'::jsonb;
  v_status public.pos_purchase_order_status;
  v_n int := 0;
begin
  select * into v_po from public.pos_purchase_orders where id = p_po_id and store_id = p_store_id for update;
  if not found then raise exception 'code:po_not_found'; end if;
  if v_po.status = 'cancelled' then raise exception 'code:po_cancelled'; end if;
  if jsonb_typeof(p_lines) <> 'array' then raise exception 'code:nothing_to_receive'; end if;

  perform 1 from public.pos_suppliers where id = v_po.supplier_id for update;

  -- Ordered by item id so concurrent receipts take product locks in a stable order.
  for v_line in
    select (l->>'item_id')::uuid as item_id, sum(round((l->>'received_now')::numeric, 3)) as qty,
           max(nullif(l->>'expiry_date', '')::date) as expiry
    from jsonb_array_elements(p_lines) l
    where coalesce((l->>'received_now')::numeric, 0) > 0
    group by 1 order by 1
  loop
    select * into v_item from public.pos_purchase_order_items
      where id = v_line.item_id and purchase_order_id = p_po_id for update;
    if not found then raise exception 'code:item_not_found:%', v_line.item_id; end if;
    if v_item.received_quantity + v_line.qty > v_item.quantity then
      raise exception 'code:over_receive:%', v_item.product_title;
    end if;

    v_n := v_n + 1;
    update public.pos_purchase_order_items set received_quantity = received_quantity + v_line.qty where id = v_item.id;

    if v_item.product_id is not null then
      select stock into v_before from public.store_products
        where id = v_item.product_id and store_id = p_store_id for update;
      if found then
        perform pos_stock_ctx(jsonb_build_object('reason','purchase_receive','ref_type','purchase_order','ref_id',v_po.id,
                  'unit_cost',v_item.cost_price,'source','purchase_order','source_id',v_po.id,
                  'supplier',v_po.supplier_id,'expiry',v_line.expiry));
        update public.store_products
          set stock = stock + v_line.qty, cost_price = v_item.cost_price
          where id = v_item.product_id;
        perform pos_stock_ctx('{}'::jsonb);
        v_changes := v_changes || jsonb_build_object('product_id', v_item.product_id, 'before', v_before);
      end if;
    end if;

    update public.pos_purchase_price_history set price = v_item.cost_price, purchase_date = now()
      where purchase_order_item_id = v_item.id;
    v_charge := v_charge + round(v_item.cost_price * v_line.qty, 2);
  end loop;

  if v_n = 0 then raise exception 'code:nothing_to_receive'; end if;

  if v_charge > 0 then
    update public.pos_suppliers set balance = round(balance + v_charge, 2) where id = v_po.supplier_id;
  end if;

  select case when bool_and(received_quantity >= quantity) then 'completed' else 'partially_received' end::public.pos_purchase_order_status
    into v_status from public.pos_purchase_order_items where purchase_order_id = p_po_id;
  update public.pos_purchase_orders set status = v_status where id = p_po_id;

  return jsonb_build_object('supplier_id', v_po.supplier_id, 'status', v_status, 'stock_changes', v_changes);
end $$;

create or replace function public.pos_direct_purchase_create(
  p_store_id uuid, p_vendor text, p_notes text, p_items jsonb, p_staff_id uuid, p_actor uuid
) returns uuid language plpgsql security invoker set search_path = public as $$
declare
  v_dp uuid;
  v_it jsonb;
  v_prod public.store_products;
  v_qty numeric(12,3);
  v_cost numeric(12,2);
  v_item uuid;
  v_total numeric(12,2) := 0;
begin
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'code:empty_order';
  end if;
  insert into public.pos_direct_purchases (store_id, vendor_name, notes, total_cost, staff_id, actor_user_id)
  values (p_store_id, nullif(btrim(coalesce(p_vendor, '')), ''), nullif(p_notes, ''), 0, p_staff_id, p_actor)
  returning id into v_dp;

  for v_it in select * from jsonb_array_elements(p_items) order by (value->>'product_id') loop
    v_qty := round((v_it->>'quantity')::numeric, 3);
    v_cost := round(coalesce((v_it->>'cost_price')::numeric, 0), 2);
    if v_qty is null or v_qty <= 0 or v_cost < 0 then raise exception 'code:invalid_item'; end if;
    select * into v_prod from public.store_products
      where id = (v_it->>'product_id')::uuid and store_id = p_store_id for update;
    if not found then raise exception 'code:product_not_found'; end if;

    insert into public.pos_direct_purchase_items (store_id, direct_purchase_id, product_id, product_title, quantity, cost_price)
    values (p_store_id, v_dp, v_prod.id, v_prod.title, v_qty, v_cost)
    returning id into v_item;
    insert into public.pos_purchase_price_history (store_id, product_id, product_title, price, direct_purchase_item_id)
    values (p_store_id, v_prod.id, v_prod.title, v_cost, v_item);

    -- Each line is its own batch at its own buy price. The till price only changes when
    -- the merchant typed a new one (new_pos_price); no automatic markup.
    perform pos_stock_ctx(jsonb_build_object('reason','direct_purchase','ref_type','direct_purchase','ref_id',v_dp,
              'unit_cost',v_cost,'source','direct_purchase','source_id',v_dp,'expiry',nullif(v_it->>'expiry_date',''),
              'staff',p_staff_id,'actor',p_actor));
    update public.store_products
      set stock = stock + v_qty,
          cost_price = case when v_cost > 0 then v_cost else cost_price end,
          pos_price = case when (v_it->>'new_pos_price') is not null and (v_it->>'new_pos_price')::numeric > 0
                           then round((v_it->>'new_pos_price')::numeric, 2) else pos_price end
      where id = v_prod.id;
    perform pos_stock_ctx('{}'::jsonb);
    v_total := v_total + round(v_cost * v_qty, 2);
  end loop;

  update public.pos_direct_purchases set total_cost = v_total where id = v_dp;
  return v_dp;
end $$;

create or replace function public.pos_direct_purchase_delete(p_store_id uuid, p_id uuid)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  v_dp public.pos_direct_purchases;
  v_rev record;
  v_changes jsonb := '[]'::jsonb;
  v_stock numeric(12,3);
begin
  select * into v_dp from public.pos_direct_purchases where id = p_id and store_id = p_store_id for update;
  if not found then raise exception 'code:purchase_not_found'; end if;

  -- Only a purchase whose own batches are untouched can be undone.
  if exists (select 1 from public.pos_stock_batches
              where source = 'direct_purchase' and source_id = p_id and remaining_qty < received_qty - covered_qty) then
    raise exception 'code:batch_already_used:Some of this purchase was already sold or used. Adjust the stock instead.';
  end if;
  perform pos_stock_ctx(jsonb_build_object('reason','direct_purchase_reverse','ref_type','direct_purchase','ref_id',p_id,
            'take_source_id',p_id));

  for v_rev in
    select i.product_id, sum(i.quantity) as qty, p.title
    from public.pos_direct_purchase_items i
    join public.store_products p on p.id = i.product_id and p.store_id = p_store_id
    where i.direct_purchase_id = p_id and i.product_id is not null
    group by i.product_id, p.title
    order by i.product_id
  loop
    select stock into v_stock from public.store_products where id = v_rev.product_id for update;
    if v_stock < v_rev.qty then
      raise exception 'code:stock_too_low:%:%:%', v_rev.title, v_stock, v_rev.qty;
    end if;
    update public.store_products set stock = stock - v_rev.qty where id = v_rev.product_id;
    v_changes := v_changes || jsonb_build_object('product_id', v_rev.product_id, 'before', v_stock);
  end loop;
  perform pos_stock_ctx('{}'::jsonb);

  delete from public.pos_purchase_price_history
    where direct_purchase_item_id in (select id from public.pos_direct_purchase_items where direct_purchase_id = p_id);
  delete from public.pos_direct_purchases where id = p_id;
  return v_changes;
end $$;

create or replace function public.pos_repair_add_part(
  p_store uuid, p_job uuid, p_source text, p_product uuid, p_description text,
  p_quantity numeric, p_unit_cost numeric, p_unit_price numeric
) returns jsonb language plpgsql security invoker set search_path = public as $$
declare j pos_repair_jobs; prod record; cost numeric(12,2); part_id uuid; before numeric;
begin
  select * into j from pos_repair_jobs where id = p_job and store_id = p_store for update;
  if not found then raise exception 'repair:notfound:Repair job not found or access denied.'; end if;
  if j.status in ('COLLECTED', 'CANCELLED') then
    raise exception 'repair:closed:This job is closed. Reopen it as a warranty job to change it.';
  end if;

  if p_source = 'manual' then
    insert into pos_repair_parts (store_id, job_id, description, quantity, unit_cost, unit_price)
    values (p_store, j.id, p_description, p_quantity, round(p_unit_cost, 2), round(p_unit_price, 2))
    returning id into part_id;
    return jsonb_build_object('part_id', part_id, 'product_id', null, 'stock_before', null);
  end if;

  select id, title, price, pos_price, cost_price, stock into prod
    from store_products where id = p_product and store_id = p_store for update;
  if not found then raise exception 'repair:notfound:Product not found.'; end if;
  if prod.stock < p_quantity then
    raise exception 'repair:no_stock:Not enough % in stock (% left).', prod.title, trim(trailing '.' from trim(trailing '0' from prod.stock::text));
  end if;
  before := prod.stock;
  -- Fallback cost: the latest purchase price, else the product's cost price.
  select price into cost from pos_purchase_price_history
   where store_id = p_store and product_id = prod.id order by purchase_date desc limit 1;
  insert into pos_repair_parts (store_id, job_id, description, quantity, unit_cost, unit_price, product_id)
  values (p_store, j.id, prod.title, p_quantity, round(coalesce(cost, prod.cost_price, 0), 2),
          round(coalesce(p_unit_price, prod.pos_price, prod.price), 2), prod.id)
  returning id into part_id;
  perform pos_stock_ctx(jsonb_build_object('reason','repair_part','ref_type','repair_part','ref_id',part_id));
  update store_products set stock = stock - p_quantity where id = prod.id;
  perform pos_stock_ctx('{}'::jsonb);
  -- The real cost: the batches this part was taken from.
  update pos_repair_parts set unit_cost = round(coalesce(
      (select case when (-qty_change - unknown_cost_qty - uncosted_qty) > 0
                   then cost_total / (-qty_change - unknown_cost_qty - uncosted_qty) end
         from pos_stock_movements where id = current_setting('blink.stock_last_movement')::uuid),
      cost, prod.cost_price, 0), 2)
   where id = part_id;
  return jsonb_build_object('part_id', part_id, 'product_id', prod.id, 'stock_before', before);
end $$;

create or replace function public.pos_repair_remove_part(p_store uuid, p_part uuid)
returns uuid language plpgsql security invoker set search_path = public as $$
declare part pos_repair_parts; j pos_repair_jobs;
begin
  select * into part from pos_repair_parts where id = p_part and store_id = p_store;
  if not found then raise exception 'repair:notfound:Part not found.'; end if;
  select * into j from pos_repair_jobs where id = part.job_id and store_id = p_store for update;
  if j.status in ('COLLECTED', 'CANCELLED') then
    raise exception 'repair:closed:This job is closed. Reopen it as a warranty job to change it.';
  end if;
  if part.product_id is not null then
    perform pos_stock_ctx(jsonb_build_object('reason','repair_part_return','ref_type','repair_part','ref_id',part.id));
    update store_products set stock = stock + part.quantity where id = part.product_id and store_id = p_store;
    perform pos_stock_ctx('{}'::jsonb);
  end if;
  delete from pos_repair_parts where id = part.id;
  return j.id;
end $$;

create or replace function public.pos_repair_delete(p_store uuid, p_job uuid)
returns void language plpgsql security invoker set search_path = public as $$
declare j pos_repair_jobs; p record;
begin
  select * into j from pos_repair_jobs where id = p_job and store_id = p_store for update;
  if not found then raise exception 'repair:notfound:Repair job not found or access denied.'; end if;
  if j.status = 'COLLECTED' or exists (select 1 from pos_repair_payments where job_id = j.id) then
    raise exception 'repair:invalid:This job has payments or was collected. Cancel it instead.';
  end if;
  -- Each part puts back exactly the batches it was taken from.
  for p in select id, product_id, quantity from pos_repair_parts where job_id = j.id and product_id is not null order by product_id, id loop
    perform pos_stock_ctx(jsonb_build_object('reason','repair_part_return','ref_type','repair_part','ref_id',p.id));
    update store_products set stock = stock + p.quantity where id = p.product_id and store_id = p_store;
  end loop;
  perform pos_stock_ctx('{}'::jsonb);
  delete from pos_repair_jobs where id = j.id;
end $$;

CREATE OR REPLACE FUNCTION public.pos_add_stock(
  p_store_id uuid, p_product_id uuid, p_qty numeric
) RETURNS numeric LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE v_before numeric;
BEGIN
  SELECT stock INTO v_before FROM public.store_products
  WHERE id = p_product_id AND store_id = p_store_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS|not_found|Product not found'; END IF;
  PERFORM pos_stock_ctx('{"reason":"import","ref_type":"import","source":"import"}'::jsonb);
  UPDATE public.store_products SET stock = round(greatest(stock + p_qty, 0), 3) WHERE id = p_product_id;
  PERFORM pos_stock_ctx('{}'::jsonb);
  RETURN v_before;
END $$;

create or replace function public.pos_backup_apply(p_store_id uuid, p_data jsonb, p_apply boolean)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  -- FK order: parents before children.
  v_tables text[] := array[
    'pos_staff', 'pos_expense_categories', 'pos_income_categories', 'pos_customers', 'pos_suppliers',
    'pos_barcodes', 'pos_payments', 'pos_sales', 'pos_sale_items',
    'pos_supplier_payments', 'pos_supplier_credits',
    'pos_purchase_orders', 'pos_purchase_order_items', 'pos_direct_purchases', 'pos_direct_purchase_items',
    'pos_purchase_price_history',
    'pos_part_purchases', 'pos_part_purchase_items', 'pos_receipt_images',
    'pos_repair_jobs', 'pos_repair_status_events', 'pos_repair_parts', 'pos_repair_payments',
    'pos_expenses', 'pos_capital_entries', 'pos_reports'];
  -- Refs outside the backup scope: [column, target table].
  v_refs jsonb := '{
    "pos_staff": [["created_by","users"]],
    "pos_customers": [["blink_user_id","users"]],
    "pos_payments": [["actor_user_id","users"],["voided_by_user_id","users"]],
    "pos_sales": [["actor_user_id","users"]],
    "pos_sale_items": [["product_id","store_products"],["pack_id","store_packs"]],
    "pos_supplier_payments": [["actor_user_id","users"]],
    "pos_supplier_credits": [["actor_user_id","users"]],
    "pos_purchase_orders": [["actor_user_id","users"]],
    "pos_purchase_order_items": [["product_id","store_products"]],
    "pos_direct_purchases": [["actor_user_id","users"]],
    "pos_direct_purchase_items": [["product_id","store_products"]],
    "pos_purchase_price_history": [["product_id","store_products"]],
    "pos_part_purchases": [["actor_user_id","users"]],
    "pos_repair_jobs": [["actor_user_id","users"]],
    "pos_repair_status_events": [["actor_user_id","users"]],
    "pos_repair_parts": [["product_id","store_products"]],
    "pos_repair_payments": [["actor_user_id","users"]],
    "pos_expenses": [["actor_user_id","users"]],
    "pos_capital_entries": [["actor_user_id","users"]],
    "pos_reports": [["actor_user_id","users"]]
  }'::jsonb;
  v_t text;
  v_rows jsonb;
  v_n int;
  v_new int; v_changed int; v_unchanged int;
  v_cols text; v_sel text; v_set text; v_ex text[]; v_ex2 text[];
  v_ref jsonb; v_before int; v_after int;
  v_bool boolean;
  v_tables_out jsonb := '{}'::jsonb;
  v_warn jsonb := '[]'::jsonb;
  v_skipped int;
begin
  if p_data is null or jsonb_typeof(p_data) <> 'object' then
    raise exception 'invalid:data' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtext('pos_backup:' || p_store_id::text));

  begin -- sub-transaction so a dry run can be rolled back while keeping the report
    -- ── store settings (stores.pos_settings + stores.menu_categories) ──
    v_rows := coalesce(p_data->'store_settings', '[]'::jsonb);
    if jsonb_typeof(v_rows) <> 'array' or jsonb_array_length(v_rows) > 1 then
      raise exception 'invalid:store_settings' using errcode = 'P0001';
    end if;
    if jsonb_array_length(v_rows) = 1 then
      if (v_rows->0->>'id') is distinct from p_store_id::text or (v_rows->0->>'store_id') is distinct from p_store_id::text then
        raise exception 'foreign_store:store_settings' using errcode = 'P0001';
      end if;
      if jsonb_typeof(v_rows->0->'pos_settings') <> 'object' or jsonb_typeof(v_rows->0->'menu_categories') <> 'array' then
        raise exception 'invalid:store_settings' using errcode = 'P0001';
      end if;
      select case when s.pos_settings is not distinct from (v_rows->0->'pos_settings')
                   and s.menu_categories is not distinct from (v_rows->0->'menu_categories') then 0 else 1 end
        into v_changed from public.stores s where s.id = p_store_id;
      if v_changed is null then raise exception 'invalid:store' using errcode = 'P0001'; end if;
      update public.stores set pos_settings = v_rows->0->'pos_settings', menu_categories = v_rows->0->'menu_categories'
       where id = p_store_id and v_changed = 1;
      v_tables_out := v_tables_out || jsonb_build_object('store_settings',
        jsonb_build_object('new', 0, 'changed', v_changed, 'unchanged', 1 - v_changed));
    end if;

    -- ── pos_* tables ──
    foreach v_t in array v_tables loop
      v_rows := coalesce(p_data->v_t, '[]'::jsonb);
      if jsonb_typeof(v_rows) <> 'array' then raise exception 'invalid:%', v_t using errcode = 'P0001'; end if;
      v_n := jsonb_array_length(v_rows);
      if v_n = 0 then
        v_tables_out := v_tables_out || jsonb_build_object(v_t, jsonb_build_object('new', 0, 'changed', 0, 'unchanged', 0));
        continue;
      end if;
      if exists (select 1 from jsonb_array_elements(v_rows) r where r->>'store_id' is distinct from p_store_id::text) then
        raise exception 'foreign_store:%', v_t using errcode = 'P0001';
      end if;
      if (select count(distinct r->>'id') from jsonb_array_elements(v_rows) r) <> v_n
         or exists (select 1 from jsonb_array_elements(v_rows) r where r->>'id' is null) then
        raise exception 'duplicate_id:%', v_t using errcode = 'P0001';
      end if;
      execute format('select exists (select 1 from public.%I e join jsonb_array_elements($1) r on e.id = (r->>''id'')::uuid where e.store_id <> $2)', v_t)
        into v_bool using v_rows, p_store_id;
      if v_bool then raise exception 'foreign_store:%', v_t using errcode = 'P0001'; end if;

      -- Barcodes of products that no longer exist are skipped (product_id is NOT NULL).
      if v_t = 'pos_barcodes' then
        -- ... and so are codes a different barcode row already owns (unique per store).
        select coalesce(jsonb_agg(r), '[]'::jsonb) into v_rows from jsonb_array_elements(v_rows) r
         where exists (select 1 from public.store_products p where p.id = (r->>'product_id')::uuid and p.store_id = p_store_id)
           and not exists (select 1 from public.pos_barcodes b where b.store_id = p_store_id and b.code = r->>'code' and b.id <> (r->>'id')::uuid);
        v_skipped := v_n - jsonb_array_length(v_rows);
        if v_skipped > 0 then
          v_warn := v_warn || jsonb_build_array(jsonb_build_object('code', 'rows_skipped', 'table', v_t, 'count', v_skipped));
        end if;
        v_n := jsonb_array_length(v_rows);
      end if;
      -- Dangling references outside the backup scope -> null (with a warning).
      for v_ref in select * from jsonb_array_elements(coalesce(v_refs->v_t, '[]'::jsonb)) loop
        select count(*) into v_before from jsonb_array_elements(v_rows) r where r->>(v_ref->>0) is not null;
        v_rows := public.pos_backup_clear_refs(v_rows, v_ref->>0, v_ref->>1, p_store_id);
        select count(*) into v_after from jsonb_array_elements(v_rows) r where r->>(v_ref->>0) is not null;
        if v_before > v_after then
          v_warn := v_warn || jsonb_build_array(jsonb_build_object('code', 'refs_cleared', 'table', v_t, 'column', v_ref->>0, 'count', v_before - v_after));
        end if;
      end loop;

      v_ex := array['updated_at'];
      if v_t = 'pos_staff' then v_ex := v_ex || array['pin_hash', 'pin_failed_attempts', 'pin_locked_until']; end if;

      select string_agg(format('%I', a.attname), ', ' order by a.attnum),
             string_agg(case
               when v_t = 'pos_staff' and a.attname = 'pin_hash' then '''!''::text'
               when v_t = 'pos_staff' and a.attname = 'pin_failed_attempts' then '0'
               when v_t = 'pos_staff' and a.attname = 'pin_locked_until' then 'null'
               when v_t = 'pos_repair_jobs' and a.attname = 'warranty_of_id' then 'null'
               else format('r.%I', a.attname) end, ', ' order by a.attnum),
             string_agg(format('%1$I = excluded.%1$I', a.attname), ', ' order by a.attnum)
               filter (where a.attname not in ('id', 'store_id') and a.attname <> all (v_ex[2:]))
        into v_cols, v_sel, v_set
        from pg_attribute a
       where a.attrelid = ('public.' || v_t)::regclass and a.attnum > 0 and not a.attisdropped and a.attgenerated = '';
      v_ex2 := v_ex;
      if v_t = 'pos_repair_jobs' then
        -- warranty_of_id is restored in a second pass (the parent may come later in the file).
        v_set := replace(v_set, 'warranty_of_id = excluded.warranty_of_id', 'warranty_of_id = tgt.warranty_of_id');
        v_ex2 := v_ex2 || array['warranty_of_id'];
      end if;

      execute format(
        'with r as (select * from jsonb_populate_recordset(null::public.%1$I, $1)) '
        'select count(*) filter (where e.id is null), '
        'count(*) filter (where e.id is not null and (to_jsonb(e) - $2) is distinct from (to_jsonb(r) - $2)), '
        'count(*) filter (where e.id is not null and (to_jsonb(e) - $2) is not distinct from (to_jsonb(r) - $2)) '
        'from r left join public.%1$I e on e.id = r.id', v_t)
        into v_new, v_changed, v_unchanged using v_rows, v_ex;

      execute format(
        'insert into public.%1$I as tgt (%2$s) select %3$s from jsonb_populate_recordset(null::public.%1$I, $1) r '
        'on conflict (id) do update set %4$s where (to_jsonb(tgt) - $2) is distinct from (to_jsonb(excluded) - $2)',
        v_t, v_cols, v_sel, v_set) using v_rows, v_ex2;

      if v_t = 'pos_repair_jobs' then
        update public.pos_repair_jobs j set warranty_of_id = r.warranty_of_id
          from jsonb_populate_recordset(null::public.pos_repair_jobs, v_rows) r
         where j.id = r.id and r.warranty_of_id is not null and j.warranty_of_id is distinct from r.warranty_of_id
           and exists (select 1 from public.pos_repair_jobs w where w.id = r.warranty_of_id and w.store_id = p_store_id);
      end if;
      if v_t = 'pos_staff' and v_new > 0 then
        v_warn := v_warn || jsonb_build_array(jsonb_build_object('code', 'staff_need_pin', 'table', v_t, 'count', v_new));
      end if;
      v_tables_out := v_tables_out || jsonb_build_object(v_t, jsonb_build_object('new', v_new, 'changed', v_changed, 'unchanged', v_unchanged));
    end loop;

    -- ── store_products: POS fields of products that still exist here ──
    -- (after pos_barcodes: updating store_products.barcode fires pos_sync_primary_barcode, which
    -- would otherwise create the primary barcode row under a new id first)
    v_rows := coalesce(p_data->'store_products', '[]'::jsonb);
    if jsonb_typeof(v_rows) <> 'array' then raise exception 'invalid:store_products' using errcode = 'P0001'; end if;
    if jsonb_array_length(v_rows) > 0 then
      if exists (select 1 from jsonb_array_elements(v_rows) r where r->>'store_id' is distinct from p_store_id::text) then
        raise exception 'foreign_store:store_products' using errcode = 'P0001';
      end if;
      select count(*) filter (where p.id is null),
             count(*) filter (where p.id is not null and public.pos_backup_product_fields(p) is distinct from public.pos_backup_product_fields(r)),
             count(*) filter (where p.id is not null and public.pos_backup_product_fields(p) is not distinct from public.pos_backup_product_fields(r))
        into v_skipped, v_changed, v_unchanged
        from jsonb_populate_recordset(null::public.store_products, v_rows) r
        left join public.store_products p on p.id = r.id and p.store_id = p_store_id;
      perform pos_stock_ctx('{"reason":"backup_restore"}'::jsonb);
      update public.store_products p set
          title = r.title, barcode = r.barcode, pos_price = r.pos_price, cost_price = r.cost_price,
          stock = r.stock, min_stock = r.min_stock, sale_unit = r.sale_unit,
          production_date = r.production_date, expiry_date = r.expiry_date,
          menu_category = r.menu_category, category = r.category, brand = r.brand, image = r.image
        from jsonb_populate_recordset(null::public.store_products, v_rows) r
       where p.id = r.id and p.store_id = p_store_id
         and public.pos_backup_product_fields(p) is distinct from public.pos_backup_product_fields(r);
      perform pos_stock_ctx('{}'::jsonb);
      v_tables_out := v_tables_out || jsonb_build_object('store_products',
        jsonb_build_object('new', 0, 'changed', v_changed, 'unchanged', v_unchanged, 'skipped', v_skipped));
      if v_skipped > 0 then
        v_warn := v_warn || jsonb_build_array(jsonb_build_object('code', 'products_missing', 'table', 'store_products', 'count', v_skipped));
      end if;
    end if;

    if not p_apply then raise exception 'dry run' using errcode = 'PB001'; end if;
  exception when sqlstate 'PB001' then
    null; -- rolled back to the sub-transaction start; v_* survive
  end;
  return jsonb_build_object('applied', p_apply, 'tables', v_tables_out, 'warnings', v_warn);
end $$;

CREATE OR REPLACE FUNCTION public.pos_stats(
  p_store_id uuid,
  p_from timestamptz DEFAULT NULL,
  p_to timestamptz DEFAULT NULL,
  p_tz text DEFAULT 'Africa/Algiers'
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_revenue numeric;
  v_sales_count integer;
  v_items_sold numeric;
  v_gross numeric;
  v_expenses numeric;
  v_chart jsonb;
  v_top_products jsonb;
  v_suppliers integer;
  v_po_count integer;
  v_po_cost numeric;
  v_top_suppliers jsonb;
  v_uncosted_units numeric;
  v_revenue_uncosted numeric;
BEGIN
  SELECT COALESCE(SUM(s.total_amount - s.discount), 0), COUNT(*)
    INTO v_revenue, v_sales_count
    FROM pos_sales s
   WHERE s.store_id = p_store_id
     AND s.cancelled_at IS NULL
     AND (p_from IS NULL OR s.sale_date >= p_from)
     AND (p_to IS NULL OR s.sale_date <= p_to);

  SELECT COALESCE(SUM(i.quantity), 0),
         COALESCE(SUM((i.price - COALESCE(i.unit_cost, 0)) * i.quantity - i.discount) FILTER (WHERE i.cost_known), 0),
         COALESCE(SUM(i.uncosted_qty + i.unknown_cost_qty) FILTER (WHERE NOT i.cost_known), 0),
         COALESCE(SUM(i.price * i.quantity - i.discount) FILTER (WHERE NOT i.cost_known), 0)
    INTO v_items_sold, v_gross, v_uncosted_units, v_revenue_uncosted
    FROM pos_sale_items i
    JOIN pos_sales s ON s.id = i.sale_id
   WHERE s.store_id = p_store_id
     AND s.cancelled_at IS NULL
     AND (p_from IS NULL OR s.sale_date >= p_from)
     AND (p_to IS NULL OR s.sale_date <= p_to);

  v_gross := v_gross - COALESCE((
    SELECT SUM(s.discount) FROM pos_sales s
     WHERE s.store_id = p_store_id
       AND s.cancelled_at IS NULL
       AND (p_from IS NULL OR s.sale_date >= p_from)
       AND (p_to IS NULL OR s.sale_date <= p_to)), 0);

  SELECT COALESCE(SUM(e.amount), 0) INTO v_expenses
    FROM pos_expenses e
   WHERE e.store_id = p_store_id
     AND (p_from IS NULL OR e.expense_date >= p_from)
     AND (p_to IS NULL OR e.expense_date <= p_to);

  SELECT COALESCE(jsonb_agg(jsonb_build_object('date', d.day, 'total', round(d.total, 2)) ORDER BY d.day), '[]'::jsonb)
    INTO v_chart
    FROM (
      SELECT to_char((s.sale_date AT TIME ZONE p_tz)::date, 'YYYY-MM-DD') AS day,
             SUM(s.total_amount - s.discount) AS total
        FROM pos_sales s
       WHERE s.store_id = p_store_id
         AND s.cancelled_at IS NULL
         AND (p_from IS NULL OR s.sale_date >= p_from)
         AND (p_to IS NULL OR s.sale_date <= p_to)
       GROUP BY 1
    ) d;

  SELECT COALESCE(jsonb_agg(jsonb_build_object('name', t.name, 'quantity', t.qty) ORDER BY t.qty DESC, t.name), '[]'::jsonb)
    INTO v_top_products
    FROM (
      SELECT (array_agg(i.product_title ORDER BY s.sale_date DESC))[1] AS name,
             SUM(i.quantity) AS qty
        FROM pos_sale_items i
        JOIN pos_sales s ON s.id = i.sale_id
       WHERE s.store_id = p_store_id
         AND s.cancelled_at IS NULL
         AND (p_from IS NULL OR s.sale_date >= p_from)
         AND (p_to IS NULL OR s.sale_date <= p_to)
       GROUP BY COALESCE(i.product_id::text, i.product_title)
      HAVING SUM(i.quantity) > 0
       ORDER BY SUM(i.quantity) DESC
       LIMIT 5
    ) t;

  SELECT COUNT(*) INTO v_suppliers FROM pos_suppliers WHERE store_id = p_store_id;

  SELECT COUNT(*), COALESCE(SUM(o.total_cost), 0)
    INTO v_po_count, v_po_cost
    FROM pos_purchase_orders o
   WHERE o.store_id = p_store_id
     AND (p_from IS NULL OR o.order_date >= p_from)
     AND (p_to IS NULL OR o.order_date <= p_to);

  SELECT COALESCE(jsonb_agg(jsonb_build_object('name', t.name, 'total', round(t.total, 2)) ORDER BY t.total DESC, t.name), '[]'::jsonb)
    INTO v_top_suppliers
    FROM (
      SELECT sp.name, SUM(o.total_cost) AS total
        FROM pos_purchase_orders o
        JOIN pos_suppliers sp ON sp.id = o.supplier_id
       WHERE o.store_id = p_store_id
         AND (p_from IS NULL OR o.order_date >= p_from)
         AND (p_to IS NULL OR o.order_date <= p_to)
       GROUP BY sp.id, sp.name
      HAVING SUM(o.total_cost) > 0
       ORDER BY SUM(o.total_cost) DESC
       LIMIT 5
    ) t;

  RETURN jsonb_build_object(
    'uncosted_units', v_uncosted_units,
    'revenue_uncosted', round(v_revenue_uncosted, 2),
    'total_revenue', round(v_revenue, 2),
    'total_sales', v_sales_count,
    'total_items_sold', round(v_items_sold, 3),
    'total_expenses', round(v_expenses, 2),
    'total_profit', round(v_gross - v_expenses, 2),
    'sales_chart_data', v_chart,
    'top_products', v_top_products,
    'total_suppliers', v_suppliers,
    'total_purchase_orders', v_po_count,
    'total_po_cost', round(v_po_cost, 2),
    'top_suppliers', v_top_suppliers
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.pos_zakat_figures(p_store_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'inventory_cost', COALESCE((
      SELECT round(SUM(b.remaining_qty * COALESCE(b.unit_cost, NULLIF(p.cost_price, 0), p.pos_price, p.price, 0)), 2)
        FROM pos_stock_batches b JOIN store_products p ON p.id = b.product_id
       WHERE b.store_id = p_store_id AND b.remaining_qty > 0), 0),
    'inventory_retail', COALESCE((
      SELECT round(SUM(p.stock * COALESCE(p.pos_price, p.price, 0)), 2)
        FROM store_products p WHERE p.store_id = p_store_id AND p.stock > 0), 0),
    'products_in_stock', (SELECT COUNT(*) FROM store_products p WHERE p.store_id = p_store_id AND p.stock > 0),
    'products_missing_cost', (
      SELECT COUNT(DISTINCT b.product_id) FROM pos_stock_batches b
       WHERE b.store_id = p_store_id AND b.remaining_qty > 0 AND b.unit_cost IS NULL),
    'receivables', COALESCE((SELECT SUM(c.balance) FROM pos_customers c WHERE c.store_id = p_store_id AND c.balance > 0), 0),
    'customers_owing', (SELECT COUNT(*) FROM pos_customers c WHERE c.store_id = p_store_id AND c.balance > 0),
    'supplier_debts', COALESCE((SELECT SUM(s.balance) FROM pos_suppliers s WHERE s.store_id = p_store_id AND s.balance > 0), 0),
    'suppliers_owed', (SELECT COUNT(*) FROM pos_suppliers s WHERE s.store_id = p_store_id AND s.balance > 0)
  );
$$;


NOTIFY pgrst, 'reload schema';
