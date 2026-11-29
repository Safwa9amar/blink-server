-- Blink POS — repairs domain SQL functions (agent D4). Applies after 20261129120000_blink_pos.sql.
-- Stored balances change ONLY here: pos_repair_jobs.paid_amount, pos_customers.balance (repair credit),
-- pos_suppliers.balance (unpaid part purchases) and store_products.stock (parts taken from inventory).
-- Called by blink-server with the service role (supabaseAdmin.rpc); security invoker, revoked from everyone else.
-- Business errors are `raise exception 'repair:<code>:<message>'`; the route maps <code> to a 4xx
-- (notfound -> 404, anything else -> 400 with code) and shows <message>.
-- Rules mirror src/lib/pos-repairs.ts (REPAIR_STATUSES, totals = labour + parts - discount, never negative).

-- Next per-shop ticket number. The advisory lock serialises two intakes racing for the same number
-- (the unique (store_id, ticket_number) index is the backstop); released at commit.
create or replace function public.pos_repair_next_ticket(p_store uuid)
returns integer language plpgsql security invoker set search_path = public as $$
declare n integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('pos_repair_ticket:' || p_store::text, 0));
  select coalesce(max(ticket_number), 0) + 1 into n from pos_repair_jobs where store_id = p_store;
  return n;
end $$;

-- Intake. p: customer_id | customer_name + customer_phone, device_model, imei, reported_problem,
-- device_condition, accessories, passcode, notes, estimated_cost, labor_cost, box_number,
-- warranty_days, deposit, deposit_method ('cash'|'card'). A typed phone that matches an existing
-- customer (last 9 digits) reuses that record so one person is not split across two accounts.
create or replace function public.pos_repair_create(p_store uuid, p_staff uuid, p_actor uuid, p jsonb)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  cid uuid; cname text; cphone text; digits text; job_id uuid; deposit numeric(12,2) := round(coalesce((p->>'deposit')::numeric, 0), 2);
  method pos_payment_type := coalesce(nullif(p->>'deposit_method', ''), 'cash')::pos_payment_type;
begin
  if nullif(p->>'customer_id', '') is not null then
    select id, name, phone into cid, cname, cphone from pos_customers where id = (p->>'customer_id')::uuid and store_id = p_store;
    if not found then raise exception 'repair:notfound:Customer not found.'; end if;
  else
    digits := regexp_replace(coalesce(p->>'customer_phone', ''), '\D', '', 'g');
    if length(digits) >= 6 then
      select id, name, phone into cid, cname, cphone from pos_customers
       where store_id = p_store and phone is not null
         and length(regexp_replace(phone, '\D', '', 'g')) >= 6
         and right(regexp_replace(phone, '\D', '', 'g'), 9) = right(digits, 9)
       order by created_at limit 1;
    end if;
    if cid is null then
      insert into pos_customers (store_id, name, phone, phone_key)
      values (p_store, p->>'customer_name', p->>'customer_phone', nullif(right(digits, 9), ''))
      returning id, name, phone into cid, cname, cphone;
    end if;
  end if;

  insert into pos_repair_jobs (
    store_id, ticket_number, customer_name, customer_phone, customer_id, device_model, imei, reported_problem,
    notes, status, estimated_cost, box_number, device_condition, accessories, passcode, labor_cost,
    warranty_days, staff_id, actor_user_id
  ) values (
    p_store, pos_repair_next_ticket(p_store), cname, coalesce(cphone, p->>'customer_phone', ''), cid,
    p->>'device_model', p->>'imei', p->>'reported_problem', p->>'notes', 'RECEIVED',
    round((p->>'estimated_cost')::numeric, 2), (p->>'box_number')::integer, p->>'device_condition',
    p->>'accessories', p->>'passcode', round(coalesce((p->>'labor_cost')::numeric, 0), 2),
    coalesce((p->>'warranty_days')::integer, 0), p_staff, p_actor
  ) returning id into job_id;

  insert into pos_repair_status_events (store_id, job_id, status, by_staff_id, actor_user_id)
  values (p_store, job_id, 'RECEIVED', p_staff, p_actor);

  if deposit > 0 then
    insert into pos_repair_payments (store_id, job_id, kind, amount, method, staff_id, actor_user_id)
    values (p_store, job_id, 'deposit', deposit, method, p_staff, p_actor);
    update pos_repair_jobs set paid_amount = deposit where id = job_id;
  end if;
  return jsonb_build_object('job_id', job_id, 'customer_id', cid);
