\set ON_ERROR_STOP on
BEGIN;
INSERT INTO auth.users (id) VALUES ('a5000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
INSERT INTO users (id) VALUES ('a5000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
INSERT INTO stores (id, owner_id, name) VALUES ('b5000000-0000-0000-0000-000000000001', 'a5000000-0000-0000-0000-000000000001', 'Two tills shop');
INSERT INTO store_products (id, store_id, title, price, pos_price, stock, sale_unit) VALUES
  ('c5000000-0000-0000-0000-000000000001', 'b5000000-0000-0000-0000-000000000001', 'Milk', 120, 110, 3, 'each');
SELECT pos_device_register('b5000000-0000-0000-0000-000000000001', 'e5000000-0000-0000-0000-000000000001', 'till one', NULL);
SELECT pos_device_register('b5000000-0000-0000-0000-000000000001', 'e5000000-0000-0000-0000-000000000002', 'till two', NULL);

CREATE TEMP TABLE r (name text, v jsonb);
CREATE FUNCTION pg_temp.sale(p_device uuid, p_id uuid, p_at timestamptz, p_receipt text, p_qty numeric)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT pos_complete_sale_offline('b5000000-0000-0000-0000-000000000001', NULL, 'a5000000-0000-0000-0000-000000000001',
    p_device, p_id, p_at, p_receipt,
    jsonb_build_array(jsonb_build_object('product_id', 'c5000000-0000-0000-0000-000000000001', 'quantity', p_qty, 'price', 110, 'title', 'Milk')),
    'cash', NULL, NULL, 0, NULL)
$$;
CREATE FUNCTION pg_temp.ok(label text, cond boolean) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF cond IS NOT TRUE THEN RAISE EXCEPTION 'SCENARIO FAILED: %', label; END IF; RAISE NOTICE 'ok: %', label; END $$;

-- 1. The two tills got different codes, so their receipt numbers cannot collide.
SELECT pg_temp.ok('codes 1 and 2', (SELECT array_agg(code ORDER BY code) = ARRAY[1, 2] FROM pos_devices WHERE store_id = 'b5000000-0000-0000-0000-000000000001'));

-- 2. Both tills, cut off from each other, sell 2 of the last 3 units. Each sale is recorded; stock ends at -1 (oversell is allowed).
INSERT INTO r SELECT 't1', pg_temp.sale('e5000000-0000-0000-0000-000000000001', 'f5000000-0000-0000-0000-000000000001', now() - interval '5 hours', '1-000001', 2);
INSERT INTO r SELECT 't2', pg_temp.sale('e5000000-0000-0000-0000-000000000002', 'f5000000-0000-0000-0000-000000000002', now() - interval '4 hours', '2-000001', 2);
SELECT pg_temp.ok('stock 3 -> -1', (SELECT stock = -1 FROM store_products WHERE id = 'c5000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('two sales, two receipts, own devices', (SELECT count(*) = 2 AND count(DISTINCT receipt_no) = 2
  AND count(*) FILTER (WHERE receipt_no = '1-000001' AND device_id = 'e5000000-0000-0000-0000-000000000001') = 1
  AND count(*) FILTER (WHERE receipt_no = '2-000001' AND device_id = 'e5000000-0000-0000-0000-000000000002') = 1
  FROM pos_sales WHERE store_id = 'b5000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('neither was renumbered', (SELECT NOT (v->>'renumbered')::boolean FROM r WHERE name = 't1') AND (SELECT NOT (v->>'renumbered')::boolean FROM r WHERE name = 't2'));
SELECT pg_temp.ok('the second till is told it sold past zero', (SELECT jsonb_array_length(v->'warnings') = 1 FROM r WHERE name = 't2'));

-- 3. Times are kept as the tills reported them (already corrected for a wrong clock by the server before the call).
SELECT pg_temp.ok('sale dates kept', (SELECT bool_and(CASE id
    WHEN 'f5000000-0000-0000-0000-000000000001' THEN sale_date < now() - interval '4 hours 50 minutes'
    ELSE sale_date < now() - interval '3 hours 50 minutes' AND sale_date > now() - interval '4 hours 10 minutes' END) FROM pos_sales WHERE store_id = 'b5000000-0000-0000-0000-000000000001'));

-- 4. A rescue file for till two arrives after till two had synced by itself: the same sale id is a duplicate, nothing moves.
INSERT INTO r SELECT 't2again', pg_temp.sale('e5000000-0000-0000-0000-000000000002', 'f5000000-0000-0000-0000-000000000002', now() - interval '4 hours', '2-000001', 2);
SELECT pg_temp.ok('duplicate answered', (SELECT (v->>'duplicate')::boolean FROM r WHERE name = 't2again'));
SELECT pg_temp.ok('stock still -1, still two sales', (SELECT stock = -1 FROM store_products WHERE id = 'c5000000-0000-0000-0000-000000000001')
  AND (SELECT count(*) = 2 FROM pos_sales WHERE store_id = 'b5000000-0000-0000-0000-000000000001'));

-- 5. A sale from five days ago (a till that was cut off that long) is kept at its own date.
INSERT INTO r SELECT 't1old', pg_temp.sale('e5000000-0000-0000-0000-000000000001', 'f5000000-0000-0000-0000-000000000003', now() - interval '5 days', '1-000002', 1);
SELECT pg_temp.ok('old sale dated 5 days ago', (SELECT sale_date < now() - interval '4 days 23 hours' FROM pos_sales WHERE id = 'f5000000-0000-0000-0000-000000000003'));
ROLLBACK;
