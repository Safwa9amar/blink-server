-- Blink POS — offline suppliers and purchases (stage 3B). Handlers: src/lib/pos-sync-supplier-handlers.ts
-- "supplier.*", "supplier.payment.*", "po.*", "directPurchase.*".
--
-- NO live function is replaced. The live functions of 20261129121040_pos_suppliers.sql (as redefined by
-- 20261205170100_pos_inventory_callers.sql and 20261205160000_pos_po_receive_now.sql) are CALLED, so the
-- stock, batch, cost, price-history and supplier-balance rules are the online ones. Around them:
--   * pos_apply_client_id: a BEFORE INSERT trigger that gives a new purchase order / direct purchase /
--     supplier payment the id the till chose. It acts ONLY when the wrapper has set the transaction-local
--     setting blink.client_id_<table>; the live app never sets it, so the trigger is inert for it.
--   * "dated when it happened" (spec §5): the wrappers move order_date / purchase_date / payment_date and the
--     batch / movement / price-history dates of the rows made in THIS call back to p_at. Every such UPDATE is
--     scoped to the exact row ids of this call (the document id, the payment id the wrapper chose, the ids of
--     the batches/movements that did not exist before the call while the order row is locked), never to
--     "whatever was created since now()", which could also catch a row another till committed meanwhile.
--   * pos_op_once: each wrapper is atomic and repeat-safe.
--   * pos_supplier_create_offline: create-or-merge by name under a per-store advisory lock (as customers).
-- Errors are the live ones: raise exception 'code:<code>[:<arg>]'.

-- ─── Deleted rows are remembered for the tills ───────────────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pos_suppliers', 'pos_supplier_payments', 'pos_supplier_credits', 'pos_purchase_orders', 'pos_direct_purchases'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_tombstone ON public.%I', t, t);
    EXECUTE format('CREATE TRIGGER trg_%s_tombstone AFTER DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.pos_tombstone()', t, t);
  END LOOP;
END $$;

-- ─── The id a till chose ─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.pos_apply_client_id() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE k text := 'blink.client_id_' || TG_TABLE_NAME; v text := nullif(current_setting(k, true), '');
BEGIN
  IF v IS NOT NULL THEN
    NEW.id := v::uuid;
    PERFORM set_config(k, '', true);
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pos_purchase_orders', 'pos_direct_purchases', 'pos_supplier_payments'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_client_id ON public.%I', t, t);
    EXECUTE format('CREATE TRIGGER trg_%s_client_id BEFORE INSERT ON public.%I FOR EACH ROW EXECUTE FUNCTION public.pos_apply_client_id()', t, t);
  END LOOP;
END $$;