end $$;

-- A device back under warranty: a new job linked to the original, labour zero.
create or replace function public.pos_repair_open_warranty(p_store uuid, p_staff uuid, p_actor uuid, p_original uuid, p_problem text)
returns uuid language plpgsql security invoker set search_path = public as $$
declare o pos_repair_jobs; job_id uuid;
begin
  select * into o from pos_repair_jobs where id = p_original and store_id = p_store;
  if not found then raise exception 'repair:notfound:Repair job not found or access denied.'; end if;
  if o.status <> 'COLLECTED' then raise exception 'repair:invalid:Only a collected repair can come back under warranty.'; end if;
  if o.warranty_days <= 0 or o.collected_at is null or now() > o.collected_at + make_interval(days => o.warranty_days) then
    raise exception 'repair:warranty_expired:The warranty on this repair has expired.';
  end if;
  insert into pos_repair_jobs (store_id, ticket_number, status, customer_id, customer_name, customer_phone,
                               device_model, imei, reported_problem, warranty_of_id, staff_id, actor_user_id)
  values (p_store, pos_repair_next_ticket(p_store), 'RECEIVED', o.customer_id, o.customer_name, o.customer_phone,
          o.device_model, o.imei, p_problem, o.id, p_staff, p_actor)
  returning id into job_id;
  insert into pos_repair_status_events (store_id, job_id, status, note, by_staff_id, actor_user_id)
  values (p_store, job_id, 'RECEIVED', 'Warranty return', p_staff, p_actor);
  return job_id;
end $$;

-- Status change (staff-settable statuses; the route enforces SETTABLE_STATUSES).
create or replace function public.pos_repair_set_status(p_store uuid, p_staff uuid, p_actor uuid, p_job uuid, p_status text, p_note text)
returns void language plpgsql security invoker set search_path = public as $$
declare j pos_repair_jobs;
begin
  select * into j from pos_repair_jobs where id = p_job and store_id = p_store for update;
  if not found then raise exception 'repair:notfound:Repair job not found or access denied.'; end if;
  if j.status = 'COLLECTED' then raise exception 'repair:closed:This device has already been collected.'; end if;
  if j.status = p_status then return; end if;
  update pos_repair_jobs set status = p_status, ready_at = case when p_status = 'READY' then now() else ready_at end where id = j.id;
  insert into pos_repair_status_events (store_id, job_id, status, note, by_staff_id, actor_user_id)
  values (p_store, j.id, p_status, nullif(left(btrim(coalesce(p_note, '')), 190), ''), p_staff, p_actor);
end $$;

-- A timeline note (any job state), or "customer notified" (stamps notified_at too).
create or replace function public.pos_repair_add_event(p_store uuid, p_staff uuid, p_actor uuid, p_job uuid, p_note text, p_notified boolean)
returns void language plpgsql security invoker set search_path = public as $$
declare j pos_repair_jobs;
begin
  select * into j from pos_repair_jobs where id = p_job and store_id = p_store for update;
  if not found then raise exception 'repair:notfound:Repair job not found or access denied.'; end if;
  if p_notified then update pos_repair_jobs set notified_at = now() where id = j.id; end if;
  insert into pos_repair_status_events (store_id, job_id, status, note, by_staff_id, actor_user_id)
  values (p_store, j.id, j.status, left(p_note, 190), p_staff, p_actor);
end $$;

