-- Blink POS — catalog domain (agent D1). Idempotent.
-- Keeps pos_barcodes complete for every store product (the merchant app only
-- writes store_products.barcode) and adds the atomic helpers the POS needs.

-- ─── 1. Primary barcode -> pos_barcodes ─────────────────────────────
-- A code already taken by another product of the store is left alone (the
-- unique (store_id, code) key wins; the app has no such constraint).
CREATE OR REPLACE FUNCTION public.pos_sync_primary_barcode()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(btrim(NEW.barcode), '') <> '' THEN
    INSERT INTO public.pos_barcodes (store_id, product_id, code)
    VALUES (NEW.store_id, NEW.id, btrim(NEW.barcode))
    ON CONFLICT (store_id, code) DO NOTHING;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_store_products_pos_barcode ON public.store_products;
CREATE TRIGGER trg_store_products_pos_barcode
  AFTER INSERT OR UPDATE OF barcode ON public.store_products
  FOR EACH ROW EXECUTE FUNCTION public.pos_sync_primary_barcode();

-- Backfill what the merchant app already wrote.
INSERT INTO public.pos_barcodes (store_id, product_id, code)
SELECT DISTINCT ON (sp.store_id, btrim(sp.barcode)) sp.store_id, sp.id, btrim(sp.barcode)
FROM public.store_products sp
WHERE coalesce(btrim(sp.barcode), '') <> ''
ORDER BY sp.store_id, btrim(sp.barcode), sp.created_at
ON CONFLICT (store_id, code) DO NOTHING;

-- ─── 2. Replace a product's barcodes atomically ─────────────────────
-- Raises 'POS|barcode_taken|<code>' when another product of the store owns a code.
CREATE OR REPLACE FUNCTION public.pos_replace_barcodes(
  p_store_id uuid, p_product_id uuid, p_codes text[]
) RETURNS void LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  v_codes text[];
  v_taken text;
BEGIN
  PERFORM 1 FROM public.store_products WHERE id = p_product_id AND store_id = p_store_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS|not_found|Product not found'; END IF;

  SELECT coalesce(array_agg(c ORDER BY ord), '{}') INTO v_codes
  FROM (
    SELECT DISTINCT ON (c) c, ord
    FROM (SELECT btrim(x) AS c, ord FROM unnest(coalesce(p_codes, '{}')) WITH ORDINALITY AS t(x, ord)) s
    WHERE c <> ''
    ORDER BY c, ord
  ) d;

  SELECT b.code INTO v_taken
  FROM public.pos_barcodes b
  WHERE b.store_id = p_store_id AND b.code = ANY (v_codes) AND b.product_id <> p_product_id
  LIMIT 1;
  IF v_taken IS NOT NULL THEN RAISE EXCEPTION 'POS|barcode_taken|%', v_taken; END IF;

  DELETE FROM public.pos_barcodes
  WHERE store_id = p_store_id AND product_id = p_product_id AND NOT (code = ANY (v_codes));

  INSERT INTO public.pos_barcodes (store_id, product_id, code)
  SELECT p_store_id, p_product_id, c FROM unnest(v_codes) AS c
  ON CONFLICT (store_id, code) DO NOTHING;
END $$;

-- ─── 3. Add stock atomically (CSV import of an existing barcode) ───
-- Returns the stock BEFORE the change.
CREATE OR REPLACE FUNCTION public.pos_add_stock(
  p_store_id uuid, p_product_id uuid, p_qty numeric
) RETURNS numeric LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE v_before numeric;
BEGIN
  SELECT stock INTO v_before FROM public.store_products
  WHERE id = p_product_id AND store_id = p_store_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS|not_found|Product not found'; END IF;
  UPDATE public.store_products SET stock = round(greatest(stock + p_qty, 0), 3) WHERE id = p_product_id;
  RETURN v_before;
END $$;

REVOKE EXECUTE ON FUNCTION public.pos_sync_primary_barcode() FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pos_replace_barcodes(uuid, uuid, text[]) FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pos_add_stock(uuid, uuid, numeric) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_replace_barcodes(uuid, uuid, text[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.pos_add_stock(uuid, uuid, numeric) TO service_role;
