\set ON_ERROR_STOP on
BEGIN;
INSERT INTO auth.users (id) VALUES ('a4000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
INSERT INTO users (id) VALUES ('a4000000-0000-0000-0000-000000000001') ON CONFLICT DO NOTHING;
INSERT INTO stores (id, owner_id, name) VALUES ('b4000000-0000-0000-0000-000000000001', 'a4000000-0000-0000-0000-000000000001', 'Alert scenario shop');
SELECT pos_device_register('b4000000-0000-0000-0000-000000000001', 'e4000000-0000-0000-0000-000000000001', 'till one', NULL);
SELECT pos_device_register('b4000000-0000-0000-0000-000000000001', 'e4000000-0000-0000-0000-000000000002', 'till two', NULL);

CREATE FUNCTION pg_temp.ok(label text, cond boolean) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF cond IS NOT TRUE THEN RAISE EXCEPTION 'SCENARIO FAILED: %', label; END IF; RAISE NOTICE 'ok: %', label; END $$;

-- 1. A registered till starts with a clean outage record.
SELECT pg_temp.ok('defaults', (SELECT lang = 'fr' AND quiet_open_min = 0 AND sms_sent = 0 AND backlog_ops = 0
  AND alert_state = 'none' AND outage_started_at IS NULL AND last_check_at IS NULL AND review_notified_at IS NULL
  FROM pos_devices WHERE id = 'e4000000-0000-0000-0000-000000000001'));

-- 2. Every alert level and every language is accepted.
DO $$ DECLARE l text; BEGIN
  FOREACH l IN ARRAY ARRAY['warned', 'last_warning', 'blocked', 'none'] LOOP
    UPDATE pos_devices SET alert_state = l WHERE id = 'e4000000-0000-0000-0000-000000000001';
  END LOOP;
  FOREACH l IN ARRAY ARRAY['en', 'ar', 'fr'] LOOP
    UPDATE pos_devices SET lang = l WHERE id = 'e4000000-0000-0000-0000-000000000001';
  END LOOP;
END $$;

-- 3. A made-up level or language is refused.
DO $$ BEGIN
  BEGIN UPDATE pos_devices SET alert_state = 'bogus' WHERE id = 'e4000000-0000-0000-0000-000000000001';
  EXCEPTION WHEN check_violation THEN RETURN; END;
  RAISE EXCEPTION 'SCENARIO FAILED: bad alert_state accepted';
END $$;
DO $$ BEGIN
  BEGIN UPDATE pos_devices SET lang = 'ch' WHERE id = 'e4000000-0000-0000-0000-000000000001';
  EXCEPTION WHEN check_violation THEN RETURN; END;
  RAISE EXCEPTION 'SCENARIO FAILED: bad lang accepted';
END $$;

-- 4. An operation delivered by another till's rescue upload keeps its own device, and survives that till being deleted.
INSERT INTO pos_sync_ops (op_id, store_id, device_id, seq, kind, occurred_at, status, rescued_by_device_id)
VALUES ('f4000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', 'e4000000-0000-0000-0000-000000000001', 1, 'sync.ping', now(), 'applied', 'e4000000-0000-0000-0000-000000000002');
INSERT INTO pos_rescue_uploads (store_id, file_id, source_device_id, uploaded_by_device_id, ops, applied, duplicates)
VALUES ('b4000000-0000-0000-0000-000000000001', 'f4000000-0000-0000-0000-0000000000aa', 'e4000000-0000-0000-0000-000000000001', 'e4000000-0000-0000-0000-000000000002', 5, 4, 1);
DELETE FROM pos_devices WHERE id = 'e4000000-0000-0000-0000-000000000002';
SELECT pg_temp.ok('rescued_by cleared, op kept', (SELECT rescued_by_device_id IS NULL AND device_id = 'e4000000-0000-0000-0000-000000000001' FROM pos_sync_ops WHERE op_id = 'f4000000-0000-0000-0000-000000000001'));
SELECT pg_temp.ok('upload row kept, uploader cleared', (SELECT uploaded_by_device_id IS NULL AND ops = 5 AND applied = 4 FROM pos_rescue_uploads WHERE file_id = 'f4000000-0000-0000-0000-0000000000aa'));

-- 5. Deleting the source till deletes its upload log with it.
DELETE FROM pos_devices WHERE id = 'e4000000-0000-0000-0000-000000000001';
SELECT pg_temp.ok('upload log cascades', (SELECT count(*) = 0 FROM pos_rescue_uploads WHERE file_id = 'f4000000-0000-0000-0000-0000000000aa'));
ROLLBACK;
