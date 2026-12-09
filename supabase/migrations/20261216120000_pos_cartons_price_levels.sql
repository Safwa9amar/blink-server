-- Blink POS: cartons (pack_qty / pack_price / pack barcodes) and till price levels 2 and 3.
-- All additive and nullable (is_pack has a default), so old tills and apps keep working.
--   store_products.pack_qty    units in one carton (null = no carton)
--   store_products.pack_price  price of the whole carton at the till
--   store_products.price_2/3   till price levels 2 (semi-wholesale) and 3 (wholesale); null = level not set
--   pos_barcodes.is_pack       true = this code is printed on the carton
-- Also: pos_replace_barcodes now replaces ONE kind (unit or pack) and leaves the other; a code cannot be both
-- a unit and a pack code of the store; the backup restore carries the new columns.

ALTER TABLE public.store_products
  ADD COLUMN IF NOT EXISTS pack_qty numeric(12,3),
  ADD COLUMN IF NOT EXISTS pack_price numeric(10,2),
  ADD COLUMN IF NOT EXISTS price_2 numeric(10,2),
  ADD COLUMN IF NOT EXISTS price_3 numeric(10,2);

ALTER TABLE public.store_products DROP CONSTRAINT IF EXISTS store_products_pack_qty_check;
ALTER TABLE public.store_products ADD CONSTRAINT store_products_pack_qty_check CHECK (pack_qty IS NULL OR pack_qty > 0);
ALTER TABLE public.store_products DROP CONSTRAINT IF EXISTS store_products_pack_price_check;
ALTER TABLE public.store_products ADD CONSTRAINT store_products_pack_price_check CHECK (pack_price IS NULL OR pack_price >= 0);
ALTER TABLE public.store_products DROP CONSTRAINT IF EXISTS store_products_price_2_check;
ALTER TABLE public.store_products ADD CONSTRAINT store_products_price_2_check CHECK (price_2 IS NULL OR price_2 >= 0);
ALTER TABLE public.store_products DROP CONSTRAINT IF EXISTS store_products_price_3_check;
ALTER TABLE public.store_products ADD CONSTRAINT store_products_price_3_check CHECK (price_3 IS NULL OR price_3 >= 0);

ALTER TABLE public.pos_barcodes ADD COLUMN IF NOT EXISTS is_pack boolean NOT NULL DEFAULT false;

-- Backups written before this migration have no is_pack key: the restore inserts r.is_pack (null), which
-- the NOT NULL would refuse. A BEFORE trigger runs ahead of that check.
CREATE OR REPLACE FUNCTION public.pos_barcodes_default_is_pack()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.is_pack := coalesce(NEW.is_pack, false);
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION public.pos_barcodes_default_is_pack() FROM public, anon, authenticated;
DROP TRIGGER IF EXISTS trg_pos_barcodes_default_is_pack ON public.pos_barcodes;
CREATE TRIGGER trg_pos_barcodes_default_is_pack BEFORE INSERT ON public.pos_barcodes
  FOR EACH ROW EXECUTE FUNCTION public.pos_barcodes_default_is_pack();

