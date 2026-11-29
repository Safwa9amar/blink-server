-- Blink POS — suppliers + purchases (domain D3).
-- Every stored balance / stock change for suppliers, purchase orders and direct
-- purchases happens here, in one transaction with row locks:
--   pos_suppliers.balance (what the shop owes), store_products.stock / cost_price / pos_price.
-- Errors are `raise exception 'code:<code>[:<arg>]'`; blink-server maps them to 4xx.
-- Called with the service role only (security invoker + revoked from everyone else).

-- ── supplier payments (balance -= amount) ───────────────────────────────────
create or replace function public.pos_supplier_payment_save(
  p_store_id uuid, p_supplier_id uuid, p_payment_id uuid,
  p_amount numeric, p_notes text, p_staff_id uuid, p_actor uuid
) returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  v_amount numeric(12,2) := round(p_amount, 2);
  v_old public.pos_supplier_payments;
  v_diff numeric(12,2);
  v_row public.pos_supplier_payments;
  v_balance numeric(12,2);
begin
  if v_amount is null or v_amount <= 0 then raise exception 'code:invalid_amount'; end if;
  perform 1 from public.pos_suppliers where id = p_supplier_id and store_id = p_store_id for update;
  if not found then raise exception 'code:supplier_not_found'; end if;

  if p_payment_id is null then
    insert into public.pos_supplier_payments (store_id, supplier_id, amount, notes, staff_id, actor_user_id)
    values (p_store_id, p_supplier_id, v_amount, nullif(p_notes, ''), p_staff_id, p_actor)
    returning * into v_row;
    v_diff := v_amount;
  else
    select * into v_old from public.pos_supplier_payments
      where id = p_payment_id and store_id = p_store_id for update;
    if not found then raise exception 'code:payment_not_found'; end if;
    if v_old.supplier_id <> p_supplier_id then raise exception 'code:supplier_mismatch'; end if;
    v_diff := round(v_amount - v_old.amount, 2);
    update public.pos_supplier_payments set amount = v_amount, notes = nullif(p_notes, '')
      where id = p_payment_id returning * into v_row;
  end if;

  update public.pos_suppliers set balance = round(balance - v_diff, 2)
    where id = p_supplier_id returning balance into v_balance;
  return jsonb_build_object('payment', to_jsonb(v_row), 'balance', v_balance);
end $$;

create or replace function public.pos_supplier_payment_delete(p_store_id uuid, p_payment_id uuid)
returns uuid language plpgsql security invoker set search_path = public as $$
declare v_pay public.pos_supplier_payments;
begin
  select * into v_pay from public.pos_supplier_payments
    where id = p_payment_id and store_id = p_store_id;
  if not found then raise exception 'code:payment_not_found'; end if;
  perform 1 from public.pos_suppliers where id = v_pay.supplier_id for update;
  -- Re-read under the supplier lock so two concurrent deletes cannot both reverse it.
  select * into v_pay from public.pos_supplier_payments where id = p_payment_id for update;
  if not found then raise exception 'code:payment_not_found'; end if;
  update public.pos_suppliers set balance = round(balance + v_pay.amount, 2) where id = v_pay.supplier_id;
  delete from public.pos_supplier_payments where id = v_pay.id;
  return v_pay.supplier_id;
end $$;

-- ── supplier credits / debt adjustments (balance += amount) ─────────────────
create or replace function public.pos_supplier_credit_save(
  p_store_id uuid, p_supplier_id uuid, p_credit_id uuid,
  p_amount numeric, p_reason text, p_staff_id uuid, p_actor uuid
) returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  v_amount numeric(12,2) := round(p_amount, 2);
  v_old public.pos_supplier_credits;
  v_diff numeric(12,2);
  v_row public.pos_supplier_credits;
  v_balance numeric(12,2);
