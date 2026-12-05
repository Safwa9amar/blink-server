-- Blink POS — new purchase order screen: create + receive + pay in ONE transaction.
-- pos_purchase_order_create_received() wraps the existing functions (create, receive every line in
-- full, then supplier payment), so stock / cost price / price history / supplier balance rules are
-- identical to the two-step flow. Function-only: no table changes.
--   p_payment: { "mode": "full" | "partial" | "credit", "amount": n }  (amount only for partial;
--   null = credit). full pays the order total, partial needs 0 < amount <= total.
-- Errors are `raise exception 'code:<code>[:<arg>]'` (the ones of the wrapped functions, plus
-- code:invalid_amount for a bad payment); any error rolls the whole thing back.
-- Service role only.

create or replace function public.pos_purchase_order_create_received(
  p_store_id uuid, p_supplier_id uuid, p_expected timestamptz, p_notes text,
  p_items jsonb, p_payment jsonb, p_staff_id uuid, p_actor uuid
) returns uuid language plpgsql security invoker set search_path = public as $$
declare
  v_po uuid;
  v_lines jsonb;
  v_total numeric(12,2);
  v_mode text := coalesce(nullif(p_payment->>'mode', ''), 'credit');
  v_amount numeric(12,2) := 0;
begin
  if v_mode not in ('full', 'partial', 'credit') then raise exception 'code:invalid_amount'; end if;

  v_po := public.pos_purchase_order_create(p_store_id, p_supplier_id, p_expected, p_notes, p_items, p_staff_id, p_actor);

  select jsonb_agg(jsonb_build_object('item_id', id, 'received_now', quantity))
    into v_lines from public.pos_purchase_order_items where purchase_order_id = v_po;
  perform public.pos_purchase_order_receive(p_store_id, v_po, v_lines);

  select total_cost into v_total from public.pos_purchase_orders where id = v_po;
  if v_mode = 'full' then
    v_amount := v_total;
  elsif v_mode = 'partial' then
    v_amount := round(coalesce((p_payment->>'amount')::numeric, 0), 2);
    if v_amount <= 0 or v_amount > v_total then raise exception 'code:invalid_amount'; end if;
  end if;
  if v_amount > 0 then
    perform public.pos_supplier_payment_save(p_store_id, p_supplier_id, null, v_amount, 'Order received', p_staff_id, p_actor);
  end if;
  return v_po;
end $$;

revoke execute on function public.pos_purchase_order_create_received(uuid,uuid,timestamptz,text,jsonb,jsonb,uuid,uuid) from public, anon, authenticated;
grant execute on function public.pos_purchase_order_create_received(uuid,uuid,timestamptz,text,jsonb,jsonb,uuid,uuid) to service_role;
