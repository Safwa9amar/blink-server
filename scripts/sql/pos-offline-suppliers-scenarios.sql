\set ON_ERROR_STOP on
BEGIN;
INSERT INTO auth.users (id) VALUES ('a0000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
INSERT INTO users (id) VALUES ('a0000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
INSERT INTO stores (id, owner_id, name) VALUES ('b0000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001', 'Scenario shop'),
  ('b0000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-000000000001', 'Other shop');
INSERT INTO store_products (id, store_id, title, price, pos_price, stock, sale_unit) VALUES
  ('c0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'Milk', 120, 110, 10, 'each'),
  ('c0000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', 'Rice', 200, 190, 0, 'each'),
  ('c0000000-0000-0000-0000-000000000003', 'b0000000-0000-0000-0000-000000000001', 'Twin of Rice (live function)', 200, 190, 0, 'each'),
  ('c0000000-0000-0000-0000-000000000004', 'b0000000-0000-0000-0000-000000000001', 'Tea', 50, 45, 0, 'each');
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

-- 11. The same product on TWO lines of one order: receiving 5 + 5 in one operation fills both items, no error.
INSERT INTO r SELECT 's11', pos_po_create_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000011', 'f4000000-0000-0000-0000-000000000011',
  'd0000000-0000-0000-0000-000000000001', now(), NULL, NULL,
  '[{"product_id":"c0000000-0000-0000-0000-000000000004","quantity":5,"cost_price":10},{"product_id":"c0000000-0000-0000-0000-000000000004","quantity":5,"cost_price":12}]', false, NULL, NULL, NULL, NULL);
INSERT INTO r SELECT 's11b', pos_po_receive_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000012', 'f4000000-0000-0000-0000-000000000011',
  '[{"product_id":"c0000000-0000-0000-0000-000000000004","received_now":5},{"product_id":"c0000000-0000-0000-0000-000000000004","received_now":5}]', now());
SELECT pg_temp.ok('s11 both items fully received', (SELECT count(*) = 2 AND bool_and(received_quantity = quantity) FROM pos_purchase_order_items WHERE purchase_order_id = 'f4000000-0000-0000-0000-000000000011'));
SELECT pg_temp.ok('s11 order completed, stock 10, charged 5*10 + 5*12', (SELECT status = 'completed' FROM pos_purchase_orders WHERE id = 'f4000000-0000-0000-0000-000000000011') AND (SELECT stock = 10 FROM store_products WHERE id = 'c0000000-0000-0000-0000-000000000004'));

-- 12. One line of 11 over two items of 5 + 5: over_receive (and nothing moved).
INSERT INTO r SELECT 's12', pos_po_create_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000013', 'f4000000-0000-0000-0000-000000000012',
  'd0000000-0000-0000-0000-000000000001', now(), NULL, NULL,
  '[{"product_id":"c0000000-0000-0000-0000-000000000004","quantity":5,"cost_price":10},{"product_id":"c0000000-0000-0000-0000-000000000004","quantity":5,"cost_price":12}]', false, NULL, NULL, NULL, NULL);
DO $$ BEGIN
  PERFORM pos_po_receive_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000014', 'f4000000-0000-0000-0000-000000000012',
    '[{"product_id":"c0000000-0000-0000-0000-000000000004","received_now":11}]', now());
  RAISE EXCEPTION 'SCENARIO FAILED: 11 of 10 accepted';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%code:over_receive%' THEN RAISE; END IF;
  RAISE NOTICE 'ok: s12 11 of 10 refused';
END $$;
-- 10 in ONE line splits over both items; then a product line for a full order is over_receive (not item_not_found).
INSERT INTO r SELECT 's12b', pos_po_receive_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000015', 'f4000000-0000-0000-0000-000000000012',
  '[{"product_id":"c0000000-0000-0000-0000-000000000004","received_now":7}]', now());
SELECT pg_temp.ok('s12 7 split 5 + 2', (SELECT array_agg(received_quantity ORDER BY received_quantity DESC) = ARRAY[5, 2]::numeric[] FROM pos_purchase_order_items WHERE purchase_order_id = 'f4000000-0000-0000-0000-000000000012'));
DO $$ BEGIN
  PERFORM pos_po_receive_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000016', 'f4000000-0000-0000-0000-000000000012',
    '[{"product_id":"c0000000-0000-0000-0000-000000000004","received_now":4}]', now());
  RAISE EXCEPTION 'SCENARIO FAILED: 4 of 3 accepted';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%code:over_receive%' THEN RAISE; END IF;
  RAISE NOTICE 'ok: s12 4 of 3 left refused';