-- A part on a job. source 'manual': description/unit_cost/unit_price. source 'inventory': product_id
-- (a store_products row), quantity, optional unit_price (till price by default); stock is decremented
-- atomically and the pre-decrement stock returned so the route can raise the low-stock alert.
create or replace function public.pos_repair_add_part(
  p_store uuid, p_job uuid, p_source text, p_product uuid, p_description text,
  p_quantity numeric, p_unit_cost numeric, p_unit_price numeric
) returns jsonb language plpgsql security invoker set search_path = public as $$
declare j pos_repair_jobs; prod record; cost numeric(12,2); part_id uuid; before numeric;
begin
  select * into j from pos_repair_jobs where id = p_job and store_id = p_store for update;
  if not found then raise exception 'repair:notfound:Repair job not found or access denied.'; end if;
  if j.status in ('COLLECTED', 'CANCELLED') then
    raise exception 'repair:closed:This job is closed. Reopen it as a warranty job to change it.';
  end if;

  if p_source = 'manual' then
    insert into pos_repair_parts (store_id, job_id, description, quantity, unit_cost, unit_price)
    values (p_store, j.id, p_description, p_quantity, round(p_unit_cost, 2), round(p_unit_price, 2))
    returning id into part_id;
    return jsonb_build_object('part_id', part_id, 'product_id', null, 'stock_before', null);
  end if;

  select id, title, price, pos_price, cost_price, stock into prod
    from store_products where id = p_product and store_id = p_store for update;
  if not found then raise exception 'repair:notfound:Product not found.'; end if;
  if prod.stock < p_quantity then
    raise exception 'repair:no_stock:Not enough % in stock (% left).', prod.title, trim(trailing '.' from trim(trailing '0' from prod.stock::text));
  end if;
  before := prod.stock;
  update store_products set stock = stock - p_quantity where id = prod.id;
  -- Cost: the latest purchase price, else the product's cost price.
  select price into cost from pos_purchase_price_history
   where store_id = p_store and product_id = prod.id order by purchase_date desc limit 1;
  insert into pos_repair_parts (store_id, job_id, description, quantity, unit_cost, unit_price, product_id)
  values (p_store, j.id, prod.title, p_quantity, round(coalesce(cost, prod.cost_price, 0), 2),
          round(coalesce(p_unit_price, prod.pos_price, prod.price), 2), prod.id)
  returning id into part_id;
  return jsonb_build_object('part_id', part_id, 'product_id', prod.id, 'stock_before', before);
end $$;

-- Takes a part off a job. Stock it came from goes back on the shelf; a part bought on a receipt
-- stays on that receipt, free to assign to another job. Returns the job id.
create or replace function public.pos_repair_remove_part(p_store uuid, p_part uuid)
returns uuid language plpgsql security invoker set search_path = public as $$
declare part pos_repair_parts; j pos_repair_jobs;
begin
  select * into part from pos_repair_parts where id = p_part and store_id = p_store;
  if not found then raise exception 'repair:notfound:Part not found.'; end if;
  select * into j from pos_repair_jobs where id = part.job_id and store_id = p_store for update;
  if j.status in ('COLLECTED', 'CANCELLED') then
    raise exception 'repair:closed:This job is closed. Reopen it as a warranty job to change it.';
  end if;
  if part.product_id is not null then
    update store_products set stock = stock + part.quantity where id = part.product_id and store_id = p_store;
  end if;
  delete from pos_repair_parts where id = part.id;
  return j.id;
end $$;

-- Counter money on an open job. paid_amount = deposits + payments - refunds, kept here only.
create or replace function public.pos_repair_add_payment(p_store uuid, p_staff uuid, p_actor uuid, p_job uuid, p_kind text, p_amount numeric, p_method text)
returns uuid language plpgsql security invoker set search_path = public as $$
declare j pos_repair_jobs; amt numeric(12,2) := round(p_amount, 2); pid uuid;
begin
  if amt <= 0 then raise exception 'repair:invalid:Enter an amount'; end if;
  select * into j from pos_repair_jobs where id = p_job and store_id = p_store for update;
  if not found then raise exception 'repair:notfound:Repair job not found or access denied.'; end if;
  if j.status in ('COLLECTED', 'CANCELLED') then
    raise exception 'repair:closed:This job is closed. Reopen it as a warranty job to change it.';
  end if;
  insert into pos_repair_payments (store_id, job_id, kind, amount, method, staff_id, actor_user_id)
  values (p_store, j.id, p_kind::pos_repair_payment_kind, amt, p_method::pos_payment_type, p_staff, p_actor)
  returning id into pid;
  update pos_repair_jobs set paid_amount = paid_amount + case when p_kind = 'refund' then -amt else amt end where id = j.id;
  return pid;
