\set ON_ERROR_STOP on
BEGIN;
INSERT INTO auth.users (id) VALUES ('a0000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
INSERT INTO users (id) VALUES ('a0000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
INSERT INTO stores (id, owner_id, name) VALUES ('b0000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001', 'Scenario shop');
INSERT INTO store_products (id, store_id, title, price, pos_price, stock, sale_unit) VALUES
  ('c0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'Milk', 120, 110, 10, 'each'),
  ('c0000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', 'Rice', 200, NULL, 2.5, 'kg');
INSERT INTO pos_customers (id, store_id, name, balance, credit_limit) VALUES
  ('d0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'Karim', 100, 300);
SELECT pos_device_register('b0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000001', 'ua', NULL);

CREATE TEMP TABLE r (name text, v jsonb);
CREATE FUNCTION pg_temp.sale(p_id uuid, p_receipt text, p_items jsonb, p_pay pos_payment_type, p_cust uuid DEFAULT NULL, p_paid numeric DEFAULT NULL, p_disc numeric DEFAULT 0)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT pos_complete_sale_offline('b0000000-0000-0000-0000-000000000001', NULL, 'a0000000-0000-0000-0000-000000000001',
    'e0000000-0000-0000-0000-000000000001', p_id, now() - interval '3 hours', p_receipt, p_items, p_pay, p_cust, p_paid, p_disc, NULL)
$$;
CREATE FUNCTION pg_temp.ok(label text, cond boolean) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF cond IS NOT TRUE THEN RAISE EXCEPTION 'SCENARIO FAILED: %', label; END IF; RAISE NOTICE 'ok: %', label; END $$;

-- 1. Cash sale at the catalog price: recorded, no flags, stock moves, time and number kept.
INSERT INTO r SELECT 's1', pg_temp.sale('f0000000-0000-0000-0000-000000000001', '1-000001',
  '[{"product_id":"c0000000-0000-0000-0000-000000000001","quantity":2,"price":110,"title":"Milk"}]', 'cash');
SELECT pg_temp.ok('s1 total', (SELECT (v->>'total_amount')::numeric = 220 FROM r WHERE name = 's1'));
SELECT pg_temp.ok('s1 no flags', (SELECT v->'price_diffs' = '[]'::jsonb AND v->'missing_products' = '[]'::jsonb AND (v->>'over_limit')::boolean = false FROM r WHERE name = 's1'));
SELECT pg_temp.ok('s1 stock 10 -> 8', (SELECT stock = 8 FROM store_products WHERE id = 'c0000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('s1 row', (SELECT receipt_no = '1-000001' AND sold_offline AND device_id = 'e0000000-0000-0000-0000-000000000001'
  AND sale_date < now() - interval '2 hours' AND amount_paid = 220 FROM pos_sales WHERE id = 'f0000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('s1 movement logged', (SELECT count(*) = 1 FROM pos_stock_movements WHERE ref_type = 'sale' AND ref_id = 'f0000000-0000-0000-0000-000000000001'));

-- 2. The same sale again: answered as a duplicate, nothing moves.
INSERT INTO r SELECT 's2', pg_temp.sale('f0000000-0000-0000-0000-000000000001', '1-000001',
  '[{"product_id":"c0000000-0000-0000-0000-000000000001","quantity":2,"price":110,"title":"Milk"}]', 'cash');
SELECT pg_temp.ok('s2 duplicate', (SELECT (v->>'duplicate')::boolean AND v->>'receipt_no' = '1-000001' FROM r WHERE name = 's2'));
SELECT pg_temp.ok('s2 stock still 8', (SELECT stock = 8 FROM store_products WHERE id = 'c0000000-0000-0000-0000-000000000001'));

-- 3. Charged price differs from the catalog: recorded at the charged price, flagged.
INSERT INTO r SELECT 's3', pg_temp.sale('f0000000-0000-0000-0000-000000000003', '1-000002',
  '[{"product_id":"c0000000-0000-0000-0000-000000000001","quantity":1,"price":100,"title":"Milk"}]', 'card');
SELECT pg_temp.ok('s3 charged price kept', (SELECT price = 100 FROM pos_sale_items WHERE sale_id = 'f0000000-0000-0000-0000-000000000003'));
SELECT pg_temp.ok('s3 flagged', (SELECT jsonb_array_length(v->'price_diffs') = 1 AND (v->'price_diffs'->0->>'catalog')::numeric = 110 FROM r WHERE name = 's3'));

-- 4. Sold past zero by weight: allowed, warning returned.
INSERT INTO r SELECT 's4', pg_temp.sale('f0000000-0000-0000-0000-000000000004', '1-000003',
  '[{"product_id":"c0000000-0000-0000-0000-000000000002","quantity":3.25,"price":200,"title":"Rice"}]', 'cash');
SELECT pg_temp.ok('s4 stock negative', (SELECT stock = -0.75 FROM store_products WHERE id = 'c0000000-0000-0000-0000-000000000002'));
SELECT pg_temp.ok('s4 warning', (SELECT jsonb_array_length(v->'warnings') = 1 FROM r WHERE name = 's4'));

-- 5. Product deleted since: the line is kept by its title, flagged, no stock touched.
INSERT INTO r SELECT 's5', pg_temp.sale('f0000000-0000-0000-0000-000000000005', '1-000004',
  '[{"product_id":"c0000000-0000-0000-0000-00000000dead","quantity":1,"price":50,"title":"Old sweet"},{"product_id":"c0000000-0000-0000-0000-000000000001","quantity":1,"price":110,"title":"Milk"}]', 'cash');
SELECT pg_temp.ok('s5 two lines, one orphan', (SELECT count(*) = 2 AND count(*) FILTER (WHERE product_id IS NULL AND product_title = 'Old sweet') = 1 FROM pos_sale_items WHERE sale_id = 'f0000000-0000-0000-0000-000000000005'));
SELECT pg_temp.ok('s5 flagged, total 160', (SELECT jsonb_array_length(v->'missing_products') = 1 AND (v->>'total_amount')::numeric = 160 FROM r WHERE name = 's5'));

-- 6. Credit over the limit: recorded, balance moves, flagged (the online function would refuse).
INSERT INTO r SELECT 's6', pg_temp.sale('f0000000-0000-0000-0000-000000000006', '1-000005',
  '[{"product_id":"c0000000-0000-0000-0000-000000000001","quantity":3,"price":110,"title":"Milk"}]', 'credit', 'd0000000-0000-0000-0000-000000000001', 30);
SELECT pg_temp.ok('s6 over limit', (SELECT (v->>'over_limit')::boolean AND (v->>'debt')::numeric = 300 FROM r WHERE name = 's6'));
SELECT pg_temp.ok('s6 balance 100 -> 400', (SELECT balance = 400 FROM pos_customers WHERE id = 'd0000000-0000-0000-0000-000000000001'));

-- 7. Credit to a customer deleted since: sale kept without a customer, flagged with the unattached debt.
INSERT INTO r SELECT 's7', pg_temp.sale('f0000000-0000-0000-0000-000000000007', '1-000006',
  '[{"product_id":"c0000000-0000-0000-0000-000000000001","quantity":1,"price":110,"title":"Milk"}]', 'credit', 'd0000000-0000-0000-0000-00000000dead', 0);
SELECT pg_temp.ok('s7 customer missing', (SELECT (v->>'customer_missing')::boolean AND (v->>'debt')::numeric = 110 FROM r WHERE name = 's7'));
SELECT pg_temp.ok('s7 sale has no customer', (SELECT customer_id IS NULL FROM pos_sales WHERE id = 'f0000000-0000-0000-0000-000000000007'));

-- 8. A pack sold from the till's snapshot: contents leave stock, pack id kept only if the pack exists.
INSERT INTO r SELECT 's8', pg_temp.sale('f0000000-0000-0000-0000-000000000008', '1-000007',
  '[{"pack_id":"90000000-0000-0000-0000-000000000001","quantity":2,"price":300,"name":"Breakfast","items":[{"product_id":"c0000000-0000-0000-0000-000000000001","name":"Milk","quantity":1,"free_qty":1}]}]', 'cash');
SELECT pg_temp.ok('s8 stock 2 -> -2', (SELECT stock = -2 FROM store_products WHERE id = 'c0000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('s8 pack line', (SELECT pack_id IS NULL AND product_title = 'Breakfast' AND quantity = 2 AND price = 300 AND jsonb_array_length(pack_items) = 1 FROM pos_sale_items WHERE sale_id = 'f0000000-0000-0000-0000-000000000008'));

-- 9. A receipt number already used: the sale is still saved, renumbered and flagged.
INSERT INTO r SELECT 's9', pg_temp.sale('f0000000-0000-0000-0000-000000000009', '1-000001',
  '[{"product_id":"c0000000-0000-0000-0000-000000000002","quantity":1,"price":200,"title":"Rice"}]', 'cash');
SELECT pg_temp.ok('s9 renumbered', (SELECT (v->>'renumbered')::boolean AND v->>'receipt_no' = '1-000001-F0000000' FROM r WHERE name = 's9'));

-- 10. Discount and totals follow the online rules.
INSERT INTO r SELECT 's10', pg_temp.sale('f0000000-0000-0000-0000-000000000010', '1-000008',
  '[{"product_id":"c0000000-0000-0000-0000-000000000002","quantity":0.35,"price":249.99,"title":"Rice"}]', 'cash', NULL, NULL, 1000);
SELECT pg_temp.ok('s10 line rounded, discount clamped', (SELECT (v->>'total_amount')::numeric = 87.50 AND (v->>'discount')::numeric = 87.50 AND (v->>'final_amount')::numeric = 0 FROM r WHERE name = 's10'));

-- 11. Malformed operations are refused with a POS| error.
DO $$ BEGIN
  PERFORM pos_complete_sale_offline('b0000000-0000-0000-0000-000000000001', NULL, NULL, 'e0000000-0000-0000-0000-000000000001',
    'f0000000-0000-0000-0000-000000000011', now(), '1-000009', '[]'::jsonb, 'cash');
  RAISE EXCEPTION 'SCENARIO FAILED: empty cart accepted';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE 'POS|empty_cart|%' THEN RAISE; END IF;
  RAISE NOTICE 'ok: s11 empty cart refused';
END $$;

-- 12. An offline sale can be cancelled with the online function: stock and the debt come back.
SELECT pos_cancel_sale('b0000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000006', 'mistake', NULL, NULL, 'Owner');
SELECT pg_temp.ok('s12 balance 400 -> 100', (SELECT balance = 100 FROM pos_customers WHERE id = 'd0000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('s12 cancelled', (SELECT cancelled_at IS NOT NULL FROM pos_sales WHERE id = 'f0000000-0000-0000-0000-000000000006'));

-- 13. Retry after a lost answer: the duplicate answer still carries the flags of the first one.
INSERT INTO r SELECT 's13a', pg_temp.sale('f0000000-0000-0000-0000-000000000013', '1-000010',
  '[{"product_id":"c0000000-0000-0000-0000-000000000001","quantity":1,"price":95,"title":"Milk"}]', 'card');
INSERT INTO r SELECT 's13b', pg_temp.sale('f0000000-0000-0000-0000-000000000013', '1-000010',
  '[{"product_id":"c0000000-0000-0000-0000-000000000001","quantity":1,"price":95,"title":"Milk"}]', 'card');
SELECT pg_temp.ok('s13 second answer is a duplicate with the same price_diffs',
  (SELECT (b.v->>'duplicate')::boolean AND jsonb_array_length(b.v->'price_diffs') = 1 AND b.v->'price_diffs' = a.v->'price_diffs'
          AND (b.v->>'final_amount')::numeric = 95
     FROM r a, r b WHERE a.name = 's13a' AND b.name = 's13b'));
SELECT pg_temp.ok('s13 flags stored on the sale', (SELECT sync_flags->'price_diffs' = (SELECT v->'price_diffs' FROM r WHERE name = 's13a') FROM pos_sales WHERE id = 'f0000000-0000-0000-0000-000000000013'));
SELECT pg_temp.ok('s13 online sales have no flags', (SELECT count(*) = 0 FROM pos_sales WHERE NOT sold_offline AND sync_flags IS NOT NULL));

-- 14. A quantity that rounds to 0 at 3 decimals is refused as malformed.
DO $$ BEGIN
  PERFORM pg_temp.sale('f0000000-0000-0000-0000-000000000014', '1-000011',
    '[{"product_id":"c0000000-0000-0000-0000-000000000001","quantity":0.0004,"price":10,"title":"Milk"}]', 'cash');
  RAISE EXCEPTION 'SCENARIO FAILED: tiny quantity accepted';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE 'POS|invalid_quantity|%' THEN RAISE; END IF;
  RAISE NOTICE 'ok: s14 quantity rounding to zero refused';
END $$;

-- 15. Pack contents that no longer exist are flagged like deleted products.
INSERT INTO r SELECT 's15', pg_temp.sale('f0000000-0000-0000-0000-000000000015', '1-000012',
  '[{"pack_id":"90000000-0000-0000-0000-000000000001","quantity":2,"price":300,"name":"Breakfast","items":[{"product_id":"c0000000-0000-0000-0000-000000000001","name":"Milk","quantity":1,"free_qty":0},{"product_id":"c0000000-0000-0000-0000-00000000dead","name":"Jam","quantity":1,"free_qty":1}]}]', 'cash');
SELECT pg_temp.ok('s15 missing pack content flagged', (SELECT jsonb_array_length(v->'missing_products') = 1
  AND v->'missing_products'->0 = '{"title":"Breakfast: Jam","quantity":4,"price":0}'::jsonb FROM r WHERE name = 's15'));

-- 16. A barcode inserted or deleted bumps its product's updated_at (tills pull products by updated_at).
ALTER TABLE store_products DISABLE TRIGGER trg_store_products_updated_at;
UPDATE store_products SET updated_at = '2000-01-01' WHERE id = 'c0000000-0000-0000-0000-000000000002';
ALTER TABLE store_products ENABLE TRIGGER trg_store_products_updated_at;
INSERT INTO pos_barcodes (store_id, product_id, code) VALUES ('b0000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000002', 'SCN-RICE-2');
SELECT pg_temp.ok('s16 inserted barcode bumps the product', (SELECT updated_at > '2000-01-02' FROM store_products WHERE id = 'c0000000-0000-0000-0000-000000000002'));
ALTER TABLE store_products DISABLE TRIGGER trg_store_products_updated_at;
UPDATE store_products SET updated_at = '2000-01-01' WHERE id = 'c0000000-0000-0000-0000-000000000002';
ALTER TABLE store_products ENABLE TRIGGER trg_store_products_updated_at;
DELETE FROM pos_barcodes WHERE code = 'SCN-RICE-2';
SELECT pg_temp.ok('s16 deleted barcode bumps the product', (SELECT updated_at > '2000-01-02' FROM store_products WHERE id = 'c0000000-0000-0000-0000-000000000002'));

ROLLBACK;