begin
  if v_amount is null or v_amount <= 0 then raise exception 'code:invalid_amount'; end if;
  if p_reason is null or btrim(p_reason) = '' then raise exception 'code:reason_required'; end if;
  perform 1 from public.pos_suppliers where id = p_supplier_id and store_id = p_store_id for update;
  if not found then raise exception 'code:supplier_not_found'; end if;

  if p_credit_id is null then
    insert into public.pos_supplier_credits (store_id, supplier_id, amount, reason, staff_id, actor_user_id)
    values (p_store_id, p_supplier_id, v_amount, btrim(p_reason), p_staff_id, p_actor)
    returning * into v_row;
    v_diff := v_amount;
  else
    select * into v_old from public.pos_supplier_credits
      where id = p_credit_id and store_id = p_store_id for update;
    if not found then raise exception 'code:credit_not_found'; end if;
    if v_old.supplier_id <> p_supplier_id then raise exception 'code:supplier_mismatch'; end if;
    v_diff := round(v_amount - v_old.amount, 2);
    update public.pos_supplier_credits set amount = v_amount, reason = btrim(p_reason)
      where id = p_credit_id returning * into v_row;
  end if;

  update public.pos_suppliers set balance = round(balance + v_diff, 2)
    where id = p_supplier_id returning balance into v_balance;
  return jsonb_build_object('credit', to_jsonb(v_row), 'balance', v_balance);
end $$;

create or replace function public.pos_supplier_credit_delete(p_store_id uuid, p_credit_id uuid)
returns uuid language plpgsql security invoker set search_path = public as $$
declare v_cr public.pos_supplier_credits;
begin
  select * into v_cr from public.pos_supplier_credits where id = p_credit_id and store_id = p_store_id;
  if not found then raise exception 'code:credit_not_found'; end if;
  perform 1 from public.pos_suppliers where id = v_cr.supplier_id for update;
  select * into v_cr from public.pos_supplier_credits where id = p_credit_id for update;
  if not found then raise exception 'code:credit_not_found'; end if;
  update public.pos_suppliers set balance = round(balance - v_cr.amount, 2) where id = v_cr.supplier_id;
  delete from public.pos_supplier_credits where id = v_cr.id;
  return v_cr.supplier_id;
end $$;

-- ── purchase orders ─────────────────────────────────────────────────────────
-- p_items: [{ product_id, quantity, cost_price }]. The supplier balance is NOT charged
-- on creation — only what is actually delivered is charged (see pos_purchase_order_receive).
create or replace function public.pos_purchase_order_create(
  p_store_id uuid, p_supplier_id uuid, p_expected timestamptz, p_notes text,
  p_items jsonb, p_staff_id uuid, p_actor uuid
) returns uuid language plpgsql security invoker set search_path = public as $$
declare
  v_po uuid;
  v_it jsonb;
  v_prod public.store_products;
  v_qty numeric(12,3);
  v_cost numeric(12,2);
  v_item uuid;
  v_total numeric(12,2) := 0;
begin
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'code:empty_order';
  end if;
  perform 1 from public.pos_suppliers where id = p_supplier_id and store_id = p_store_id;
  if not found then raise exception 'code:supplier_not_found'; end if;

  insert into public.pos_purchase_orders (store_id, supplier_id, expected_delivery_date, notes, total_cost, status, staff_id, actor_user_id)
  values (p_store_id, p_supplier_id, p_expected, nullif(p_notes, ''), 0, 'pending', p_staff_id, p_actor)
  returning id into v_po;

  for v_it in select * from jsonb_array_elements(p_items) loop
    v_qty := round((v_it->>'quantity')::numeric, 3);
    v_cost := round(coalesce((v_it->>'cost_price')::numeric, 0), 2);
    if v_qty is null or v_qty <= 0 or v_cost < 0 then raise exception 'code:invalid_item'; end if;
    select * into v_prod from public.store_products
      where id = (v_it->>'product_id')::uuid and store_id = p_store_id;
    if not found then raise exception 'code:product_not_found'; end if;

    insert into public.pos_purchase_order_items (store_id, purchase_order_id, product_id, product_title, quantity, received_quantity, cost_price)
    values (p_store_id, v_po, v_prod.id, v_prod.title, v_qty, 0, v_cost)
    returning id into v_item;
    -- Price history is logged when the order is placed (as in safwanPos); receiving refreshes its date.
    insert into public.pos_purchase_price_history (store_id, product_id, product_title, price, purchase_order_item_id)
    values (p_store_id, v_prod.id, v_prod.title, v_cost, v_item);
    v_total := v_total + round(v_cost * v_qty, 2);
  end loop;

  update public.pos_purchase_orders set total_cost = v_total where id = v_po;
  return v_po;