end $$;

-- Hands the device back and settles the bill. Whatever is not paid now goes on the customer's account
-- (due date given, else +30 days) subject to their credit limit; a deposit larger than the bill is
-- refunded; the unlock code is wiped. Returns {credit, refund, customer_id}.
create or replace function public.pos_repair_collect(p_store uuid, p_staff uuid, p_actor uuid, p_job uuid, p_amount_now numeric, p_method text, p_due_date timestamptz)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  j pos_repair_jobs; c record; parts_price numeric(12,2); total numeric(12,2); owing numeric(12,2);
  amount_now numeric(12,2) := round(coalesce(p_amount_now, 0), 2); refund numeric(12,2) := 0; credit numeric(12,2) := 0;
  new_balance numeric(12,2); pm pos_payment_type := p_method::pos_payment_type; at timestamptz := now();
begin
  select * into j from pos_repair_jobs where id = p_job and store_id = p_store for update;
  if not found then raise exception 'repair:notfound:Repair job not found or access denied.'; end if;
  if j.status in ('COLLECTED', 'CANCELLED') then
    raise exception 'repair:closed:This job is closed. Reopen it as a warranty job to change it.';
  end if;

  select round(coalesce(sum(quantity * unit_price), 0), 2) into parts_price from pos_repair_parts where job_id = j.id;
  total := greatest(0, round(j.labor_cost + parts_price - j.discount, 2));
  owing := round(total - j.paid_amount - j.credit_amount, 2);

  if owing < 0 then
    refund := -owing;
    if amount_now > 0 then raise exception 'repair:invalid:Nothing is owed: the deposit covers the bill.'; end if;
  else
    if amount_now > owing then
      raise exception 'repair:invalid:Only % is owed.', to_char(owing, 'FM9999999990.00');
    end if;
    credit := round(owing - amount_now, 2);
  end if;

  if credit > 0 then
    if j.customer_id is null then
      raise exception 'repair:no_customer:Link this job to a customer to leave part of the bill on credit.';
    end if;
    select balance, credit_limit into c from pos_customers where id = j.customer_id and store_id = p_store for update;
    if not found then raise exception 'repair:notfound:Customer not found.'; end if;
    if c.credit_limit is not null then
      new_balance := round(round(c.balance, 2) + credit, 2);
      if new_balance > round(c.credit_limit, 2) then
        raise exception 'repair:credit_limit:This would take the customer''s balance to %, over their credit limit of %.',
          to_char(new_balance, 'FM9999999990.00'), to_char(round(c.credit_limit, 2), 'FM9999999990.00');
      end if;
    end if;
    update pos_customers set balance = balance + credit where id = j.customer_id;
  end if;

  if amount_now > 0 or refund > 0 then
    insert into pos_repair_payments (store_id, job_id, kind, amount, method, staff_id, actor_user_id)
    values (p_store, j.id, case when refund > 0 then 'refund' else 'payment' end::pos_repair_payment_kind,
            case when refund > 0 then refund else amount_now end, pm, p_staff, p_actor);
  end if;

  update pos_repair_jobs set
    status = 'COLLECTED', collected_at = at, final_cost = total, credit_amount = credit,
    due_date = case when credit > 0 then coalesce(p_due_date, at + interval '30 days') else null end,
    passcode = null,
    paid_amount = paid_amount + amount_now - refund
   where id = j.id;
  insert into pos_repair_status_events (store_id, job_id, status, note, by_staff_id, actor_user_id)
  values (p_store, j.id, 'COLLECTED', case when credit > 0 then to_char(credit, 'FM9999999990.00') || ' left on account' end, p_staff, p_actor);
  return jsonb_build_object('credit', credit, 'refund', refund, 'customer_id', j.customer_id);
end $$;

