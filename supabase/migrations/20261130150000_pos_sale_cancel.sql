-- Blink POS — cancel / refund a sale instead of deleting it. Idempotent.
--
-- A cancelled sale keeps its row and lines (audit trail, receipt reprint) but is
-- excluded from every revenue / profit / count figure (cancelled_at IS NULL).
-- pos_cancel_sale restores stock exactly like pos_delete_sale (kept, no longer used),
-- reverses the credit debt without ever taking the customer balance below 0, and
-- records what the shop owes back in cash:
--   refund_cash   = amount_paid (taken at the till for this sale)
--                 + the part of the credit debt the customer already settled since
--                   (balance was smaller than the debt)
--   refund_credit = the debt actually removed from the customer's balance
-- Error codes: not_found, already_cancelled, invalid_reason.

ALTER TABLE public.pos_sales
  ADD COLUMN IF NOT EXISTS cancelled_at          timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by_staff_id uuid REFERENCES public.pos_staff(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS cancelled_by_name     text,
  ADD COLUMN IF NOT EXISTS cancel_reason         text,
  ADD COLUMN IF NOT EXISTS cancel_note           text,
  ADD COLUMN IF NOT EXISTS refund_cash           numeric(12,2),
  ADD COLUMN IF NOT EXISTS refund_credit         numeric(12,2);

DO $$ BEGIN
  ALTER TABLE public.pos_sales ADD CONSTRAINT pos_sales_cancel_reason_check
    CHECK (cancel_reason IS NULL OR cancel_reason IN ('mistake','customer_return','wrong_items','duplicate','other'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_pos_sales_store_date_active
  ON public.pos_sales(store_id, sale_date DESC) WHERE cancelled_at IS NULL;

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

REVOKE EXECUTE ON FUNCTION public.pos_cancel_sale(uuid, uuid, text, text, uuid, text) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_cancel_sale(uuid, uuid, text, text, uuid, text) TO service_role;

-- ─── pos_stats: cancelled sales no longer count (revenue, profit, items, chart, top products) ───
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
BEGIN
  SELECT COALESCE(SUM(s.total_amount - s.discount), 0), COUNT(*)
    INTO v_revenue, v_sales_count
    FROM pos_sales s
   WHERE s.store_id = p_store_id
     AND s.cancelled_at IS NULL
     AND (p_from IS NULL OR s.sale_date >= p_from)
     AND (p_to IS NULL OR s.sale_date <= p_to);

  SELECT COALESCE(SUM(i.quantity), 0),
         COALESCE(SUM((i.price - COALESCE(i.unit_cost, 0)) * i.quantity - i.discount), 0)
    INTO v_items_sold, v_gross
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

REVOKE EXECUTE ON FUNCTION public.pos_stats(uuid, timestamptz, timestamptz, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_stats(uuid, timestamptz, timestamptz, text) TO service_role;
