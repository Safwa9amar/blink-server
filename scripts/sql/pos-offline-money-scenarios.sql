\set ON_ERROR_STOP on
BEGIN;
INSERT INTO auth.users (id) VALUES ('a0000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
INSERT INTO users (id) VALUES ('a0000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
INSERT INTO stores (id, owner_id, name) VALUES
  ('b0000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001', 'Money shop'),
  ('b0000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-000000000001', 'Other shop');
INSERT INTO pos_customers (id, store_id, name, phone, phone_key, email, balance) VALUES
  ('d0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'Karim', '0550123456', '550123456', 'karim@example.com', 100);

CREATE TEMP TABLE r (name text, v jsonb);
CREATE FUNCTION pg_temp.ok(label text, cond boolean) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF cond IS NOT TRUE THEN RAISE EXCEPTION 'SCENARIO FAILED: %', label; END IF; RAISE NOTICE 'ok: %', label; END $$;
CREATE FUNCTION pg_temp.fails(label text, expected text, stmt text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE stmt;
  RAISE EXCEPTION 'SCENARIO FAILED: % did not raise', label;
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE expected || '%' THEN RAISE; END IF;
  RAISE NOTICE 'ok: % raised %', label, expected;
END $$;

-- 1. A new customer with a new phone is created, with the phone key the live route stores.
INSERT INTO r SELECT 'c1', pos_customer_create_offline('b0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000001', 'Amine', '0661000000', NULL, 'Oran', 500, NULL);
SELECT pg_temp.ok('c1 created', (SELECT (v->>'created')::boolean AND v->>'customer_id' = 'e0000000-0000-0000-0000-000000000001' FROM r WHERE name = 'c1'));
SELECT pg_temp.ok('c1 row', (SELECT phone_key = '661000000' AND credit_limit = 500 AND balance = 0 FROM pos_customers WHERE id = 'e0000000-0000-0000-0000-000000000001'));

-- 2. The same operation again: answered as a duplicate, still one row.
INSERT INTO r SELECT 'c2', pos_customer_create_offline('b0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000001', 'Amine', '0661000000', NULL, 'Oran', 500, NULL);
SELECT pg_temp.ok('c2 duplicate', (SELECT (v->>'duplicate')::boolean FROM r WHERE name = 'c2'));
SELECT pg_temp.ok('c2 one row', (SELECT count(*) = 1 FROM pos_customers WHERE phone_key = '661000000'));

-- 3. Same phone (written differently) and same name (other case, extra spaces): merged into Karim.
INSERT INTO r SELECT 'c3', pos_customer_create_offline('b0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000003', '  karim  ', '+213 550 12 34 56', NULL, NULL, NULL, NULL);
SELECT pg_temp.ok('c3 merged', (SELECT (v->>'merged')::boolean AND v->>'customer_id' = 'd0000000-0000-0000-0000-000000000001' AND v->>'customer_name' = 'Karim' AND v->>'client_id' = 'e0000000-0000-0000-0000-000000000003' FROM r WHERE name = 'c3'));
SELECT pg_temp.ok('c3 no new row', (SELECT count(*) = 1 FROM pos_customers WHERE phone_key = '550123456'));
SELECT pg_temp.ok('c3 alias', (SELECT count(*) = 1 FROM pos_sync_aliases WHERE entity = 'customer' AND client_id = 'e0000000-0000-0000-0000-000000000003' AND server_id = 'd0000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('c3 tombstone for the client id', (SELECT count(*) = 1 FROM pos_tombstones WHERE table_name = 'pos_customers' AND row_id = 'e0000000-0000-0000-0000-000000000003'));

-- 4. The merged id again: still the same answer.
INSERT INTO r SELECT 'c4', pos_customer_create_offline('b0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000003', 'Karim', '0550123456', NULL, NULL, NULL, NULL);
SELECT pg_temp.ok('c4 merged again', (SELECT (v->>'merged')::boolean AND (v->>'duplicate')::boolean AND v->>'customer_id' = 'd0000000-0000-0000-0000-000000000001' FROM r WHERE name = 'c4'));

-- 5. Same phone, different name: created, and reported.
INSERT INTO r SELECT 'c5', pos_customer_create_offline('b0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000005', 'Karim senior', '0550123456', NULL, NULL, NULL, NULL);
SELECT pg_temp.ok('c5 created beside', (SELECT (v->>'created')::boolean AND v->>'same_phone_as' = 'd0000000-0000-0000-0000-000000000001' AND v->>'same_phone_name' = 'Karim' FROM r WHERE name = 'c5'));

-- 6. Same email, other phone and name: merged.
INSERT INTO r SELECT 'c6', pos_customer_create_offline('b0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000006', 'Someone', '0770000000', 'karim@example.com', NULL, NULL, NULL);
SELECT pg_temp.ok('c6 merged by email', (SELECT (v->>'merged')::boolean AND v->>'customer_id' = 'd0000000-0000-0000-0000-000000000001' FROM r WHERE name = 'c6'));

-- 7. A customer id that belongs to another store is refused.
SELECT pg_temp.fails('c7 id of another store', 'id_conflict',
  $$SELECT pos_customer_create_offline('b0000000-0000-0000-0000-000000000002', 'e0000000-0000-0000-0000-000000000001', 'Amine', NULL, NULL, NULL, NULL, NULL)$$);

-- 8. A payment: balance 100 -> 40, dated when it happened, note trimmed.
INSERT INTO r SELECT 'p1', pos_record_customer_payment_offline('b0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000001', 60, ' cash ', now() - interval '2 hours', NULL, 'a0000000-0000-0000-0000-000000000001');
SELECT pg_temp.ok('p1 balances', (SELECT (v->>'balance_before')::numeric = 100 AND (v->>'balance')::numeric = 40 AND NOT (v->>'duplicate')::boolean AND v->>'customer_name' = 'Karim' FROM r WHERE name = 'p1'));
SELECT pg_temp.ok('p1 row', (SELECT amount = 60 AND notes = 'cash' AND kind = 'payment' AND payment_date < now() - interval '110 minutes' FROM pos_payments WHERE id = 'f0000000-0000-0000-0000-000000000001'));

-- 9. The same payment again: duplicate, the balance does not move twice.
INSERT INTO r SELECT 'p2', pos_record_customer_payment_offline('b0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000001', 60, 'cash', now(), NULL, NULL);
SELECT pg_temp.ok('p2 duplicate', (SELECT (v->>'duplicate')::boolean AND (v->>'balance')::numeric = 40 FROM r WHERE name = 'p2'));
SELECT pg_temp.ok('p2 balance still 40', (SELECT balance = 40 FROM pos_customers WHERE id = 'd0000000-0000-0000-0000-000000000001'));

-- 10. Paying more than is owed is recorded (a fact); the balance goes below zero.
INSERT INTO r SELECT 'p3', pos_record_customer_payment_offline('b0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000002', 100, NULL, now(), NULL, NULL);
SELECT pg_temp.ok('p3 negative balance', (SELECT (v->>'balance')::numeric = -60 AND (v->>'balance_before')::numeric = 40 FROM r WHERE name = 'p3'));

-- 11. Refused: customer gone, amount not positive, id of another store.
SELECT pg_temp.fails('p4 no customer', 'customer_not_found',
  $$SELECT pos_record_customer_payment_offline('b0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-00000000dead', 'f0000000-0000-0000-0000-000000000003', 5, NULL, now(), NULL, NULL)$$);
SELECT pg_temp.fails('p5 zero', 'invalid_amount',
  $$SELECT pos_record_customer_payment_offline('b0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000004', 0, NULL, now(), NULL, NULL)$$);
SELECT pg_temp.fails('p6 id of another store', 'id_conflict',
  $$SELECT pos_record_customer_payment_offline('b0000000-0000-0000-0000-000000000002', 'd0000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000001', 5, NULL, now(), NULL, NULL)$$);

-- 12. Write-off larger than the debt: clamped to what is owed, balance 0.
UPDATE pos_customers SET balance = 50 WHERE id = 'd0000000-0000-0000-0000-000000000001';
INSERT INTO r SELECT 'w1', pos_write_off_customer_debt_offline('b0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000010', 80, ' lost ', now(), NULL, NULL);
SELECT pg_temp.ok('w1 clamped', (SELECT (v->>'clamped')::boolean AND (v->>'requested')::numeric = 80 AND (v->>'applied')::numeric = 50 AND (v->>'balance')::numeric = 0 FROM r WHERE name = 'w1'));
SELECT pg_temp.ok('w1 row', (SELECT amount = 50 AND kind = 'write_off' AND notes = 'lost' FROM pos_payments WHERE id = 'f0000000-0000-0000-0000-000000000010'));

-- 13. Write-off when nothing is owed: no row, reported.
INSERT INTO r SELECT 'w2', pos_write_off_customer_debt_offline('b0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000011', 10, 'x', now(), NULL, NULL);
SELECT pg_temp.ok('w2 nothing to forgive', (SELECT (v->>'nothing_to_forgive')::boolean AND (v->>'applied')::numeric = 0 FROM r WHERE name = 'w2'));
SELECT pg_temp.ok('w2 no row', (SELECT count(*) = 0 FROM pos_payments WHERE id = 'f0000000-0000-0000-0000-000000000011'));

-- 14. A write-off needs a reason; the same write-off again is a duplicate.
SELECT pg_temp.fails('w3 reason', 'reason_required',
  $$SELECT pos_write_off_customer_debt_offline('b0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000012', 10, '  ', now(), NULL, NULL)$$);
INSERT INTO r SELECT 'w4', pos_write_off_customer_debt_offline('b0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000010', 80, 'lost', now(), NULL, NULL);
SELECT pg_temp.ok('w4 duplicate', (SELECT (v->>'duplicate')::boolean FROM r WHERE name = 'w4'));

-- 15. The live void function works on a payment created under a client id: the amount goes back.
SELECT * FROM pos_void_customer_payment('b0000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000001', 'typo', NULL, NULL);
SELECT pg_temp.ok('v1 balance 0 -> 60', (SELECT balance = 60 FROM pos_customers WHERE id = 'd0000000-0000-0000-0000-000000000001'));
SELECT pg_temp.fails('v2 twice', 'already_voided',
  $$SELECT * FROM pos_void_customer_payment('b0000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000001', 'typo', NULL, NULL)$$);

-- 16. Categories: created, repeated, merged by name (separately for expenses and income), type checked.
INSERT INTO r SELECT 'k1', pos_finance_category_create_offline('b0000000-0000-0000-0000-000000000001', 'expense', '90000000-0000-0000-0000-000000000001', 'Rent');
SELECT pg_temp.ok('k1 created', (SELECT (v->>'created')::boolean FROM r WHERE name = 'k1'));
INSERT INTO r SELECT 'k2', pos_finance_category_create_offline('b0000000-0000-0000-0000-000000000001', 'expense', '90000000-0000-0000-0000-000000000001', 'Rent');
SELECT pg_temp.ok('k2 duplicate', (SELECT (v->>'duplicate')::boolean FROM r WHERE name = 'k2'));
INSERT INTO r SELECT 'k3', pos_finance_category_create_offline('b0000000-0000-0000-0000-000000000001', 'expense', '90000000-0000-0000-0000-000000000002', 'Rent');
SELECT pg_temp.ok('k3 merged', (SELECT (v->>'merged')::boolean AND v->>'category_id' = '90000000-0000-0000-0000-000000000001' FROM r WHERE name = 'k3'));
SELECT pg_temp.ok('k3 alias and tombstone', (SELECT count(*) = 1 FROM pos_sync_aliases WHERE entity = 'expense_category' AND client_id = '90000000-0000-0000-0000-000000000002')
  AND (SELECT count(*) = 1 FROM pos_tombstones WHERE table_name = 'pos_expense_categories' AND row_id = '90000000-0000-0000-0000-000000000002'));
INSERT INTO r SELECT 'k4', pos_finance_category_create_offline('b0000000-0000-0000-0000-000000000001', 'income', '90000000-0000-0000-0000-000000000003', 'Rent');
SELECT pg_temp.ok('k4 income list is separate', (SELECT (v->>'created')::boolean FROM r WHERE name = 'k4'));
SELECT pg_temp.fails('k5 type', 'invalid_type',
  $$SELECT pos_finance_category_create_offline('b0000000-0000-0000-0000-000000000001', 'other', '90000000-0000-0000-0000-000000000004', 'X')$$);

-- 17. Deleting rows leaves tombstones so tills can drop them.
INSERT INTO pos_expenses (id, store_id, category_id, description, amount, expense_date)
  VALUES ('80000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', '90000000-0000-0000-0000-000000000001', 'Lamp', 10, now());
DELETE FROM pos_expenses WHERE id = '80000000-0000-0000-0000-000000000001';
DELETE FROM pos_payments WHERE id = 'f0000000-0000-0000-0000-000000000002';
DELETE FROM pos_expense_categories WHERE id = '90000000-0000-0000-0000-000000000001';
SELECT pg_temp.ok('t1 tombstones', (SELECT count(*) = 3 FROM pos_tombstones
  WHERE (table_name, row_id) IN (('pos_expenses', '80000000-0000-0000-0000-000000000001'), ('pos_payments', 'f0000000-0000-0000-0000-000000000002'), ('pos_expense_categories', '90000000-0000-0000-0000-000000000001'))));

-- 18. Extras: a payment cannot reach a customer of another store; the alias table is generic (later stages add kinds).
SELECT pg_temp.fails('p7 customer of another store', 'customer_not_found',
  $$SELECT pos_record_customer_payment_offline('b0000000-0000-0000-0000-000000000002', 'd0000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000020', 5, NULL, now(), NULL, NULL)$$);
INSERT INTO pos_sync_aliases (store_id, entity, client_id, server_id)
  VALUES ('b0000000-0000-0000-0000-000000000001', 'product', 'e0000000-0000-0000-0000-0000000000aa', 'c0000000-0000-0000-0000-0000000000bb');
SELECT pg_temp.ok('a1 any entity kind is accepted', (SELECT count(*) = 1 FROM pos_sync_aliases WHERE entity = 'product'));
SELECT pg_temp.fails('a2 blank entity refused', 'new row for relation',
  $$INSERT INTO pos_sync_aliases (store_id, entity, client_id, server_id) VALUES ('b0000000-0000-0000-0000-000000000001', ' ', gen_random_uuid(), gen_random_uuid())$$);

-- 19. The debts page copy: suppliers the shop still owes, with the date of the last payment; one jsonb value (no row cap).
INSERT INTO pos_suppliers (id, store_id, name, phone, balance) VALUES
  ('a1000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'Big Supplier', '0555', 500),
  ('a1000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', 'Paid Up', '', 0),
  ('a1000000-0000-0000-0000-000000000003', 'b0000000-0000-0000-0000-000000000001', 'Small Supplier', '', 20),
  ('a1000000-0000-0000-0000-000000000004', 'b0000000-0000-0000-0000-000000000002', 'Other shop supplier', '', 900);
INSERT INTO pos_supplier_payments (store_id, supplier_id, amount, payment_date) VALUES
  ('b0000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', 10, '2026-11-01T10:00:00Z'),
  ('b0000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', 10, '2026-12-01T10:00:00Z');
INSERT INTO r SELECT 'ds', pos_debt_suppliers('b0000000-0000-0000-0000-000000000001');
SELECT pg_temp.ok('ds only this store, only owed, biggest first',
  (SELECT jsonb_array_length(v) = 2 AND v->0->>'name' = 'Big Supplier' AND v->1->>'name' = 'Small Supplier' FROM r WHERE name = 'ds'));
SELECT pg_temp.ok('ds last payment and numbers',
  (SELECT (v->0->>'balance')::numeric = 500 AND (v->0->>'last_payment_date')::timestamptz = '2026-12-01T10:00:00Z' AND v->1->>'last_payment_date' IS NULL AND v->0->>'phone' = '0555' FROM r WHERE name = 'ds'));
INSERT INTO r SELECT 'ds0', pos_debt_suppliers('b0000000-0000-0000-0000-000000000002');
SELECT pg_temp.ok('ds other store sees its own', (SELECT v->0->>'name' = 'Other shop supplier' FROM r WHERE name = 'ds0'));

ROLLBACK;