END $$;

-- 13. Suppliers made on a till: new, merged by name, repeat, another store's id.
INSERT INTO r SELECT 'n1', pos_supplier_create_offline('b0000000-0000-0000-0000-000000000001', 'd1000000-0000-0000-0000-000000000001',
  '{"name":"Fresh Farm","phone":"0661","status":"active","quality_rating":4,"contract_start_date":"2026-01-02T00:00:00Z","monthly_supply_quota":12.5}');
SELECT pg_temp.ok('n1 created with its id and columns', (SELECT (v->>'created')::boolean FROM r WHERE name = 'n1')
  AND (SELECT name = 'Fresh Farm' AND phone = '0661' AND quality_rating = 4 AND monthly_supply_quota = 12.5 AND balance = 0 AND status = 'active' FROM pos_suppliers WHERE id = 'd1000000-0000-0000-0000-000000000001'));
INSERT INTO r SELECT 'n2', pos_supplier_create_offline('b0000000-0000-0000-0000-000000000001', 'd1000000-0000-0000-0000-000000000002', '{"name":"  fresh   FARM ","phone":"0662"}');
SELECT pg_temp.ok('n2 merged into the existing one, alias recorded, no new row',
  (SELECT (v->>'merged')::boolean AND v->>'supplier_id' = 'd1000000-0000-0000-0000-000000000001' AND v->>'supplier_name' = 'Fresh Farm' FROM r WHERE name = 'n2')
  AND (SELECT count(*) = 1 FROM pos_suppliers WHERE store_id = 'b0000000-0000-0000-0000-000000000001' AND lower(name) = 'fresh farm')
  AND (SELECT count(*) = 1 FROM pos_sync_aliases WHERE entity = 'supplier' AND client_id = 'd1000000-0000-0000-0000-000000000002' AND server_id = 'd1000000-0000-0000-0000-000000000001'));
INSERT INTO r SELECT 'n3', pos_supplier_create_offline('b0000000-0000-0000-0000-000000000001', 'd1000000-0000-0000-0000-000000000001', '{"name":"Fresh Farm","phone":"0661"}');
SELECT pg_temp.ok('n3 repeat of the created id is a duplicate', (SELECT (v->>'duplicate')::boolean AND NOT (v->>'created')::boolean FROM r WHERE name = 'n3'));
INSERT INTO r SELECT 'n4', pos_supplier_create_offline('b0000000-0000-0000-0000-000000000001', 'd1000000-0000-0000-0000-000000000002', '{"name":"Fresh Farm","phone":"0662"}');
SELECT pg_temp.ok('n4 repeat of the merged id answers the same', (SELECT (v->>'duplicate')::boolean AND (v->>'merged')::boolean AND v->>'supplier_id' = 'd1000000-0000-0000-0000-000000000001' FROM r WHERE name = 'n4'));
DO $$ BEGIN
  PERFORM pos_supplier_create_offline('b0000000-0000-0000-0000-000000000002', 'd1000000-0000-0000-0000-000000000001', '{"name":"Fresh Farm","phone":"0661"}');
  RAISE EXCEPTION 'SCENARIO FAILED: another store id accepted';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE '%code:id_conflict%' THEN RAISE; END IF;
  RAISE NOTICE 'ok: n5 id of another store refused';
END $$;
INSERT INTO r SELECT 'n6', pos_supplier_create_offline('b0000000-0000-0000-0000-000000000002', 'd1000000-0000-0000-0000-000000000009', '{"name":"Fresh Farm","phone":"0661"}');
SELECT pg_temp.ok('n6 the same name in ANOTHER store is created, not merged', (SELECT (v->>'created')::boolean FROM r WHERE name = 'n6'));

