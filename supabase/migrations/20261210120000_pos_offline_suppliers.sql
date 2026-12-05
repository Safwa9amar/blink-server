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
--     batch / movement / price-history dates made in THIS transaction (created_at >= now(), the transaction
--     start) back to p_at. See 20261209120000_pos_offline_stock.sql for the same reasoning.
--   * pos_op_once: each wrapper is atomic and repeat-safe.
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
CREATE OR REPLACE FUNCTION public.pos_po_create_offline(
  p_store uuid, p_op uuid, p_po_id uuid, p_supplier uuid, p_at timestamptz, p_expected timestamptz, p_notes text,
  p_items jsonb, p_receive_now boolean, p_payment jsonb, p_staff uuid, p_actor uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE v_po uuid; v_at timestamptz := least(coalesce(p_at, now()), now()); v_total numeric; v_balance numeric;
BEGIN
  IF NOT pos_op_once(p_store, p_op) THEN RETURN jsonb_build_object('duplicate', true); END IF;
  PERFORM set_config('blink.client_id_pos_purchase_orders', p_po_id::text, true);
  IF p_receive_now THEN
    v_po := pos_purchase_order_create_received(p_store, p_supplier, p_expected, p_notes, p_items, p_payment, p_staff, p_actor);
  ELSE
    v_po := pos_purchase_order_create(p_store, p_supplier, p_expected, p_notes, p_items, p_staff, p_actor);
  END IF;
  UPDATE pos_purchase_orders SET order_date = least(order_date, v_at) WHERE id = v_po RETURNING total_cost INTO v_total;
  UPDATE pos_purchase_price_history SET purchase_date = least(purchase_date, v_at)
   WHERE purchase_order_item_id IN (SELECT id FROM pos_purchase_order_items WHERE purchase_order_id = v_po);
  IF p_receive_now THEN
    UPDATE pos_stock_batches SET received_at = least(received_at, v_at), created_at = least(created_at, v_at)
     WHERE source = 'purchase_order' AND source_id = v_po AND created_at >= now();
    UPDATE pos_stock_movements SET created_at = least(created_at, v_at) WHERE ref_type = 'purchase_order' AND ref_id = v_po AND created_at >= now();
    UPDATE pos_supplier_payments SET payment_date = least(payment_date, v_at)
     WHERE store_id = p_store AND supplier_id = p_supplier AND created_at >= now();
  END IF;
  SELECT balance INTO v_balance FROM pos_suppliers WHERE id = p_supplier;
  RETURN jsonb_build_object('po_id', v_po, 'total', v_total, 'balance', v_balance, 'duplicate', false);
END $$;

-- ─── Purchase order: receive. Lines name an item_id OR a product_id (a till that made the order
--     offline does not know the server's item ids) ───────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.pos_po_receive_offline(
  p_store uuid, p_op uuid, p_po uuid, p_lines jsonb, p_at timestamptz
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE v_at timestamptz := least(coalesce(p_at, now()), now()); v_lines jsonb; v_res jsonb; v_balance numeric;
BEGIN
  IF NOT pos_op_once(p_store, p_op) THEN RETURN jsonb_build_object('duplicate', true); END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'item_id', coalesce(nullif(l->>'item_id', '')::uuid,
                      (SELECT i.id FROM pos_purchase_order_items i
                        WHERE i.purchase_order_id = p_po AND i.store_id = p_store AND i.product_id = nullif(l->>'product_id', '')::uuid
                          AND i.received_quantity < i.quantity ORDER BY i.created_at, i.id LIMIT 1)),
           'received_now', l->'received_now', 'expiry_date', l->'expiry_date')), '[]'::jsonb)
    INTO v_lines FROM jsonb_array_elements(p_lines) l;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_lines) e WHERE e->>'item_id' IS NULL) THEN RAISE EXCEPTION 'code:item_not_found'; END IF;
  v_res := pos_purchase_order_receive(p_store, p_po, v_lines);
  UPDATE pos_stock_batches SET received_at = least(received_at, v_at), created_at = least(created_at, v_at)
   WHERE source = 'purchase_order' AND source_id = p_po AND created_at >= now();
  UPDATE pos_stock_movements SET created_at = least(created_at, v_at) WHERE ref_type = 'purchase_order' AND ref_id = p_po AND created_at >= now();
  UPDATE pos_purchase_price_history SET purchase_date = least(purchase_date, v_at)
   WHERE purchase_order_item_id IN (SELECT id FROM pos_purchase_order_items WHERE purchase_order_id = p_po) AND purchase_date >= now();
  SELECT s.balance INTO v_balance FROM pos_suppliers s JOIN pos_purchase_orders o ON o.supplier_id = s.id WHERE o.id = p_po;
  RETURN v_res || jsonb_build_object('balance', v_balance, 'duplicate', false);
END $$;

REVOKE EXECUTE ON FUNCTION public.pos_supplier_payment_offline(uuid, uuid, uuid, uuid, numeric, text, timestamptz, uuid, uuid),
  public.pos_direct_purchase_offline(uuid, uuid, uuid, text, text, jsonb, timestamptz, uuid, uuid),
  public.pos_po_create_offline(uuid, uuid, uuid, uuid, timestamptz, timestamptz, text, jsonb, boolean, jsonb, uuid, uuid),
  public.pos_po_receive_offline(uuid, uuid, uuid, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_supplier_payment_offline(uuid, uuid, uuid, uuid, numeric, text, timestamptz, uuid, uuid),
  public.pos_direct_purchase_offline(uuid, uuid, uuid, text, text, jsonb, timestamptz, uuid, uuid),
  public.pos_po_create_offline(uuid, uuid, uuid, uuid, timestamptz, timestamptz, text, jsonb, boolean, jsonb, uuid, uuid),
  public.pos_po_receive_offline(uuid, uuid, uuid, jsonb, timestamptz) TO service_role;

NOTIFY pgrst, 'reload schema';