-- Deletes a job entered by mistake. Refused once money has changed hands or the device was collected
-- (cancel it instead so the record stays). Parts taken from stock go back on the shelf.
create or replace function public.pos_repair_delete(p_store uuid, p_job uuid)
returns void language plpgsql security invoker set search_path = public as $$
declare j pos_repair_jobs;
begin
  select * into j from pos_repair_jobs where id = p_job and store_id = p_store for update;
  if not found then raise exception 'repair:notfound:Repair job not found or access denied.'; end if;
  if j.status = 'COLLECTED' or exists (select 1 from pos_repair_payments where job_id = j.id) then
    raise exception 'repair:invalid:This job has payments or was collected. Cancel it instead.';
  end if;
  update store_products sp set stock = sp.stock + x.q
    from (select product_id, sum(quantity) q from pos_repair_parts where job_id = j.id and product_id is not null group by product_id) x
   where sp.id = x.product_id and sp.store_id = p_store;
  delete from pos_repair_jobs where id = j.id;
end $$;

-- Parts bought from another shop on a receipt. p: supplier_id | new_store_name (+ new_store_phone),
-- receipt_number, purchase_date, amount_paid, notes, scan_data, image_mime + image_base64,
-- items [{description, quantity, unit_cost, repair_job_id?, unit_price?}]. The unpaid part is added
-- to the supplier's balance. Returns {purchase_id, supplier_id, job_ids}.
create or replace function public.pos_part_purchase_create(p_store uuid, p_staff uuid, p_actor uuid, p jsonb)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  sup uuid := nullif(p->>'supplier_id', '')::uuid; item jsonb; total numeric(12,2) := 0; paid numeric(12,2);
  pid uuid; item_id uuid; job_ids uuid[]; open_ct integer; found_ct integer;
begin
  select coalesce(sum(round((i->>'quantity')::numeric * round((i->>'unit_cost')::numeric, 2), 2)), 0)
    into total from jsonb_array_elements(p->'items') i;
  total := round(total, 2);
  paid := round((p->>'amount_paid')::numeric, 2);
  if paid > total then
    raise exception 'repair:invalid:The amount paid is more than the receipt total (%).', to_char(total, 'FM9999999990.00');
  end if;

  if sup is not null then
    perform 1 from pos_suppliers where id = sup and store_id = p_store for update;
    if not found then raise exception 'repair:notfound:Store not found.'; end if;
  else
    insert into pos_suppliers (store_id, name, phone, category)
    values (p_store, p->>'new_store_name', coalesce(p->>'new_store_phone', ''), 'Repair parts')
    returning id into sup;
  end if;

  select array_agg(distinct (i->>'repair_job_id')::uuid) into job_ids
    from jsonb_array_elements(p->'items') i where nullif(i->>'repair_job_id', '') is not null;
  if job_ids is not null then
    select count(*), count(*) filter (where status not in ('COLLECTED', 'CANCELLED')) into found_ct, open_ct
      from pos_repair_jobs where id = any(job_ids) and store_id = p_store;
    if found_ct <> cardinality(job_ids) then raise exception 'repair:notfound:Repair job not found.'; end if;
    if open_ct <> found_ct then raise exception 'repair:closed:Parts can only be added to jobs that are still open.'; end if;
  end if;

  insert into pos_part_purchases (store_id, supplier_id, receipt_number, purchase_date, total_amount, amount_paid, notes, scan_data, staff_id, actor_user_id)
  values (p_store, sup, nullif(p->>'receipt_number', ''), coalesce(nullif(p->>'purchase_date', '')::timestamptz, now()),
          total, paid, nullif(p->>'notes', ''), p->'scan_data', p_staff, p_actor)
  returning id into pid;
  if nullif(p->>'image_base64', '') is not null then
    insert into pos_receipt_images (store_id, purchase_id, mime_type, data) values (p_store, pid, p->>'image_mime', p->>'image_base64');
  end if;

  for item in select * from jsonb_array_elements(p->'items') loop
    insert into pos_part_purchase_items (store_id, purchase_id, description, quantity, unit_cost)
    values (p_store, pid, item->>'description', (item->>'quantity')::numeric, round((item->>'unit_cost')::numeric, 2))
    returning id into item_id;
    if nullif(item->>'repair_job_id', '') is not null then
      insert into pos_repair_parts (store_id, job_id, description, quantity, unit_cost, unit_price, purchase_item_id)
      values (p_store, (item->>'repair_job_id')::uuid, item->>'description', (item->>'quantity')::numeric,
              round((item->>'unit_cost')::numeric, 2),
              round(coalesce((item->>'unit_price')::numeric, (item->>'unit_cost')::numeric), 2), item_id);
    end if;
  end loop;

  if total - paid > 0 then update pos_suppliers set balance = balance + (total - paid) where id = sup; end if;
  return jsonb_build_object('purchase_id', pid, 'supplier_id', sup, 'job_ids', coalesce(to_jsonb(job_ids), '[]'::jsonb));