end $$;

-- Replace the lines of an order that has not received anything yet.
create or replace function public.pos_purchase_order_update(
  p_store_id uuid, p_po_id uuid, p_expected timestamptz, p_notes text, p_items jsonb
) returns uuid language plpgsql security invoker set search_path = public as $$
declare
  v_po public.pos_purchase_orders;
  v_it jsonb;
  v_prod public.store_products;
  v_qty numeric(12,3);
  v_cost numeric(12,2);
  v_item uuid;
  v_total numeric(12,2) := 0;
begin
  select * into v_po from public.pos_purchase_orders where id = p_po_id and store_id = p_store_id for update;
  if not found then raise exception 'code:po_not_found'; end if;
  if v_po.status <> 'pending' then raise exception 'code:po_not_pending'; end if;
  if exists (select 1 from public.pos_purchase_order_items where purchase_order_id = p_po_id and received_quantity > 0) then
    raise exception 'code:po_has_received';
  end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'code:empty_order';
  end if;

  delete from public.pos_purchase_price_history
    where purchase_order_item_id in (select id from public.pos_purchase_order_items where purchase_order_id = p_po_id);
  delete from public.pos_purchase_order_items where purchase_order_id = p_po_id;

  for v_it in select * from jsonb_array_elements(p_items) loop
    v_qty := round((v_it->>'quantity')::numeric, 3);
    v_cost := round(coalesce((v_it->>'cost_price')::numeric, 0), 2);
    if v_qty is null or v_qty <= 0 or v_cost < 0 then raise exception 'code:invalid_item'; end if;
    select * into v_prod from public.store_products
      where id = (v_it->>'product_id')::uuid and store_id = p_store_id;
    if not found then raise exception 'code:product_not_found'; end if;
    insert into public.pos_purchase_order_items (store_id, purchase_order_id, product_id, product_title, quantity, received_quantity, cost_price)
    values (p_store_id, p_po_id, v_prod.id, v_prod.title, v_qty, 0, v_cost)
    returning id into v_item;
    insert into public.pos_purchase_price_history (store_id, product_id, product_title, price, purchase_order_item_id)
    values (p_store_id, v_prod.id, v_prod.title, v_cost, v_item);
    v_total := v_total + round(v_cost * v_qty, 2);
  end loop;

  update public.pos_purchase_orders set expected_delivery_date = p_expected, notes = nullif(p_notes, ''), total_cost = v_total
    where id = p_po_id;
  return p_po_id;
end $$;

-- Only PENDING orders with nothing received; nothing was charged, so nothing is reversed.
create or replace function public.pos_purchase_order_delete(p_store_id uuid, p_po_id uuid)
returns uuid language plpgsql security invoker set search_path = public as $$
declare v_po public.pos_purchase_orders;
begin
  select * into v_po from public.pos_purchase_orders where id = p_po_id and store_id = p_store_id for update;
  if not found then raise exception 'code:po_not_found'; end if;
  if v_po.status <> 'pending' then raise exception 'code:po_not_pending'; end if;
  if exists (select 1 from public.pos_purchase_order_items where purchase_order_id = p_po_id and received_quantity > 0) then
    raise exception 'code:po_has_received';
  end if;
  delete from public.pos_purchase_price_history
    where purchase_order_item_id in (select id from public.pos_purchase_order_items where purchase_order_id = p_po_id);
  delete from public.pos_purchase_orders where id = p_po_id;
  return v_po.supplier_id;
end $$;

