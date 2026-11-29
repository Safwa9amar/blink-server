-- Blink POS — sales domain (agent D1). Idempotent.
-- One atomic till sale: prices read from store_products inside the transaction,
-- stock decremented with row locks, customer balance incremented for credit.
-- Port of safwanPos src/app/pos/actions.ts `completeSale`.
--
-- Errors are raised as 'POS|<code>|<message>' (codes: empty_cart, invalid_quantity,
-- product_not_found, insufficient_stock, customer_required, customer_not_found,
-- credit_limit) and mapped to 400 by the route.

CREATE OR REPLACE FUNCTION public.pos_complete_sale(
  p_store_id      uuid,
  p_staff_id      uuid,
  p_actor_user_id uuid,
  p_items         jsonb,            -- [{ "product_id": uuid, "quantity": number }]
  p_payment_type  pos_payment_type,
  p_customer_id   uuid DEFAULT NULL,
  p_amount_paid   numeric DEFAULT NULL,
  p_discount      numeric DEFAULT 0,
  p_due_date      timestamptz DEFAULT NULL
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
  v_stock_before jsonb;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'POS|empty_cart|Cart is empty';
  END IF;

  -- Duplicate lines are merged so the stock guard sees the true demand per
  -- product; rows are locked (ordered, deadlock-safe) and priced/stocked
  -- inside this transaction.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_items) e
    WHERE (e->>'quantity') IS NULL OR (e->>'quantity')::numeric <= 0
  ) THEN
    RAISE EXCEPTION 'POS|invalid_quantity|Quantity must be greater than zero';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'product_id', l.id, 'qty', l.qty, 'title', l.title, 'price', l.price,
           'cost', l.cost_price, 'stock', l.stock, 'line_total', round(l.price * l.qty, 2)
         ) ORDER BY l.id), '[]'::jsonb)
    INTO v_lines
  FROM (
    SELECT sp.id, sp.title, sp.stock, sp.cost_price, round(coalesce(sp.pos_price, sp.price), 2) AS price, m.qty
    FROM public.store_products sp
    JOIN (
      SELECT (e->>'product_id')::uuid AS product_id, sum(round((e->>'quantity')::numeric, 3)) AS qty
      FROM jsonb_array_elements(p_items) e GROUP BY 1
    ) m ON m.product_id = sp.id
    WHERE sp.store_id = p_store_id
    ORDER BY sp.id
    FOR UPDATE OF sp
  ) l;

  IF jsonb_array_length(v_lines) <> (
    SELECT count(DISTINCT (e->>'product_id')::uuid) FROM jsonb_array_elements(p_items) e
  ) THEN
    RAISE EXCEPTION 'POS|product_not_found|One or more products in the cart could not be found.';
  END IF;

  SELECT coalesce(sum((x->>'line_total')::numeric), 0) INTO v_total FROM jsonb_array_elements(v_lines) x;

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

  -- Stock guard (rows are locked, so this cannot race another terminal).
  FOR r IN
    SELECT x->>'title' AS title, (x->>'stock')::numeric AS stock, (x->>'qty')::numeric AS qty
    FROM jsonb_array_elements(v_lines) x WHERE (x->>'stock')::numeric < (x->>'qty')::numeric
    ORDER BY 1 LIMIT 1
  LOOP
    RAISE EXCEPTION 'POS|insufficient_stock|Not enough stock for %. Available: %, requested: %.',
      r.title, trim_scale(r.stock), trim_scale(r.qty);
  END LOOP;

  UPDATE public.store_products sp SET stock = round(sp.stock - (x->>'qty')::numeric, 3)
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
  SELECT p_store_id, v_sale_id, (x->>'product_id')::uuid, x->>'title', (x->>'qty')::numeric,
         (x->>'price')::numeric, 0, (x->>'cost')::numeric
  FROM jsonb_array_elements(v_lines) x;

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

REVOKE EXECUTE ON FUNCTION public.pos_complete_sale(uuid, uuid, uuid, jsonb, pos_payment_type, uuid, numeric, numeric, timestamptz)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_complete_sale(uuid, uuid, uuid, jsonb, pos_payment_type, uuid, numeric, numeric, timestamptz)
  TO service_role;

-- Delete a sale (owner/manager): put the stock back, reverse the customer's
-- balance for the credit part (net of discount, same figure the sale added),
-- then delete the sale (its lines cascade). Port of safwanPos reports `deleteSale`.
-- Raises 'POS|not_found|...' when the sale is not in this store.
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
  FROM (SELECT product_id, sum(quantity) AS qty FROM public.pos_sale_items
        WHERE sale_id = s.id AND product_id IS NOT NULL GROUP BY product_id) i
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
