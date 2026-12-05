-- Blink POS — offline stock (stage 3A). Handlers: src/lib/pos-sync-stock.ts + pos-sync-catalog.ts
-- ("product.*", "category.*", "stock.adjust").
--
-- NO live function is replaced here. This file adds:
--   pos_sync_aliases a till created a product/supplier that already existed (same barcode / same
--                    name): its client id points at the existing row; later operations resolve
--                    ids through it and the till re-keys its local row. Shared with stage 2.
--   pos_op_done      an operation's effect and its mark commit in ONE transaction, so a repeat
--                    (Stage 0: "a handler may run twice after a crash") is a no-op.
--   updated_at       on pos_stock_batches / pos_stock_movements, so a till can pull what changed
--                    (a batch's remaining quantity changes without any product row changing).
--   pos_stock_adjust_offline  pos_stock_change + "it happened at p_at".
--
-- DATING. pos_stock_track (20261205170000) dates every new batch and movement clock_timestamp().
-- A stock arrival is a fact that happened when it happened (spec §5), so this wrapper calls the
-- live function and then moves received_at / created_at of exactly the rows made in this
-- transaction (created_at >= now(); now() is the transaction start) back to p_at. Batches are
-- consumed expiry first, then received_at, so only batches WITHOUT an expiry date can change
-- position because of this.

-- ─── Aliases ─────────────────────────────────────────────────────────
-- ONE table for every id a till invented that was merged into an existing row. The stage-2 migration
-- (20261208…_pos_offline_money) creates the same table with CREATE TABLE IF NOT EXISTS; whichever file runs
-- first wins, so the definition below is column-for-column the same, and the entity check is WIDENED here
-- (drop + re-add under its default name) so it also admits what this stage stores.
CREATE TABLE IF NOT EXISTS public.pos_sync_aliases (
  store_id   uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  entity     text NOT NULL CHECK (entity IN ('customer', 'expense_category', 'income_category', 'product', 'supplier')),
  client_id  uuid NOT NULL,
  server_id  uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, entity, client_id)
);
ALTER TABLE public.pos_sync_aliases DROP CONSTRAINT IF EXISTS pos_sync_aliases_entity_check;
ALTER TABLE public.pos_sync_aliases ADD CONSTRAINT pos_sync_aliases_entity_check
  CHECK (entity IN ('customer', 'expense_category', 'income_category', 'product', 'supplier'));
-- Added by this stage: the till pulls aliases by created_at.
CREATE INDEX IF NOT EXISTS idx_pos_sync_aliases_since ON public.pos_sync_aliases (store_id, created_at);
ALTER TABLE public.pos_sync_aliases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pos_sync_aliases FROM anon, authenticated;

-- ─── Once-marks ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.pos_op_done (
  op_id      uuid PRIMARY KEY,
  store_id   uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.pos_op_done ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pos_op_done FROM anon, authenticated;

-- TRUE the first time an operation reaches a wrapper, FALSE on a repeat. The caller returns
-- early on FALSE. The row is part of the caller's transaction: an error rolls the mark back.
CREATE OR REPLACE FUNCTION public.pos_op_once(p_store uuid, p_op uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE n int;
BEGIN
  INSERT INTO pos_op_done (op_id, store_id) VALUES (p_op, p_store) ON CONFLICT (op_id) DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

-- ─── Delta pull of batches and movements ─────────────────────────────
ALTER TABLE public.pos_stock_batches   ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.pos_stock_movements ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS idx_pos_stock_batches_updated   ON public.pos_stock_batches (store_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_pos_stock_movements_updated ON public.pos_stock_movements (store_id, updated_at);
DROP TRIGGER IF EXISTS trg_pos_stock_batches_updated_at ON public.pos_stock_batches;
CREATE TRIGGER trg_pos_stock_batches_updated_at BEFORE UPDATE ON public.pos_stock_batches
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
DROP TRIGGER IF EXISTS trg_pos_stock_movements_updated_at ON public.pos_stock_movements;
CREATE TRIGGER trg_pos_stock_movements_updated_at BEFORE UPDATE ON public.pos_stock_movements
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- ─── A stock change the till made, dated when it happened ────────────
-- p_ctx is the same jsonb POST /pos/catalog/products/{id}/stock/adjust gives pos_stock_change.
CREATE OR REPLACE FUNCTION public.pos_stock_adjust_offline(
  p_store uuid, p_op uuid, p_product uuid, p_delta numeric, p_ctx jsonb, p_at timestamptz
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_mv jsonb;
  v_at timestamptz := least(coalesce(p_at, now()), now());
BEGIN
  IF NOT pos_op_once(p_store, p_op) THEN
    RETURN jsonb_build_object('duplicate', true);
  END IF;
  v_mv := pos_stock_change(p_store, p_product, p_delta, p_ctx);
  UPDATE pos_stock_movements SET created_at = least(created_at, v_at) WHERE id = (v_mv->>'id')::uuid;
  IF p_delta > 0 THEN
    UPDATE pos_stock_batches SET received_at = least(received_at, v_at), created_at = least(created_at, v_at)
     WHERE id IN (SELECT (e->>'batch_id')::uuid FROM jsonb_array_elements(v_mv->'batches') e)
       AND created_at >= now();
  END IF;
  RETURN v_mv || jsonb_build_object('duplicate', false);
END $$;

REVOKE EXECUTE ON FUNCTION public.pos_op_once(uuid, uuid),
  public.pos_stock_adjust_offline(uuid, uuid, uuid, numeric, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_op_once(uuid, uuid),
  public.pos_stock_adjust_offline(uuid, uuid, uuid, numeric, jsonb, timestamptz) TO service_role;

NOTIFY pgrst, 'reload schema';