-- Books a delivery: raises stock, records received quantities, refreshes the product's cost
-- price + the price-history row, and charges the supplier for exactly what arrived.
-- p_lines: [{ item_id, received_now }]; duplicate item ids are summed before validating.
-- Returns { supplier_id, status, stock_changes: [{ product_id, before }] } (before = stock pre-receipt).
create or replace function public.pos_purchase_order_receive(
  p_store_id uuid, p_po_id uuid, p_lines jsonb
) returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  v_po public.pos_purchase_orders;
  v_line record;
  v_item public.pos_purchase_order_items;
  v_before numeric(12,3);
  v_charge numeric(12,2) := 0;
  v_changes jsonb := '[]'::jsonb;
  v_status public.pos_purchase_order_status;
  v_n int := 0;
begin
  select * into v_po from public.pos_purchase_orders where id = p_po_id and store_id = p_store_id for update;
  if not found then raise exception 'code:po_not_found'; end if;
  if v_po.status = 'cancelled' then raise exception 'code:po_cancelled'; end if;
  if jsonb_typeof(p_lines) <> 'array' then raise exception 'code:nothing_to_receive'; end if;

  perform 1 from public.pos_suppliers where id = v_po.supplier_id for update;

  -- Ordered by item id so concurrent receipts take product locks in a stable order.
  for v_line in
    select (l->>'item_id')::uuid as item_id, sum(round((l->>'received_now')::numeric, 3)) as qty
    from jsonb_array_elements(p_lines) l
    where coalesce((l->>'received_now')::numeric, 0) > 0
    group by 1 order by 1
  loop
    select * into v_item from public.pos_purchase_order_items
      where id = v_line.item_id and purchase_order_id = p_po_id for update;
    if not found then raise exception 'code:item_not_found:%', v_line.item_id; end if;
    if v_item.received_quantity + v_line.qty > v_item.quantity then
      raise exception 'code:over_receive:%', v_item.product_title;
    end if;

    v_n := v_n + 1;
    update public.pos_purchase_order_items set received_quantity = received_quantity + v_line.qty where id = v_item.id;

    if v_item.product_id is not null then
      select stock into v_before from public.store_products
        where id = v_item.product_id and store_id = p_store_id for update;
      if found then
        update public.store_products
          set stock = stock + v_line.qty, cost_price = v_item.cost_price
          where id = v_item.product_id;
        v_changes := v_changes || jsonb_build_object('product_id', v_item.product_id, 'before', v_before);
      end if;
    end if;

    update public.pos_purchase_price_history set price = v_item.cost_price, purchase_date = now()
      where purchase_order_item_id = v_item.id;
    v_charge := v_charge + round(v_item.cost_price * v_line.qty, 2);
  end loop;

  if v_n = 0 then raise exception 'code:nothing_to_receive'; end if;

  if v_charge > 0 then
    update public.pos_suppliers set balance = round(balance + v_charge, 2) where id = v_po.supplier_id;
  end if;

  select case when bool_and(received_quantity >= quantity) then 'completed' else 'partially_received' end::public.pos_purchase_order_status
    into v_status from public.pos_purchase_order_items where purchase_order_id = p_po_id;
  update public.pos_purchase_orders set status = v_status where id = p_po_id;

  return jsonb_build_object('supplier_id', v_po.supplier_id, 'status', v_status, 'stock_changes', v_changes);
end $$;

-- ── direct (cash and carry) purchases ───────────────────────────────────────
-- p_items: [{ product_id, quantity, cost_price, update_product }]
-- Stock-in is immediate. cost_price always follows; the till price (pos_price) only
-- follows (cost × 1.2) when update_product is set — online `price` is never touched.
create or replace function public.pos_direct_purchase_create(
  p_store_id uuid, p_vendor text, p_notes text, p_items jsonb, p_staff_id uuid, p_actor uuid
) returns uuid language plpgsql security invoker set search_path = public as $$
declare
  v_dp uuid;
  v_it jsonb;
  v_prod public.store_products;
  v_qty numeric(12,3);
  v_cost numeric(12,2);
  v_item uuid;
  v_total numeric(12,2) := 0;
