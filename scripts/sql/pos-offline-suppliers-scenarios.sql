\set ON_ERROR_STOP on
BEGIN;
INSERT INTO auth.users (id) VALUES ('a0000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
INSERT INTO users (id) VALUES ('a0000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
INSERT INTO stores (id, owner_id, name) VALUES ('b0000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001', 'Scenario shop');
INSERT INTO store_products (id, store_id, title, price, pos_price, stock, sale_unit) VALUES
  ('c0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'Milk', 120, 110, 10, 'each'),
  ('c0000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', 'Rice', 200, 190, 0, 'each'),
  ('c0000000-0000-0000-0000-000000000003', 'b0000000-0000-0000-0000-000000000001', 'Twin of Rice (live function)', 200, 190, 0, 'each');
INSERT INTO pos_suppliers (id, store_id, name, phone, balance) VALUES
  ('d0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'Acme', '0550', 100);

CREATE FUNCTION pg_temp.ok(label text, cond boolean) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF cond IS NOT TRUE THEN RAISE EXCEPTION 'SCENARIO FAILED: %', label; END IF; RAISE NOTICE 'ok: %', label; END $$;
CREATE FUNCTION pg_temp.hours_ago(h numeric) RETURNS timestamptz LANGUAGE sql AS $$ SELECT now() - make_interval(secs => h * 3600) $$;
CREATE TEMP TABLE r (name text, v jsonb);

-- 1. A payment made on a till: its id is kept, the balance goes down, the date is when it happened.
INSERT INTO r SELECT 's1', pos_supplier_payment_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000001',
  'f2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 30, 'cash', pg_temp.hours_ago(4), NULL, 'a0000000-0000-0000-0000-000000000001');
SELECT pg_temp.ok('s1 payment id kept, dated 4 h ago', (SELECT amount = 30 AND payment_date < now() - interval '3 hours 59 minutes' FROM pos_supplier_payments WHERE id = 'f2000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('s1 balance 100 -> 70', (SELECT balance = 70 FROM pos_suppliers WHERE id = 'd0000000-0000-0000-0000-000000000001'));
INSERT INTO r SELECT 's1b', pos_supplier_payment_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000001',
  'f2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 30, 'cash', pg_temp.hours_ago(4), NULL, NULL);
SELECT pg_temp.ok('s1 repeat is a duplicate and moves nothing', (SELECT (v->>'duplicate')::boolean FROM r WHERE name = 's1b') AND (SELECT balance = 70 FROM pos_suppliers WHERE id = 'd0000000-0000-0000-0000-000000000001'));

-- 2. A payment bigger than the balance: allowed (spec: recorded, a balance below zero is flagged by the handler).
INSERT INTO r SELECT 's2', pos_supplier_payment_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000002',
  'f2000000-0000-0000-0000-000000000002', 'd0000000-0000-0000-0000-000000000001', 100, NULL, now(), NULL, NULL);
SELECT pg_temp.ok('s2 balance below zero is recorded and reported', (SELECT (v->>'balance')::numeric = -30 FROM r WHERE name = 's2'));

-- 3. Direct purchase: id kept, stock up, a batch and movement dated then.
INSERT INTO r SELECT 's3', pos_direct_purchase_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000003',
  'f3000000-0000-0000-0000-000000000001', 'Corner shop', NULL,
  '[{"product_id":"c0000000-0000-0000-0000-000000000002","quantity":6,"cost_price":150}]', pg_temp.hours_ago(6), NULL, NULL);
SELECT pg_temp.ok('s3 id kept, total 900, dated', (SELECT total_cost = 900 AND purchase_date < now() - interval '5 hours 59 minutes' FROM pos_direct_purchases WHERE id = 'f3000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('s3 stock 0 -> 6, cost 150', (SELECT stock = 6 AND cost_price = 150 FROM store_products WHERE id = 'c0000000-0000-0000-0000-000000000002'));
SELECT pg_temp.ok('s3 batch and movement dated 6 h ago', (SELECT count(*) = 1 FROM pos_stock_batches WHERE source = 'direct_purchase' AND source_id = 'f3000000-0000-0000-0000-000000000001' AND received_at < now() - interval '5 hours 59 minutes' AND unit_cost = 150)
  AND (SELECT count(*) = 1 FROM pos_stock_movements WHERE ref_type = 'direct_purchase' AND ref_id = 'f3000000-0000-0000-0000-000000000001' AND created_at < now() - interval '5 hours 59 minutes'));
-- the same purchase through the live function: same stock, same cost, same batch cost (parity)
SELECT pos_direct_purchase_create('b0000000-0000-0000-0000-000000000001', 'Corner shop', NULL,
  '[{"product_id":"c0000000-0000-0000-0000-000000000003","quantity":6,"cost_price":150}]', NULL, NULL);
SELECT pg_temp.ok('s3 parity with the live function', (SELECT a.stock = b.stock AND a.cost_price = b.cost_price FROM store_products a, store_products b WHERE a.id = 'c0000000-0000-0000-0000-000000000002' AND b.id = 'c0000000-0000-0000-0000-000000000003')
  AND (SELECT (SELECT unit_cost FROM pos_stock_batches WHERE product_id = 'c0000000-0000-0000-0000-000000000002' AND source = 'direct_purchase') = (SELECT unit_cost FROM pos_stock_batches WHERE product_id = 'c0000000-0000-0000-0000-000000000003' AND source = 'direct_purchase')));

-- 4. Purchase order, not received: id kept, pending, balance untouched, ordered 3 h ago.
INSERT INTO r SELECT 's4', pos_po_create_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000004', 'f4000000-0000-0000-0000-000000000001',
  'd0000000-0000-0000-0000-000000000001', pg_temp.hours_ago(3), NULL, 'weekly',
  '[{"product_id":"c0000000-0000-0000-0000-000000000001","quantity":10,"cost_price":80}]', false, NULL, NULL, NULL);
SELECT pg_temp.ok('s4 id kept, pending, ordered 3 h ago', (SELECT status = 'pending' AND total_cost = 800 AND order_date < now() - interval '2 hours 59 minutes' FROM pos_purchase_orders WHERE id = 'f4000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('s4 balance unchanged', (SELECT balance = -30 FROM pos_suppliers WHERE id = 'd0000000-0000-0000-0000-000000000001'));

-- 5. Receive 4 of the 10, by product: stock +4, supplier charged 320, batch dated, status partial.
INSERT INTO r SELECT 's5', pos_po_receive_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000005', 'f4000000-0000-0000-0000-000000000001',
  '[{"product_id":"c0000000-0000-0000-0000-000000000001","received_now":4}]', pg_temp.hours_ago(2));
SELECT pg_temp.ok('s5 stock 10 -> 14', (SELECT stock = 14 FROM store_products WHERE id = 'c0000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('s5 charged 320 and partially received', (SELECT balance = 290 FROM pos_suppliers WHERE id = 'd0000000-0000-0000-0000-000000000001') AND (SELECT status = 'partially_received' FROM pos_purchase_orders WHERE id = 'f4000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('s5 batch dated 2 h ago at cost 80', (SELECT count(*) = 1 FROM pos_stock_batches WHERE source = 'purchase_order' AND source_id = 'f4000000-0000-0000-0000-000000000001' AND unit_cost = 80 AND received_at < now() - interval '1 hour 59 minutes'));

-- 6. Receiving more than was ordered is refused with the live code; nothing is left behind.
DO $$ BEGIN
  PERFORM pos_po_receive_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000006', 'f4000000-0000-0000-0000-000000000001',
    '[{"product_id":"c0000000-0000-0000-0000-000000000001","received_now":7}]', now());
  RAISE EXCEPTION 'SCENARIO FAILED: over-receive accepted';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%code:over_receive%' THEN RAISE; END IF;
  RAISE NOTICE 'ok: s6 over-receive refused';
END $$;

-- 7. A product that is not on the order: item_not_found.
DO $$ BEGIN
  PERFORM pos_po_receive_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000007', 'f4000000-0000-0000-0000-000000000001',
    '[{"product_id":"c0000000-0000-0000-0000-000000000002","received_now":1}]', now());
  RAISE EXCEPTION 'SCENARIO FAILED: unknown line accepted';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%code:item_not_found%' THEN RAISE; END IF;
  RAISE NOTICE 'ok: s7 unknown line refused';
END $$;

-- 8. Created and received now, paid in part: one transaction, dated, balance and payment right.
INSERT INTO r SELECT 's8', pos_po_create_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000008', 'f4000000-0000-0000-0000-000000000002',
  'd0000000-0000-0000-0000-000000000001', pg_temp.hours_ago(1), NULL, NULL,
  '[{"product_id":"c0000000-0000-0000-0000-000000000001","quantity":5,"cost_price":90}]', true, '{"mode":"partial","amount":100}', NULL, NULL);
SELECT pg_temp.ok('s8 completed, stock 14 -> 19', (SELECT status = 'completed' FROM pos_purchase_orders WHERE id = 'f4000000-0000-0000-0000-000000000002') AND (SELECT stock = 19 FROM store_products WHERE id = 'c0000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('s8 balance 290 + 450 - 100 = 640', (SELECT balance = 640 FROM pos_suppliers WHERE id = 'd0000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('s8 the payment is dated like the order', (SELECT count(*) = 1 FROM pos_supplier_payments WHERE notes = 'Order received' AND payment_date < now() - interval '59 minutes'));

-- 9. The id trigger is inert for the live app: a normal create still gets its own id.
SELECT pg_temp.ok('s9 live create unaffected', (SELECT pos_purchase_order_create('b0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', NULL, NULL,
  '[{"product_id":"c0000000-0000-0000-0000-000000000001","quantity":1,"cost_price":1}]', NULL, NULL)) IS NOT NULL);

-- 10. Deleting a supplier / payment / order / direct purchase leaves a tombstone for the tills.
DELETE FROM pos_supplier_payments WHERE id = 'f2000000-0000-0000-0000-000000000002';
SELECT pg_temp.ok('s10 payment tombstone', EXISTS (SELECT 1 FROM pos_tombstones WHERE table_name = 'pos_supplier_payments' AND row_id = 'f2000000-0000-0000-0000-000000000002'));
DELETE FROM pos_direct_purchases WHERE id = 'f3000000-0000-0000-0000-000000000001';
SELECT pg_temp.ok('s10 direct purchase tombstone', EXISTS (SELECT 1 FROM pos_tombstones WHERE table_name = 'pos_direct_purchases' AND row_id = 'f3000000-0000-0000-0000-000000000001'));

ROLLBACK;
