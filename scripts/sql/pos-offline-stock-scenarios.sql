\set ON_ERROR_STOP on
BEGIN;
INSERT INTO auth.users (id) VALUES ('a0000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
INSERT INTO users (id) VALUES ('a0000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
INSERT INTO stores (id, owner_id, name) VALUES ('b0000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001', 'Scenario shop');
INSERT INTO store_products (id, store_id, title, price, pos_price, stock, sale_unit) VALUES
  ('c0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'Milk', 120, 110, 10, 'each');

CREATE TEMP TABLE r (name text, v jsonb);
CREATE FUNCTION pg_temp.ok(label text, cond boolean) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF cond IS NOT TRUE THEN RAISE EXCEPTION 'SCENARIO FAILED: %', label; END IF; RAISE NOTICE 'ok: %', label; END $$;
CREATE FUNCTION pg_temp.adjust(p_op uuid, p_delta numeric, p_ctx jsonb DEFAULT '{}', p_hours numeric DEFAULT 5, p_product uuid DEFAULT 'c0000000-0000-0000-0000-000000000001')
RETURNS jsonb LANGUAGE sql AS $$
  SELECT pos_stock_adjust_offline('b0000000-0000-0000-0000-000000000001', p_op, p_product, p_delta, p_ctx,
                                  now() - make_interval(secs => p_hours * 3600))
$$;

-- 1. Arrival of 3 at 80 each, 5 hours ago: stock 10 -> 13, a batch and a movement dated then.
INSERT INTO r SELECT 's1', pg_temp.adjust('e1000000-0000-0000-0000-000000000001', 3,
  '{"reason":"adjustment_in","sub_reason":"found","source":"adjustment","unit_cost":"80","staff":null}');
SELECT pg_temp.ok('s1 stock 10 -> 13', (SELECT stock = 13 FROM store_products WHERE id = 'c0000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('s1 batch dated 5 h ago at cost 80', (SELECT received_qty = 3 AND unit_cost = 80 AND received_at < now() - interval '4 hours 59 minutes'
  FROM pos_stock_batches WHERE product_id = 'c0000000-0000-0000-0000-000000000001' AND source = 'adjustment'));
SELECT pg_temp.ok('s1 movement dated 5 h ago', (SELECT reason = 'adjustment_in' AND created_at < now() - interval '4 hours 59 minutes'
  FROM pos_stock_movements WHERE id = (SELECT (v->>'id')::uuid FROM r WHERE name = 's1')));
SELECT pg_temp.ok('s1 the opening batch keeps its own date', (SELECT received_at > now() - interval '1 minute'
  FROM pos_stock_batches WHERE product_id = 'c0000000-0000-0000-0000-000000000001' AND source = 'opening'));

-- 2. The same operation again: answered as a duplicate, nothing moves.
INSERT INTO r SELECT 's2', pg_temp.adjust('e1000000-0000-0000-0000-000000000001', 3,
  '{"reason":"adjustment_in","sub_reason":"found","source":"adjustment","unit_cost":"80"}');
SELECT pg_temp.ok('s2 duplicate', (SELECT (v->>'duplicate')::boolean FROM r WHERE name = 's2'));
SELECT pg_temp.ok('s2 stock still 13, one adjustment batch', (SELECT stock = 13 FROM store_products WHERE id = 'c0000000-0000-0000-0000-000000000001')
  AND (SELECT count(*) = 1 FROM pos_stock_batches WHERE product_id = 'c0000000-0000-0000-0000-000000000001' AND source = 'adjustment'));

-- 3. A loss of 1: a difference, never an absolute value.
INSERT INTO r SELECT 's3', pg_temp.adjust('e1000000-0000-0000-0000-000000000002', -1,
  '{"reason":"adjustment_out","sub_reason":"damaged","note":"dropped"}');
SELECT pg_temp.ok('s3 stock 13 -> 12', (SELECT stock = 12 FROM store_products WHERE id = 'c0000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('s3 movement -1 with its note and an earlier date', (SELECT qty_change = -1 AND note = 'dropped' AND sub_reason = 'damaged' AND created_at < now() - interval '4 hours'
  FROM pos_stock_movements WHERE id = (SELECT (v->>'id')::uuid FROM r WHERE name = 's3')));

-- 4. Two tills each took 7 out of 12: the second goes past zero and is still recorded.
INSERT INTO r SELECT 's4a', pg_temp.adjust('e1000000-0000-0000-0000-000000000003', -7, '{"reason":"adjustment_out","sub_reason":"lost"}');
INSERT INTO r SELECT 's4b', pg_temp.adjust('e1000000-0000-0000-0000-000000000004', -7, '{"reason":"adjustment_out","sub_reason":"lost"}');
SELECT pg_temp.ok('s4 stock 12 -> -2', (SELECT stock = -2 FROM store_products WHERE id = 'c0000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('s4 the second movement owes 2', (SELECT uncosted_qty = 2 FROM pos_stock_movements WHERE id = (SELECT (v->>'id')::uuid FROM r WHERE name = 's4b')));

-- 5. A product deleted since: refused with a POS| code, the mark is rolled back with it.
DO $$ BEGIN
  PERFORM pos_stock_adjust_offline('b0000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-000000000005',
    'c0000000-0000-0000-0000-00000000dead', 2, '{}'::jsonb, now());
  RAISE EXCEPTION 'SCENARIO FAILED: unknown product accepted';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE 'POS|product_not_found|%' THEN RAISE; END IF;
  RAISE NOTICE 'ok: s5 unknown product refused';
END $$;
SELECT pg_temp.ok('s5 no once-mark was left behind', NOT EXISTS (SELECT 1 FROM pos_op_done WHERE op_id = 'e1000000-0000-0000-0000-000000000005'));

-- 6. A zero change is refused.
DO $$ BEGIN
  PERFORM pos_stock_adjust_offline('b0000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-000000000006',
    'c0000000-0000-0000-0000-000000000001', 0, '{}'::jsonb, now());
  RAISE EXCEPTION 'SCENARIO FAILED: zero accepted';
EXCEPTION WHEN OTHERS THEN
  IF SQLERRM NOT LIKE 'POS|invalid_quantity|%' THEN RAISE; END IF;
  RAISE NOTICE 'ok: s6 zero change refused';
END $$;

-- 7. A time in the future is clamped to now (a till clock that is ahead cannot post-date a batch).
INSERT INTO r SELECT 's7', pg_temp.adjust('e1000000-0000-0000-0000-000000000007', 1, '{"reason":"adjustment_in","sub_reason":"found"}', -5);
SELECT pg_temp.ok('s7 never in the future', (SELECT created_at <= now() FROM pos_stock_movements WHERE id = (SELECT (v->>'id')::uuid FROM r WHERE name = 's7')));

-- 8. Batches and movements now carry updated_at, so a till can pull what changed.
UPDATE pos_stock_batches SET remaining_qty = remaining_qty WHERE product_id = 'c0000000-0000-0000-0000-000000000001' AND source = 'adjustment';
SELECT pg_temp.ok('s8 batch updated_at moves', (SELECT bool_and(updated_at >= now()) FROM pos_stock_batches WHERE product_id = 'c0000000-0000-0000-0000-000000000001' AND source = 'adjustment'));

-- 9. Aliases (shared table pos_sync_aliases): a product id can be merged, once; the check also admits the stage-2 entities.
INSERT INTO pos_sync_aliases (store_id, entity, client_id, server_id)
VALUES ('b0000000-0000-0000-0000-000000000001', 'product', 'c0000000-0000-0000-0000-0000000000f1', 'c0000000-0000-0000-0000-000000000001'),
       ('b0000000-0000-0000-0000-000000000001', 'customer', 'c0000000-0000-0000-0000-0000000000f2', 'c0000000-0000-0000-0000-000000000001');
SELECT pg_temp.ok('s9 alias rows', (SELECT count(*) = 2 FROM pos_sync_aliases WHERE store_id = 'b0000000-0000-0000-0000-000000000001'));
DO $$ BEGIN
  INSERT INTO pos_sync_aliases (store_id, entity, client_id, server_id)
  VALUES ('b0000000-0000-0000-0000-000000000001', 'product', 'c0000000-0000-0000-0000-0000000000f1', 'c0000000-0000-0000-0000-000000000001');
  RAISE EXCEPTION 'SCENARIO FAILED: duplicate alias accepted';
EXCEPTION WHEN unique_violation THEN RAISE NOTICE 'ok: s9 one alias per client id';
END $$;
DO $$ BEGIN
  INSERT INTO pos_sync_aliases (store_id, entity, client_id, server_id)
  VALUES ('b0000000-0000-0000-0000-000000000001', 'nonsense', 'c0000000-0000-0000-0000-0000000000f3', 'c0000000-0000-0000-0000-000000000001');
  RAISE EXCEPTION 'SCENARIO FAILED: unknown entity accepted';
EXCEPTION WHEN check_violation THEN RAISE NOTICE 'ok: s9 unknown entity refused';
END $$;

-- 10. pos_op_once: first call true, second false.
SELECT pg_temp.ok('s10 once', pos_op_once('b0000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-0000000000aa')
  AND NOT pos_op_once('b0000000-0000-0000-0000-000000000001', 'e1000000-0000-0000-0000-0000000000aa'));

ROLLBACK;