begin
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'code:empty_order';
  end if;
  insert into public.pos_direct_purchases (store_id, vendor_name, notes, total_cost, staff_id, actor_user_id)
  values (p_store_id, nullif(btrim(coalesce(p_vendor, '')), ''), nullif(p_notes, ''), 0, p_staff_id, p_actor)
  returning id into v_dp;

  for v_it in select * from jsonb_array_elements(p_items) order by (value->>'product_id') loop
    v_qty := round((v_it->>'quantity')::numeric, 3);
    v_cost := round(coalesce((v_it->>'cost_price')::numeric, 0), 2);
    if v_qty is null or v_qty <= 0 or v_cost < 0 then raise exception 'code:invalid_item'; end if;
    select * into v_prod from public.store_products
      where id = (v_it->>'product_id')::uuid and store_id = p_store_id for update;
    if not found then raise exception 'code:product_not_found'; end if;

    insert into public.pos_direct_purchase_items (store_id, direct_purchase_id, product_id, product_title, quantity, cost_price)
    values (p_store_id, v_dp, v_prod.id, v_prod.title, v_qty, v_cost)
    returning id into v_item;
    insert into public.pos_purchase_price_history (store_id, product_id, product_title, price, direct_purchase_item_id)
    values (p_store_id, v_prod.id, v_prod.title, v_cost, v_item);

    update public.store_products
      set stock = stock + v_qty,
          cost_price = v_cost,
          pos_price = case when coalesce((v_it->>'update_product')::boolean, false) then round(v_cost * 1.2, 2) else pos_price end
      where id = v_prod.id;
    v_total := v_total + round(v_cost * v_qty, 2);
  end loop;

  update public.pos_direct_purchases set total_cost = v_total where id = v_dp;
  return v_dp;
end $$;

-- Reverses the stock a direct purchase added — refused when a line was sold down since
-- (otherwise receive 10, sell 8, delete would leave -8). Returns [{ product_id, before }].
create or replace function public.pos_direct_purchase_delete(p_store_id uuid, p_id uuid)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  v_dp public.pos_direct_purchases;
  v_rev record;
  v_changes jsonb := '[]'::jsonb;
  v_stock numeric(12,3);
begin
  select * into v_dp from public.pos_direct_purchases where id = p_id and store_id = p_store_id for update;
  if not found then raise exception 'code:purchase_not_found'; end if;

  for v_rev in
    select i.product_id, sum(i.quantity) as qty, p.title
    from public.pos_direct_purchase_items i
    join public.store_products p on p.id = i.product_id and p.store_id = p_store_id
    where i.direct_purchase_id = p_id and i.product_id is not null
    group by i.product_id, p.title
    order by i.product_id
  loop
    select stock into v_stock from public.store_products where id = v_rev.product_id for update;
    if v_stock < v_rev.qty then
      raise exception 'code:stock_too_low:%:%:%', v_rev.title, v_stock, v_rev.qty;
    end if;
    update public.store_products set stock = stock - v_rev.qty where id = v_rev.product_id;
    v_changes := v_changes || jsonb_build_object('product_id', v_rev.product_id, 'before', v_stock);
  end loop;

  delete from public.pos_purchase_price_history
    where direct_purchase_item_id in (select id from public.pos_direct_purchase_items where direct_purchase_id = p_id);
  delete from public.pos_direct_purchases where id = p_id;
  return v_changes;
end $$;

-- ── grants: service role only ───────────────────────────────────────────────
do $$
declare f text;
begin
  foreach f in array array[
    'pos_supplier_payment_save(uuid,uuid,uuid,numeric,text,uuid,uuid)',
    'pos_supplier_payment_delete(uuid,uuid)',
    'pos_supplier_credit_save(uuid,uuid,uuid,numeric,text,uuid,uuid)',
    'pos_supplier_credit_delete(uuid,uuid)',
    'pos_purchase_order_create(uuid,uuid,timestamptz,text,jsonb,uuid,uuid)',
    'pos_purchase_order_update(uuid,uuid,timestamptz,text,jsonb)',
    'pos_purchase_order_delete(uuid,uuid)',
    'pos_purchase_order_receive(uuid,uuid,jsonb)',
    'pos_direct_purchase_create(uuid,text,text,jsonb,uuid,uuid)',
    'pos_direct_purchase_delete(uuid,uuid)'
  ] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