-- ─── Replace the barcodes of ONE kind of a product ───────────────────
-- p_is_pack = false (default): the unit codes; true: the carton codes. The other kind is untouched.
-- Raises 'POS|barcode_taken|<code>' when the code belongs to another product, or is already a code of the
-- other kind (of this or another product): a code is either a unit code or a pack code of the store.
DROP FUNCTION IF EXISTS public.pos_replace_barcodes(uuid, uuid, text[]);
CREATE OR REPLACE FUNCTION public.pos_replace_barcodes(
  p_store_id uuid, p_product_id uuid, p_codes text[], p_is_pack boolean DEFAULT false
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
  WHERE b.store_id = p_store_id AND b.code = ANY (v_codes)
    AND (b.product_id <> p_product_id OR b.is_pack <> p_is_pack)
  LIMIT 1;
  IF v_taken IS NOT NULL THEN RAISE EXCEPTION 'POS|barcode_taken|%', v_taken; END IF;

  DELETE FROM public.pos_barcodes
  WHERE store_id = p_store_id AND product_id = p_product_id AND is_pack = p_is_pack AND NOT (code = ANY (v_codes));

  INSERT INTO public.pos_barcodes (store_id, product_id, code, is_pack)
  SELECT p_store_id, p_product_id, c, p_is_pack FROM unnest(v_codes) AS c
  ON CONFLICT (store_id, code) DO NOTHING;
END $$;

REVOKE EXECUTE ON FUNCTION public.pos_replace_barcodes(uuid, uuid, text[], boolean) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_replace_barcodes(uuid, uuid, text[], boolean) TO service_role;

-- ─── Backup: the product fields a restore compares and writes ────────
create or replace function public.pos_backup_product_fields(p public.store_products)
returns jsonb language sql immutable security invoker set search_path = public as $$
  select jsonb_build_object(
    'title', p.title, 'barcode', p.barcode, 'pos_price', p.pos_price, 'cost_price', p.cost_price,
    'stock', p.stock, 'min_stock', p.min_stock, 'sale_unit', p.sale_unit,
    'production_date', p.production_date, 'expiry_date', p.expiry_date,
    'menu_category', p.menu_category, 'category', p.category, 'brand', p.brand, 'image', p.image,
    'pack_qty', p.pack_qty, 'pack_price', p.pack_price, 'price_2', p.price_2, 'price_3', p.price_3)
$$;

-- pos_backup_apply, as in 20261205170100_pos_inventory_callers.sql, with the four new columns in the
-- store_products update.
create or replace function public.pos_backup_apply(p_store_id uuid, p_data jsonb, p_apply boolean)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  -- FK order: parents before children.
  v_tables text[] := array[
    'pos_staff', 'pos_expense_categories', 'pos_income_categories', 'pos_customers', 'pos_suppliers',
    'pos_barcodes', 'pos_payments', 'pos_sales', 'pos_sale_items',
    'pos_supplier_payments', 'pos_supplier_credits',
    'pos_purchase_orders', 'pos_purchase_order_items', 'pos_direct_purchases', 'pos_direct_purchase_items',
    'pos_purchase_price_history',
    'pos_part_purchases', 'pos_part_purchase_items', 'pos_receipt_images',
    'pos_repair_jobs', 'pos_repair_status_events', 'pos_repair_parts', 'pos_repair_payments',
    'pos_expenses', 'pos_capital_entries', 'pos_reports'];
  -- Refs outside the backup scope: [column, target table].
  v_refs jsonb := '{
    "pos_staff": [["created_by","users"]],
    "pos_customers": [["blink_user_id","users"]],
    "pos_payments": [["actor_user_id","users"],["voided_by_user_id","users"]],
    "pos_sales": [["actor_user_id","users"]],
    "pos_sale_items": [["product_id","store_products"],["pack_id","store_packs"]],
    "pos_supplier_payments": [["actor_user_id","users"]],
    "pos_supplier_credits": [["actor_user_id","users"]],
    "pos_purchase_orders": [["actor_user_id","users"]],
    "pos_purchase_order_items": [["product_id","store_products"]],
    "pos_direct_purchases": [["actor_user_id","users"]],
    "pos_direct_purchase_items": [["product_id","store_products"]],
    "pos_purchase_price_history": [["product_id","store_products"]],
    "pos_part_purchases": [["actor_user_id","users"]],
    "pos_repair_jobs": [["actor_user_id","users"]],
    "pos_repair_status_events": [["actor_user_id","users"]],
    "pos_repair_parts": [["product_id","store_products"]],
    "pos_repair_payments": [["actor_user_id","users"]],
    "pos_expenses": [["actor_user_id","users"]],
    "pos_capital_entries": [["actor_user_id","users"]],
    "pos_reports": [["actor_user_id","users"]]
  }'::jsonb;
  v_t text;
  v_rows jsonb;
  v_n int;
  v_new int; v_changed int; v_unchanged int;
  v_cols text; v_sel text; v_set text; v_ex text[]; v_ex2 text[];
  v_ref jsonb; v_before int; v_after int;
  v_bool boolean;
  v_tables_out jsonb := '{}'::jsonb;
  v_warn jsonb := '[]'::jsonb;
  v_skipped int;
