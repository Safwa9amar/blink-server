-- Blink POS — scan a supplier invoice into a purchase.
-- Tables: pos_invoice_scans (one row per scanned invoice: pages in the private `pos-invoices`
-- bucket, OCR words, the AI/matching result), pos_scan_links ("send from phone" QR links),
-- pos_supplier_aliases (what a supplier's line wording means in this store's catalogue).
-- pos_save_invoice_scan() books the purchase in ONE transaction by calling the existing
-- purchase functions (pos_purchase_order_create/receive, pos_direct_purchase_create,
-- pos_supplier_payment_save), so stock / cost price / price history / supplier balance rules
-- stay identical to the manual flows. Errors are `raise exception 'code:<code>[:<arg>]'`.
-- Service role only (RLS on, no policies; functions revoked from everyone else).

-- ── tables ──────────────────────────────────────────────────────────────────
create table if not exists public.pos_invoice_scans (
  id                 uuid primary key default gen_random_uuid(),
  store_id           uuid not null references public.stores(id) on delete cascade,
  status             text not null default 'ready' check (status in ('ready','failed','saved','discarded')),
  source             text not null default 'upload' check (source in ('upload','camera','phone')),
  page_paths         text[] not null default '{}',
  page_sizes         jsonb not null default '[]'::jsonb,
  ocr                jsonb,
  result             jsonb,
  error              text,
  model              text,
  saved_kind         text check (saved_kind in ('supplier','direct')),
  purchase_order_id  uuid references public.pos_purchase_orders(id) on delete set null,
  direct_purchase_id uuid references public.pos_direct_purchases(id) on delete set null,
  staff_id           uuid references public.pos_staff(id) on delete set null,
  actor_user_id      uuid references public.users(id) on delete set null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index if not exists idx_pos_invoice_scans_store on public.pos_invoice_scans(store_id, created_at desc);

create table if not exists public.pos_scan_links (
  id            uuid primary key default gen_random_uuid(),
  store_id      uuid not null references public.stores(id) on delete cascade,
  token_hash    text not null unique,                 -- sha256 hex of a 32-byte random token
  expires_at    timestamptz not null,
  scan_id       uuid references public.pos_invoice_scans(id) on delete set null,
  used_at       timestamptz,
  staff_id      uuid references public.pos_staff(id) on delete set null,
  actor_user_id uuid references public.users(id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists idx_pos_scan_links_store on public.pos_scan_links(store_id, created_at desc);

create table if not exists public.pos_supplier_aliases (
  id          uuid primary key default gen_random_uuid(),
  store_id    uuid not null references public.stores(id) on delete cascade,
  supplier_id uuid references public.pos_suppliers(id) on delete cascade,
  vendor_key  text not null default '',               -- normalised vendor name (direct purchases); '' when supplier_id is set
  raw_key     text not null,                          -- normalised raw line name
  product_id  uuid not null references public.store_products(id) on delete cascade,
  pack_size   numeric(12,3) not null default 1,
  hits        integer not null default 1,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create unique index if not exists uq_pos_supplier_aliases_key
  on public.pos_supplier_aliases (store_id, (coalesce(supplier_id::text, '')), vendor_key, raw_key);
create index if not exists idx_pos_supplier_aliases_product on public.pos_supplier_aliases(product_id);

-- ── invoice fields on purchases ─────────────────────────────────────────────
alter table public.pos_purchase_orders
  add column if not exists invoice_number text,
  add column if not exists invoice_date date,
  add column if not exists scan_id uuid references public.pos_invoice_scans(id) on delete set null;
alter table public.pos_direct_purchases
  add column if not exists invoice_number text,
  add column if not exists invoice_date date,
  add column if not exists scan_id uuid references public.pos_invoice_scans(id) on delete set null;
create index if not exists idx_pos_purchase_orders_invoice on public.pos_purchase_orders(store_id, invoice_number);
create index if not exists idx_pos_direct_purchases_invoice on public.pos_direct_purchases(store_id, invoice_number);

-- ── RLS (on, no policies) + updated_at triggers ─────────────────────────────
do $$
declare t text;
begin
  foreach t in array array['pos_invoice_scans','pos_scan_links','pos_supplier_aliases'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from anon, authenticated', t);
    execute format('drop trigger if exists trg_%s_updated_at on public.%I', t, t);
    execute format('create trigger trg_%s_updated_at before update on public.%I for each row execute function update_updated_at()', t, t);
  end loop;
end $$;

-- ── private bucket for the invoice pages (<store_id>/<scan_id>/<n>.jpg) ─────
insert into storage.buckets (id, name, public)
values ('pos-invoices', 'pos-invoices', false)
on conflict (id) do nothing;

-- ── pos_save_invoice_scan ───────────────────────────────────────────────────
-- p: {
--   kind: 'supplier'|'direct',
--   supplier_id?, new_supplier?: { name, phone, tax_id? },       (kind = supplier)
--   vendor_name?, vendor_key?,                                   (kind = direct; vendor_key = normalised name)
--   invoice_number?, invoice_date?, force_duplicate?,
--   payment?: { mode: 'full'|'partial'|'credit', amount? },      (kind = supplier)
--   lines: [{ product_id, quantity, cost_price, update_cost, raw_key?, pack_size? }]
-- }
-- Returns { kind, purchase_id, invoice_number, products_restocked, units_received, cost_updates, supplier }.
create or replace function public.pos_save_invoice_scan(
  p_store_id uuid, p_scan_id uuid, p jsonb, p_staff_id uuid, p_actor uuid
) returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  v_scan public.pos_invoice_scans;
  v_kind text := p->>'kind';
  v_inv text := nullif(btrim(coalesce(p->>'invoice_number', '')), '');
  v_inv_date date := nullif(p->>'invoice_date', '')::date;
  v_force boolean := coalesce((p->>'force_duplicate')::boolean, false);
  v_lines jsonb := p->'lines';
  v_items jsonb;
  v_supplier_id uuid;
  v_supplier public.pos_suppliers;
  v_ns jsonb := p->'new_supplier';
  v_vendor text := nullif(btrim(coalesce(p->>'vendor_name', '')), '');
  v_vendor_key text := coalesce(p->>'vendor_key', '');
  v_dup record;
  v_pid uuid;
  v_total numeric(12,2);
  v_pay_mode text := coalesce(p#>>'{payment,mode}', 'credit');
  v_pay_amt numeric(12,2);
  v_ln jsonb;
  v_keep jsonb;
  v_stats record;
  v_cost_updates int := 0;
  v_balance numeric(12,2);
  v_po_items jsonb;
begin
  select * into v_scan from public.pos_invoice_scans where id = p_scan_id and store_id = p_store_id for update;
  if not found then raise exception 'code:scan_not_found'; end if;
  if v_scan.status <> 'ready' then raise exception 'code:scan_not_ready'; end if;
  if v_kind is null or v_kind not in ('supplier','direct') then raise exception 'code:invalid_kind'; end if;
  if jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then raise exception 'code:empty_order'; end if;

  -- Remember the cost price of products whose cost must NOT follow this invoice
  -- (a product keeps following it when any of its lines asks for the update).
  select coalesce(jsonb_agg(jsonb_build_object('id', sp.id, 'cost', sp.cost_price)), '[]'::jsonb) into v_keep
    from public.store_products sp
    where sp.store_id = p_store_id
      and sp.id in (
        select (l->>'product_id')::uuid from jsonb_array_elements(v_lines) l
        group by 1 having not bool_or(coalesce((l->>'update_cost')::boolean, true))
      );

  select count(distinct (l->>'product_id')) filter (where coalesce((l->>'update_cost')::boolean, true))
    into v_cost_updates from jsonb_array_elements(v_lines) l;

  if v_kind = 'supplier' then
    -- ── supplier: existing or new ──
    if v_ns is not null and jsonb_typeof(v_ns) = 'object' then
      if nullif(btrim(coalesce(v_ns->>'name', '')), '') is null or nullif(btrim(coalesce(v_ns->>'phone', '')), '') is null then
        raise exception 'code:supplier_required';
      end if;
      insert into public.pos_suppliers (store_id, name, phone, tax_id)
      values (p_store_id, btrim(v_ns->>'name'), btrim(v_ns->>'phone'), nullif(btrim(coalesce(v_ns->>'tax_id', '')), ''))
      returning id into v_supplier_id;
    else
      v_supplier_id := nullif(p->>'supplier_id', '')::uuid;
      if v_supplier_id is null then raise exception 'code:supplier_required'; end if;
    end if;
    perform 1 from public.pos_suppliers where id = v_supplier_id and store_id = p_store_id for update;
    if not found then raise exception 'code:supplier_not_found'; end if;

    if v_inv is not null and not v_force then
      select id, coalesce(invoice_date::text, order_date::date::text) as d, invoice_number into v_dup
        from public.pos_purchase_orders
        where store_id = p_store_id and supplier_id = v_supplier_id
          and lower(btrim(invoice_number)) = lower(v_inv) and status <> 'cancelled'
        order by created_at desc limit 1;
      if found then raise exception 'code:duplicate_invoice:supplier:%:%:%', v_dup.id, v_dup.d, v_dup.invoice_number; end if;
    end if;

    select coalesce(jsonb_agg(jsonb_build_object(
        'product_id', l->>'product_id', 'quantity', l->'quantity', 'cost_price', l->'cost_price')), '[]'::jsonb)
      into v_items from jsonb_array_elements(v_lines) l;
    v_pid := public.pos_purchase_order_create(p_store_id, v_supplier_id, null, null, v_items, p_staff_id, p_actor);

    -- Deliver everything on the invoice at once: stock-in, cost price, history, supplier balance.
    select jsonb_agg(jsonb_build_object('item_id', id, 'received_now', quantity))
      into v_po_items from public.pos_purchase_order_items where purchase_order_id = v_pid;
    perform public.pos_purchase_order_receive(p_store_id, v_pid, v_po_items);

    update public.pos_purchase_orders
      set invoice_number = v_inv, invoice_date = v_inv_date, scan_id = p_scan_id
      where id = v_pid returning total_cost into v_total;

    -- ── payment ──
    if v_pay_mode = 'full' then
      v_pay_amt := v_total;
    elsif v_pay_mode = 'partial' then
      v_pay_amt := round(coalesce((p#>>'{payment,amount}')::numeric, 0), 2);
      if v_pay_amt <= 0 or v_pay_amt > v_total then raise exception 'code:invalid_amount'; end if;
    elsif v_pay_mode = 'credit' then
      v_pay_amt := 0;
    else
      raise exception 'code:invalid_amount';
    end if;
    if v_pay_amt > 0 then
      perform public.pos_supplier_payment_save(
        p_store_id, v_supplier_id, null, v_pay_amt,
        case when v_inv is null then 'Scanned invoice' else 'Invoice ' || v_inv end, p_staff_id, p_actor);
    end if;
  else
    -- ── direct purchase ──
    if v_inv is not null and not v_force then
      select id, coalesce(invoice_date::text, purchase_date::date::text) as d, invoice_number into v_dup
        from public.pos_direct_purchases
        where store_id = p_store_id and lower(btrim(coalesce(vendor_name, ''))) = lower(coalesce(v_vendor, ''))
          and lower(btrim(invoice_number)) = lower(v_inv)
        order by created_at desc limit 1;
      if found then raise exception 'code:duplicate_invoice:direct:%:%:%', v_dup.id, v_dup.d, v_dup.invoice_number; end if;
    end if;

    select coalesce(jsonb_agg(jsonb_build_object(
        'product_id', l->>'product_id', 'quantity', l->'quantity', 'cost_price', l->'cost_price',
        'update_product', false)), '[]'::jsonb)
      into v_items from jsonb_array_elements(v_lines) l;
    v_pid := public.pos_direct_purchase_create(p_store_id, v_vendor, null, v_items, p_staff_id, p_actor);
    update public.pos_direct_purchases
      set invoice_number = v_inv, invoice_date = v_inv_date, scan_id = p_scan_id
      where id = v_pid;
  end if;

  -- Cost price stays where it was for lines that did not ask to update it.
  for v_ln in select * from jsonb_array_elements(v_keep) loop
    update public.store_products set cost_price = nullif(v_ln->>'cost', '')::numeric
      where id = (v_ln->>'id')::uuid and store_id = p_store_id;
  end loop;

  -- ── alias memory (this supplier / vendor's wording -> product) ──
  for v_ln in select * from jsonb_array_elements(v_lines) loop
    if nullif(btrim(coalesce(v_ln->>'raw_key', '')), '') is null then continue; end if;
    insert into public.pos_supplier_aliases (store_id, supplier_id, vendor_key, raw_key, product_id, pack_size)
    values (p_store_id, v_supplier_id, case when v_kind = 'supplier' then '' else v_vendor_key end,
            btrim(v_ln->>'raw_key'), (v_ln->>'product_id')::uuid,
            greatest(coalesce((v_ln->>'pack_size')::numeric, 1), 0.001))
    on conflict (store_id, (coalesce(supplier_id::text, '')), vendor_key, raw_key)
    do update set product_id = excluded.product_id, pack_size = excluded.pack_size,
                  hits = public.pos_supplier_aliases.hits + 1;
  end loop;

  update public.pos_invoice_scans
    set status = 'saved', saved_kind = v_kind,
        purchase_order_id = case when v_kind = 'supplier' then v_pid end,
        direct_purchase_id = case when v_kind = 'direct' then v_pid end
    where id = p_scan_id;

  select count(distinct (l->>'product_id')) as products, coalesce(sum(round((l->>'quantity')::numeric, 3)), 0) as units
    into v_stats from jsonb_array_elements(v_lines) l;

  if v_kind = 'supplier' then
    select * into v_supplier from public.pos_suppliers where id = v_supplier_id;
    v_balance := v_supplier.balance;
  end if;

  return jsonb_build_object(
    'kind', v_kind,
    'purchase_id', v_pid,
    'invoice_number', v_inv,
    'products_restocked', v_stats.products,
    'units_received', v_stats.units,
    'cost_updates', v_cost_updates,
    'supplier', case when v_kind = 'supplier'
      then jsonb_build_object('id', v_supplier.id, 'name', v_supplier.name, 'balance', v_balance) end
  );
end $$;

revoke execute on function public.pos_save_invoice_scan(uuid, uuid, jsonb, uuid, uuid) from public, anon, authenticated;
grant execute on function public.pos_save_invoice_scan(uuid, uuid, jsonb, uuid, uuid) to service_role;