end $$;

-- Fits a receipt item that was bought without a job to an open job.
create or replace function public.pos_part_purchase_assign_item(p_store uuid, p_item uuid, p_job uuid, p_unit_price numeric)
returns void language plpgsql security invoker set search_path = public as $$
declare it pos_part_purchase_items; j pos_repair_jobs;
begin
  select * into it from pos_part_purchase_items where id = p_item and store_id = p_store for update;
  if not found then raise exception 'repair:notfound:Item not found.'; end if;
  if exists (select 1 from pos_repair_parts where purchase_item_id = it.id) then
    raise exception 'repair:invalid:This item is already fitted to a job.';
  end if;
  select * into j from pos_repair_jobs where id = p_job and store_id = p_store for update;
  if not found then raise exception 'repair:notfound:Repair job not found.'; end if;
  if j.status in ('COLLECTED', 'CANCELLED') then raise exception 'repair:closed:That job is closed.'; end if;
  insert into pos_repair_parts (store_id, job_id, description, quantity, unit_cost, unit_price, purchase_item_id)
  values (p_store, j.id, it.description, it.quantity, it.unit_cost, round(p_unit_price, 2), it.id);
end $$;

-- Removes a purchase entered by mistake: its unpaid amount comes off the store's balance and its parts
-- come off open jobs. Refused once a part from it was charged on a collected job (that bill is final).
-- Returns the affected job ids.
create or replace function public.pos_part_purchase_delete(p_store uuid, p_purchase uuid)
returns jsonb language plpgsql security invoker set search_path = public as $$
declare pu pos_part_purchases; job_ids uuid[]; unpaid numeric(12,2);
begin
  select * into pu from pos_part_purchases where id = p_purchase and store_id = p_store for update;
  if not found then raise exception 'repair:notfound:Purchase not found.'; end if;
  select array_agg(distinct rp.job_id) into job_ids
    from pos_repair_parts rp join pos_part_purchase_items i on i.id = rp.purchase_item_id where i.purchase_id = pu.id;
  if exists (select 1 from pos_repair_jobs where id = any(coalesce(job_ids, '{}')) and status in ('COLLECTED', 'CANCELLED')) then
    raise exception 'repair:closed:A part from this receipt was charged on a collected job, so it cannot be deleted.';
  end if;
  delete from pos_repair_parts where purchase_item_id in (select id from pos_part_purchase_items where purchase_id = pu.id);
  unpaid := round(pu.total_amount - pu.amount_paid, 2);
  if unpaid > 0 then update pos_suppliers set balance = balance - unpaid where id = pu.supplier_id and store_id = p_store; end if;
  delete from pos_part_purchases where id = pu.id;
  return coalesce(to_jsonb(job_ids), '[]'::jsonb);
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'pos_repair_next_ticket(uuid)',
    'pos_repair_create(uuid,uuid,uuid,jsonb)',
    'pos_repair_open_warranty(uuid,uuid,uuid,uuid,text)',
    'pos_repair_set_status(uuid,uuid,uuid,uuid,text,text)',
    'pos_repair_add_event(uuid,uuid,uuid,uuid,text,boolean)',
    'pos_repair_add_part(uuid,uuid,text,uuid,text,numeric,numeric,numeric)',
    'pos_repair_remove_part(uuid,uuid)',
    'pos_repair_add_payment(uuid,uuid,uuid,uuid,text,numeric,text)',
    'pos_repair_collect(uuid,uuid,uuid,uuid,numeric,text,timestamptz)',
    'pos_repair_delete(uuid,uuid)',
    'pos_part_purchase_create(uuid,uuid,uuid,jsonb)',
    'pos_part_purchase_assign_item(uuid,uuid,uuid,numeric)',
    'pos_part_purchase_delete(uuid,uuid)'
  ] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