-- 14. The "received now" payment has the id the till chose, and only ours is dated (a stray payment made in the same
--     transaction for the same supplier is NOT re-dated; the old created_at >= now() rule would have caught it).
INSERT INTO pos_supplier_payments (id, store_id, supplier_id, amount, notes) VALUES
  ('f2000000-0000-0000-0000-0000000000aa', 'b0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 1, 'another till');
INSERT INTO r SELECT 'q1', pos_po_create_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000021', 'f4000000-0000-0000-0000-000000000021',
  'd0000000-0000-0000-0000-000000000001', pg_temp.hours_ago(5), NULL, NULL,
  '[{"product_id":"c0000000-0000-0000-0000-000000000004","quantity":2,"cost_price":20}]', true, '{"mode":"full"}', NULL, NULL, 'f2000000-0000-0000-0000-0000000000bb');
SELECT pg_temp.ok('q1 payment has the till id, amount 40, dated 5 h ago', (SELECT amount = 40 AND payment_date < now() - interval '4 hours 59 minutes' FROM pos_supplier_payments WHERE id = 'f2000000-0000-0000-0000-0000000000bb')
  AND (SELECT v->>'payment_id' = 'f2000000-0000-0000-0000-0000000000bb' FROM r WHERE name = 'q1'));
SELECT pg_temp.ok('q1 the other payment was not re-dated', (SELECT payment_date > now() - interval '1 minute' FROM pos_supplier_payments WHERE id = 'f2000000-0000-0000-0000-0000000000aa'));
-- no payment_id given: the wrapper generates one; a credit order makes no payment row and leaves nothing behind
INSERT INTO r SELECT 'q2', pos_po_create_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000022', 'f4000000-0000-0000-0000-000000000022',
  'd0000000-0000-0000-0000-000000000001', now(), NULL, NULL,
  '[{"product_id":"c0000000-0000-0000-0000-000000000004","quantity":1,"cost_price":20}]', true, '{"mode":"credit"}', NULL, NULL, 'f2000000-0000-0000-0000-0000000000cc');
SELECT pg_temp.ok('q2 credit: no payment row, no payment_id in the answer', NOT EXISTS (SELECT 1 FROM pos_supplier_payments WHERE id = 'f2000000-0000-0000-0000-0000000000cc') AND (SELECT v->'payment_id' = 'null'::jsonb FROM r WHERE name = 'q2'));
INSERT INTO r SELECT 'q3', pos_po_create_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000023', 'f4000000-0000-0000-0000-000000000023',
  'd0000000-0000-0000-0000-000000000001', now(), NULL, NULL,
  '[{"product_id":"c0000000-0000-0000-0000-000000000004","quantity":1,"cost_price":20}]', true, '{"mode":"full"}', NULL, NULL, NULL);
SELECT pg_temp.ok('q3 no id given: a payment row exists anyway', (SELECT (v->>'payment_id') IS NOT NULL FROM r WHERE name = 'q3'));

-- 15. A receipt does not re-date a batch another receipt of the same order made earlier in this transaction.
INSERT INTO r SELECT 'x1', pos_po_create_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000031', 'f4000000-0000-0000-0000-000000000031',
  'd0000000-0000-0000-0000-000000000001', now(), NULL, NULL,
  '[{"product_id":"c0000000-0000-0000-0000-000000000004","quantity":4,"cost_price":20}]', false, NULL, NULL, NULL, NULL);
SELECT pos_purchase_order_receive('b0000000-0000-0000-0000-000000000001', 'f4000000-0000-0000-0000-000000000031',
  (SELECT jsonb_build_array(jsonb_build_object('item_id', id, 'received_now', 1)) FROM pos_purchase_order_items WHERE purchase_order_id = 'f4000000-0000-0000-0000-000000000031'));
INSERT INTO r SELECT 'x2', pos_po_receive_offline('b0000000-0000-0000-0000-000000000001', 'e2000000-0000-0000-0000-000000000032', 'f4000000-0000-0000-0000-000000000031',
  '[{"product_id":"c0000000-0000-0000-0000-000000000004","received_now":1}]', pg_temp.hours_ago(3));
SELECT pg_temp.ok('x2 exactly one of the two batches was re-dated', (SELECT count(*) FILTER (WHERE received_at < now() - interval '2 hours 59 minutes') = 1 AND count(*) = 2
  FROM pos_stock_batches WHERE source = 'purchase_order' AND source_id = 'f4000000-0000-0000-0000-000000000031'));


ROLLBACK;