-- ─── Supplier payment ────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.pos_supplier_payment_offline(
  p_store uuid, p_op uuid, p_payment_id uuid, p_supplier uuid, p_amount numeric, p_notes text, p_at timestamptz, p_staff uuid, p_actor uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE v jsonb; v_at timestamptz := least(coalesce(p_at, now()), now());
BEGIN
  IF NOT pos_op_once(p_store, p_op) THEN RETURN jsonb_build_object('duplicate', true); END IF;
  PERFORM set_config('blink.client_id_pos_supplier_payments', p_payment_id::text, true);
  v := pos_supplier_payment_save(p_store, p_supplier, NULL, p_amount, p_notes, p_staff, p_actor);
  UPDATE pos_supplier_payments SET payment_date = least(payment_date, v_at) WHERE id = p_payment_id;
  RETURN v || jsonb_build_object('duplicate', false);
END $$;

-- ─── Direct purchase ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.pos_direct_purchase_offline(
  p_store uuid, p_op uuid, p_id uuid, p_vendor text, p_notes text, p_items jsonb, p_at timestamptz, p_staff uuid, p_actor uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE v_dp uuid; v_at timestamptz := least(coalesce(p_at, now()), now()); v_total numeric;
BEGIN
  IF NOT pos_op_once(p_store, p_op) THEN RETURN jsonb_build_object('duplicate', true); END IF;
  PERFORM set_config('blink.client_id_pos_direct_purchases', p_id::text, true);
  v_dp := pos_direct_purchase_create(p_store, p_vendor, p_notes, p_items, p_staff, p_actor);
  UPDATE pos_direct_purchases SET purchase_date = least(purchase_date, v_at) WHERE id = v_dp RETURNING total_cost INTO v_total;
  UPDATE pos_stock_batches SET received_at = least(received_at, v_at), created_at = least(created_at, v_at)
   WHERE source = 'direct_purchase' AND source_id = v_dp AND created_at >= now();
  UPDATE pos_stock_movements SET created_at = least(created_at, v_at) WHERE ref_type = 'direct_purchase' AND ref_id = v_dp AND created_at >= now();
  UPDATE pos_purchase_price_history SET purchase_date = least(purchase_date, v_at)
   WHERE direct_purchase_item_id IN (SELECT id FROM pos_direct_purchase_items WHERE direct_purchase_id = v_dp);
  RETURN jsonb_build_object('purchase_id', v_dp, 'total', v_total, 'duplicate', false);
END $$;

-- ─── Purchase order: create (optionally received now, optionally paid) ─
-- p_payment_id: the id the till chose for the "received now" payment row (so it can show it before its next pull);
-- when absent the wrapper generates one. Either way the payment is found by THIS id when it is dated.
DROP FUNCTION IF EXISTS public.pos_po_create_offline(uuid, uuid, uuid, uuid, timestamptz, timestamptz, text, jsonb, boolean, jsonb, uuid, uuid);
CREATE OR REPLACE FUNCTION public.pos_po_create_offline(
  p_store uuid, p_op uuid, p_po_id uuid, p_supplier uuid, p_at timestamptz, p_expected timestamptz, p_notes text,
  p_items jsonb, p_receive_now boolean, p_payment jsonb, p_staff uuid, p_actor uuid, p_payment_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_po uuid; v_at timestamptz := least(coalesce(p_at, now()), now()); v_total numeric; v_balance numeric;
  v_pay uuid := coalesce(p_payment_id, gen_random_uuid());
BEGIN
  IF NOT pos_op_once(p_store, p_op) THEN RETURN jsonb_build_object('duplicate', true); END IF;
  PERFORM set_config('blink.client_id_pos_purchase_orders', p_po_id::text, true);
  IF p_receive_now THEN
    PERFORM set_config('blink.client_id_pos_supplier_payments', v_pay::text, true);
    v_po := pos_purchase_order_create_received(p_store, p_supplier, p_expected, p_notes, p_items, p_payment, p_staff, p_actor);
    PERFORM set_config('blink.client_id_pos_supplier_payments', '', true);  -- a credit order made no payment row
  ELSE
    v_po := pos_purchase_order_create(p_store, p_supplier, p_expected, p_notes, p_items, p_staff, p_actor);
  END IF;
  UPDATE pos_purchase_orders SET order_date = least(order_date, v_at) WHERE id = v_po RETURNING total_cost INTO v_total;
  UPDATE pos_purchase_price_history SET purchase_date = least(purchase_date, v_at)
   WHERE purchase_order_item_id IN (SELECT id FROM pos_purchase_order_items WHERE purchase_order_id = v_po);
  IF p_receive_now THEN
    -- v_po was created by this call and is invisible to others until commit: everything that names it is ours.
    UPDATE pos_stock_batches SET received_at = least(received_at, v_at), created_at = least(created_at, v_at)
     WHERE source = 'purchase_order' AND source_id = v_po;
    UPDATE pos_stock_movements SET created_at = least(created_at, v_at) WHERE ref_type = 'purchase_order' AND ref_id = v_po;
    UPDATE pos_supplier_payments SET payment_date = least(payment_date, v_at) WHERE id = v_pay AND store_id = p_store;
  END IF;
  SELECT balance INTO v_balance FROM pos_suppliers WHERE id = p_supplier;
  RETURN jsonb_build_object('po_id', v_po, 'total', v_total, 'balance', v_balance, 'duplicate', false,
    'payment_id', (SELECT id FROM pos_supplier_payments WHERE id = v_pay AND store_id = p_store));
END $$;

-- ─── Purchase order: receive. Lines name an item_id OR a product_id (a till that made the order
--     offline does not know the server's item ids) ───────────────────────────────────────────────
-- A line by product is allocated to the order items of that product in creation order (ties inside one order are
-- broken by item id: the till's own line order is not stored), filling each item up to what is still open, counting
-- what earlier lines of THIS call already gave it. A quantity may be split over several items (the same product on
-- two lines of one order). Over-receive only when the product's total exceeds what is open across all its items.
CREATE OR REPLACE FUNCTION public.pos_po_receive_offline(
  p_store uuid, p_op uuid, p_po uuid, p_lines jsonb, p_at timestamptz
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_at timestamptz := least(coalesce(p_at, now()), now());
  v_lines jsonb := '[]'::jsonb; v_res jsonb; v_balance numeric;
  v_alloc jsonb := '{}'::jsonb;           -- item id -> quantity given in THIS call
  l jsonb; it record; v_need numeric; v_room numeric; v_take numeric; v_prod uuid; v_item uuid; v_seen boolean; v_title text;
  v_batches uuid[]; v_moves uuid[]; v_items uuid[];
BEGIN
  IF NOT pos_op_once(p_store, p_op) THEN RETURN jsonb_build_object('duplicate', true); END IF;
  -- Lock the order first (the live function does too): no other receipt of it can interleave with what follows.
  PERFORM 1 FROM pos_purchase_orders WHERE id = p_po AND store_id = p_store FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'code:po_not_found'; END IF;

  -- Lines that name an item count first, so product lines never promise what they already take.
  FOR l IN SELECT e FROM jsonb_array_elements(p_lines) e WHERE nullif(e->>'item_id', '') IS NOT NULL LOOP
    v_item := (l->>'item_id')::uuid;
    v_lines := v_lines || jsonb_build_object('item_id', v_item, 'received_now', l->'received_now', 'expiry_date', l->'expiry_date');
    v_alloc := jsonb_set(v_alloc, ARRAY[v_item::text], to_jsonb(coalesce((v_alloc->>v_item::text)::numeric, 0) + round(coalesce((l->>'received_now')::numeric, 0), 3)));
  END LOOP;

  FOR l IN SELECT e FROM jsonb_array_elements(p_lines) e WHERE nullif(e->>'item_id', '') IS NULL LOOP
    v_need := round(coalesce((l->>'received_now')::numeric, 0), 3);
    IF v_need <= 0 THEN CONTINUE; END IF;
    v_prod := nullif(l->>'product_id', '')::uuid;
    IF v_prod IS NULL THEN RAISE EXCEPTION 'code:item_not_found'; END IF;
    v_seen := false;
    FOR it IN SELECT i.id, i.quantity - i.received_quantity AS open_qty, i.product_title FROM pos_purchase_order_items i
               WHERE i.purchase_order_id = p_po AND i.store_id = p_store AND i.product_id = v_prod
               ORDER BY i.created_at, i.id LOOP
      v_seen := true; v_title := it.product_title;
      v_room := it.open_qty - coalesce((v_alloc->>it.id::text)::numeric, 0);
      IF v_room <= 0 THEN CONTINUE; END IF;
      v_take := least(v_need, v_room);
      v_lines := v_lines || jsonb_build_object('item_id', it.id, 'received_now', v_take, 'expiry_date', l->'expiry_date');
      v_alloc := jsonb_set(v_alloc, ARRAY[it.id::text], to_jsonb(coalesce((v_alloc->>it.id::text)::numeric, 0) + v_take));
      v_need := v_need - v_take;
      EXIT WHEN v_need <= 0;
    END LOOP;
    IF NOT v_seen THEN RAISE EXCEPTION 'code:item_not_found'; END IF;
    IF v_need > 0 THEN RAISE EXCEPTION 'code:over_receive:%', v_title; END IF;
  END LOOP;

  v_batches := ARRAY(SELECT id FROM pos_stock_batches WHERE source = 'purchase_order' AND source_id = p_po);
  v_moves   := ARRAY(SELECT id FROM pos_stock_movements WHERE ref_type = 'purchase_order' AND ref_id = p_po);
  v_items   := ARRAY(SELECT (e->>'item_id')::uuid FROM jsonb_array_elements(v_lines) e);
  v_res := pos_purchase_order_receive(p_store, p_po, v_lines);
  -- Only what this call made: rows that did not exist before it (the order is locked, nobody else adds meanwhile).
  UPDATE pos_stock_batches SET received_at = least(received_at, v_at), created_at = least(created_at, v_at)
   WHERE source = 'purchase_order' AND source_id = p_po AND id <> ALL (v_batches);
  UPDATE pos_stock_movements SET created_at = least(created_at, v_at)
   WHERE ref_type = 'purchase_order' AND ref_id = p_po AND id <> ALL (v_moves);
  UPDATE pos_purchase_price_history SET purchase_date = least(purchase_date, v_at) WHERE purchase_order_item_id = ANY (v_items);
  SELECT s.balance INTO v_balance FROM pos_suppliers s JOIN pos_purchase_orders o ON o.supplier_id = s.id WHERE o.id = p_po;
  RETURN v_res || jsonb_build_object('balance', v_balance, 'duplicate', false);
END $$;

-- ─── New supplier from a till ────────────────────────────────────────
-- Same name as an existing supplier of the store (ignoring case and extra spaces): the till's id becomes an alias of
-- the existing one and nothing is created. One create per store at a time, so two tills cannot both miss each
-- other's row (pos_suppliers has no unique name). p_cols = the columns of the new row (toColumns() of the payload).
CREATE OR REPLACE FUNCTION public.pos_supplier_create_offline(
  p_store_id uuid, p_supplier_id uuid, p_cols jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_norm text := lower(regexp_replace(btrim(p_cols->>'name'), '\s+', ' ', 'g'));
  v_row pos_suppliers%ROWTYPE; v_alias uuid; v_match uuid; v_match_name text; r pos_suppliers%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('pos_suppliers:' || p_store_id::text, 0));

  SELECT * INTO v_row FROM pos_suppliers WHERE id = p_supplier_id;
  IF FOUND THEN
    IF v_row.store_id <> p_store_id THEN RAISE EXCEPTION 'code:id_conflict'; END IF;
    RETURN jsonb_build_object('supplier_id', v_row.id, 'supplier_name', v_row.name, 'created', false, 'duplicate', true);
  END IF;

  SELECT a.server_id INTO v_alias FROM pos_sync_aliases a
   WHERE a.store_id = p_store_id AND a.entity = 'supplier' AND a.client_id = p_supplier_id;
  IF FOUND THEN
    SELECT s.name INTO v_match_name FROM pos_suppliers s WHERE s.id = v_alias;
    RETURN jsonb_build_object('supplier_id', v_alias, 'supplier_name', v_match_name, 'client_id', p_supplier_id, 'merged', true, 'duplicate', true);
  END IF;

  SELECT s.id, s.name INTO v_match, v_match_name FROM pos_suppliers s
   WHERE s.store_id = p_store_id AND lower(regexp_replace(btrim(s.name), '\s+', ' ', 'g')) = v_norm
   ORDER BY s.created_at, s.id LIMIT 1;
  IF v_match IS NOT NULL THEN
    INSERT INTO pos_sync_aliases (store_id, entity, client_id, server_id)
    VALUES (p_store_id, 'supplier', p_supplier_id, v_match) ON CONFLICT DO NOTHING;
    UPDATE pos_suppliers SET updated_at = now() WHERE id = v_match;  -- so the till that merged pulls the real row
    RETURN jsonb_build_object('supplier_id', v_match, 'supplier_name', v_match_name, 'client_id', p_supplier_id, 'merged', true);
  END IF;

  r := jsonb_populate_record(NULL::pos_suppliers, p_cols);
  INSERT INTO pos_suppliers (id, store_id, name, contact_name, email, phone, address, tax_id, category, payment_terms, delivery_schedule,
                             communication_channel, status, logo_url, contract_start_date, contract_end_date, monthly_supply_quota, quality_rating, notes)
  VALUES (p_supplier_id, p_store_id, r.name, r.contact_name, r.email, r.phone, r.address, r.tax_id, r.category, r.payment_terms, r.delivery_schedule,
          r.communication_channel, coalesce(r.status, 'active'), r.logo_url, r.contract_start_date, r.contract_end_date, r.monthly_supply_quota, r.quality_rating, r.notes);
  RETURN jsonb_build_object('supplier_id', p_supplier_id, 'supplier_name', r.name, 'created', true);
END $$;

REVOKE EXECUTE ON FUNCTION public.pos_supplier_payment_offline(uuid, uuid, uuid, uuid, numeric, text, timestamptz, uuid, uuid),
  public.pos_direct_purchase_offline(uuid, uuid, uuid, text, text, jsonb, timestamptz, uuid, uuid),
  public.pos_po_create_offline(uuid, uuid, uuid, uuid, timestamptz, timestamptz, text, jsonb, boolean, jsonb, uuid, uuid, uuid),
  public.pos_po_receive_offline(uuid, uuid, uuid, jsonb, timestamptz),
  public.pos_supplier_create_offline(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_supplier_payment_offline(uuid, uuid, uuid, uuid, numeric, text, timestamptz, uuid, uuid),
  public.pos_direct_purchase_offline(uuid, uuid, uuid, text, text, jsonb, timestamptz, uuid, uuid),
  public.pos_po_create_offline(uuid, uuid, uuid, uuid, timestamptz, timestamptz, text, jsonb, boolean, jsonb, uuid, uuid, uuid),
  public.pos_po_receive_offline(uuid, uuid, uuid, jsonb, timestamptz),
  public.pos_supplier_create_offline(uuid, uuid, jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';
