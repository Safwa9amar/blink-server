-- Blink POS — finance / stats SQL helpers (domain D5). Read-only aggregates over the
-- pos_* tables; called by blink-server via supabaseAdmin.rpc (service role only).

-- ─── pos_person_sums: money in/out per typed person name ─────────────
-- source = 'income' (pos_capital_entries) | 'expense' (pos_expenses). The route
-- merges spellings ("hamza" / "Hamza") with the pure rules in src/lib/pos-finance.ts.
CREATE OR REPLACE FUNCTION public.pos_person_sums(p_store_id uuid)
RETURNS TABLE (source text, person_name text, total numeric)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT 'income'::text, c.person_name, COALESCE(SUM(c.amount), 0)
    FROM pos_capital_entries c
   WHERE c.store_id = p_store_id AND c.person_name IS NOT NULL
   GROUP BY c.person_name
  UNION ALL
  SELECT 'expense'::text, e.person_name, COALESCE(SUM(e.amount), 0)
    FROM pos_expenses e
   WHERE e.store_id = p_store_id AND e.person_name IS NOT NULL
   GROUP BY e.person_name;
$$;

REVOKE EXECUTE ON FUNCTION public.pos_person_sums(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_person_sums(uuid) TO service_role;

-- ─── pos_stats: the stats page / home dashboard figures ──────────────
-- Revenue  = Σ(total_amount - discount) over sales in range (total_amount is pre sale-discount).
-- Profit   = Σ((price - unit_cost) * qty - line discount) - Σ(sale discount) - expenses in range
--            (unit_cost = cost snapshot at sale time; null counts as 0, like the old "no purchase yet").
-- Days are bucketed in p_tz (store-local calendar day), not UTC.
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
     AND (p_from IS NULL OR s.sale_date >= p_from)
     AND (p_to IS NULL OR s.sale_date <= p_to);

  SELECT COALESCE(SUM(i.quantity), 0),
         COALESCE(SUM((i.price - COALESCE(i.unit_cost, 0)) * i.quantity - i.discount), 0)
    INTO v_items_sold, v_gross
    FROM pos_sale_items i
    JOIN pos_sales s ON s.id = i.sale_id
   WHERE s.store_id = p_store_id
     AND (p_from IS NULL OR s.sale_date >= p_from)
     AND (p_to IS NULL OR s.sale_date <= p_to);

  v_gross := v_gross - COALESCE((
    SELECT SUM(s.discount) FROM pos_sales s
     WHERE s.store_id = p_store_id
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