begin
  if p_data is null or jsonb_typeof(p_data) <> 'object' then
    raise exception 'invalid:data' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtext('pos_backup:' || p_store_id::text));

  begin -- sub-transaction so a dry run can be rolled back while keeping the report
    -- ── store settings (stores.pos_settings + stores.menu_categories) ──
    v_rows := coalesce(p_data->'store_settings', '[]'::jsonb);
    if jsonb_typeof(v_rows) <> 'array' or jsonb_array_length(v_rows) > 1 then
      raise exception 'invalid:store_settings' using errcode = 'P0001';
    end if;
    if jsonb_array_length(v_rows) = 1 then
      if (v_rows->0->>'id') is distinct from p_store_id::text or (v_rows->0->>'store_id') is distinct from p_store_id::text then
        raise exception 'foreign_store:store_settings' using errcode = 'P0001';
      end if;
      if jsonb_typeof(v_rows->0->'pos_settings') <> 'object' or jsonb_typeof(v_rows->0->'menu_categories') <> 'array' then
        raise exception 'invalid:store_settings' using errcode = 'P0001';
      end if;
      select case when s.pos_settings is not distinct from (v_rows->0->'pos_settings')
                   and s.menu_categories is not distinct from (v_rows->0->'menu_categories') then 0 else 1 end
        into v_changed from public.stores s where s.id = p_store_id;
      if v_changed is null then raise exception 'invalid:store' using errcode = 'P0001'; end if;
      update public.stores set pos_settings = v_rows->0->'pos_settings', menu_categories = v_rows->0->'menu_categories'
       where id = p_store_id and v_changed = 1;
      v_tables_out := v_tables_out || jsonb_build_object('store_settings',
        jsonb_build_object('new', 0, 'changed', v_changed, 'unchanged', 1 - v_changed));
    end if;

    -- ── pos_* tables ──
    foreach v_t in array v_tables loop
      v_rows := coalesce(p_data->v_t, '[]'::jsonb);
      if jsonb_typeof(v_rows) <> 'array' then raise exception 'invalid:%', v_t using errcode = 'P0001'; end if;
      v_n := jsonb_array_length(v_rows);
      if v_n = 0 then
        v_tables_out := v_tables_out || jsonb_build_object(v_t, jsonb_build_object('new', 0, 'changed', 0, 'unchanged', 0));
        continue;
      end if;
      if exists (select 1 from jsonb_array_elements(v_rows) r where r->>'store_id' is distinct from p_store_id::text) then
        raise exception 'foreign_store:%', v_t using errcode = 'P0001';
      end if;
      if (select count(distinct r->>'id') from jsonb_array_elements(v_rows) r) <> v_n
         or exists (select 1 from jsonb_array_elements(v_rows) r where r->>'id' is null) then
        raise exception 'duplicate_id:%', v_t using errcode = 'P0001';
      end if;
      execute format('select exists (select 1 from public.%I e join jsonb_array_elements($1) r on e.id = (r->>''id'')::uuid where e.store_id <> $2)', v_t)
        into v_bool using v_rows, p_store_id;
      if v_bool then raise exception 'foreign_store:%', v_t using errcode = 'P0001'; end if;

      -- Barcodes of products that no longer exist are skipped (product_id is NOT NULL).
      if v_t = 'pos_barcodes' then
        -- ... and so are codes a different barcode row already owns (unique per store).
        select coalesce(jsonb_agg(r), '[]'::jsonb) into v_rows from jsonb_array_elements(v_rows) r
         where exists (select 1 from public.store_products p where p.id = (r->>'product_id')::uuid and p.store_id = p_store_id)
           and not exists (select 1 from public.pos_barcodes b where b.store_id = p_store_id and b.code = r->>'code' and b.id <> (r->>'id')::uuid);
        v_skipped := v_n - jsonb_array_length(v_rows);
        if v_skipped > 0 then
          v_warn := v_warn || jsonb_build_array(jsonb_build_object('code', 'rows_skipped', 'table', v_t, 'count', v_skipped));
        end if;
        v_n := jsonb_array_length(v_rows);
      end if;
      -- Dangling references outside the backup scope -> null (with a warning).
      for v_ref in select * from jsonb_array_elements(coalesce(v_refs->v_t, '[]'::jsonb)) loop
        select count(*) into v_before from jsonb_array_elements(v_rows) r where r->>(v_ref->>0) is not null;
        v_rows := public.pos_backup_clear_refs(v_rows, v_ref->>0, v_ref->>1, p_store_id);
        select count(*) into v_after from jsonb_array_elements(v_rows) r where r->>(v_ref->>0) is not null;
        if v_before > v_after then
          v_warn := v_warn || jsonb_build_array(jsonb_build_object('code', 'refs_cleared', 'table', v_t, 'column', v_ref->>0, 'count', v_before - v_after));
        end if;
      end loop;

      v_ex := array['updated_at'];
      if v_t = 'pos_staff' then v_ex := v_ex || array['pin_hash', 'pin_failed_attempts', 'pin_locked_until']; end if;

      select string_agg(format('%I', a.attname), ', ' order by a.attnum),
             string_agg(case
               when v_t = 'pos_staff' and a.attname = 'pin_hash' then '''!''::text'
               when v_t = 'pos_staff' and a.attname = 'pin_failed_attempts' then '0'
               when v_t = 'pos_staff' and a.attname = 'pin_locked_until' then 'null'
               when v_t = 'pos_repair_jobs' and a.attname = 'warranty_of_id' then 'null'
               else format('r.%I', a.attname) end, ', ' order by a.attnum),
             string_agg(format('%1$I = excluded.%1$I', a.attname), ', ' order by a.attnum)
               filter (where a.attname not in ('id', 'store_id') and a.attname <> all (v_ex[2:]))
        into v_cols, v_sel, v_set
        from pg_attribute a
       where a.attrelid = ('public.' || v_t)::regclass and a.attnum > 0 and not a.attisdropped and a.attgenerated = '';
      v_ex2 := v_ex;
      if v_t = 'pos_repair_jobs' then
        -- warranty_of_id is restored in a second pass (the parent may come later in the file).
        v_set := replace(v_set, 'warranty_of_id = excluded.warranty_of_id', 'warranty_of_id = tgt.warranty_of_id');
        v_ex2 := v_ex2 || array['warranty_of_id'];
      end if;

      execute format(
        'with r as (select * from jsonb_populate_recordset(null::public.%1$I, $1)) '
        'select count(*) filter (where e.id is null), '
        'count(*) filter (where e.id is not null and (to_jsonb(e) - $2) is distinct from (to_jsonb(r) - $2)), '
        'count(*) filter (where e.id is not null and (to_jsonb(e) - $2) is not distinct from (to_jsonb(r) - $2)) '
        'from r left join public.%1$I e on e.id = r.id', v_t)
        into v_new, v_changed, v_unchanged using v_rows, v_ex;

      execute format(
        'insert into public.%1$I as tgt (%2$s) select %3$s from jsonb_populate_recordset(null::public.%1$I, $1) r '
        'on conflict (id) do update set %4$s where (to_jsonb(tgt) - $2) is distinct from (to_jsonb(excluded) - $2)',
        v_t, v_cols, v_sel, v_set) using v_rows, v_ex2;

      if v_t = 'pos_repair_jobs' then
        update public.pos_repair_jobs j set warranty_of_id = r.warranty_of_id
          from jsonb_populate_recordset(null::public.pos_repair_jobs, v_rows) r
         where j.id = r.id and r.warranty_of_id is not null and j.warranty_of_id is distinct from r.warranty_of_id
           and exists (select 1 from public.pos_repair_jobs w where w.id = r.warranty_of_id and w.store_id = p_store_id);
      end if;
      if v_t = 'pos_staff' and v_new > 0 then
        v_warn := v_warn || jsonb_build_array(jsonb_build_object('code', 'staff_need_pin', 'table', v_t, 'count', v_new));
      end if;
      v_tables_out := v_tables_out || jsonb_build_object(v_t, jsonb_build_object('new', v_new, 'changed', v_changed, 'unchanged', v_unchanged));
    end loop;

    -- ── store_products: POS fields of products that still exist here ──
    -- (after pos_barcodes: updating store_products.barcode fires pos_sync_primary_barcode, which
    -- would otherwise create the primary barcode row under a new id first)
    v_rows := coalesce(p_data->'store_products', '[]'::jsonb);
    if jsonb_typeof(v_rows) <> 'array' then raise exception 'invalid:store_products' using errcode = 'P0001'; end if;
    if jsonb_array_length(v_rows) > 0 then
      if exists (select 1 from jsonb_array_elements(v_rows) r where r->>'store_id' is distinct from p_store_id::text) then
        raise exception 'foreign_store:store_products' using errcode = 'P0001';
      end if;
      select count(*) filter (where p.id is null),
             count(*) filter (where p.id is not null and public.pos_backup_product_fields(p) is distinct from public.pos_backup_product_fields(r)),
             count(*) filter (where p.id is not null and public.pos_backup_product_fields(p) is not distinct from public.pos_backup_product_fields(r))
        into v_skipped, v_changed, v_unchanged
        from jsonb_populate_recordset(null::public.store_products, v_rows) r
        left join public.store_products p on p.id = r.id and p.store_id = p_store_id;
      perform pos_stock_ctx('{"reason":"backup_restore"}'::jsonb);
      update public.store_products p set
          title = r.title, barcode = r.barcode, pos_price = r.pos_price, cost_price = r.cost_price,
          stock = r.stock, min_stock = r.min_stock, sale_unit = r.sale_unit,
          production_date = r.production_date, expiry_date = r.expiry_date,
          menu_category = r.menu_category, category = r.category, brand = r.brand, image = r.image,
          pack_qty = r.pack_qty, pack_price = r.pack_price, price_2 = r.price_2, price_3 = r.price_3
        from jsonb_populate_recordset(null::public.store_products, v_rows) r
       where p.id = r.id and p.store_id = p_store_id
         and public.pos_backup_product_fields(p) is distinct from public.pos_backup_product_fields(r);
      perform pos_stock_ctx('{}'::jsonb);
      v_tables_out := v_tables_out || jsonb_build_object('store_products',
        jsonb_build_object('new', 0, 'changed', v_changed, 'unchanged', v_unchanged, 'skipped', v_skipped));
      if v_skipped > 0 then
        v_warn := v_warn || jsonb_build_array(jsonb_build_object('code', 'products_missing', 'table', 'store_products', 'count', v_skipped));
      end if;
    end if;

    if not p_apply then raise exception 'dry run' using errcode = 'PB001'; end if;
  exception when sqlstate 'PB001' then
    null; -- rolled back to the sub-transaction start; v_* survive
  end;
  return jsonb_build_object('applied', p_apply, 'tables', v_tables_out, 'warnings', v_warn);
end $$;
