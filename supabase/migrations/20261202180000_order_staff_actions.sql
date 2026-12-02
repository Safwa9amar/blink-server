-- Console "Orders": what staff did to an order, the orders search + counters,
-- and the compensation coupon (issued under a row lock). Additive, idempotent.
--
-- order_staff_actions: RLS on with no client policies (service role only).
-- admin_search_orders / admin_order_counts: the console orders list. "Needs
--   attention" mirrors the Live ops rules (blink-dashboard
--   src/features/live-ops/aggregate.ts, THRESHOLDS + buildAttention):
--   its minutesSince() floors whole minutes and tests `> N`, so an order is
--   flagged from N+1 minutes on.
-- admin_compensate_order: the ONLY way a compensation coupon is issued. It
--   locks the order row, so two concurrent compensations (different keys) are
--   checked one after the other against the cap over ALL earlier ones, and a
--   repeated idempotency key returns the first coupon instead of a second.
-- admin_rider_ratings: average customer rating per rider (for the offer list).
-- Run on a scratch database (no remote apply from this file).

create table if not exists public.order_staff_actions (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  actor_id uuid references public.users(id) on delete set null,
  action text not null,
  reason text,
  amount numeric(10, 2),
  coupon_id uuid references public.customer_coupons(id) on delete set null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'order_staff_actions_action_check') then
    alter table public.order_staff_actions
      add constraint order_staff_actions_action_check
      check (action in ('offer', 'offer_withdraw', 'status', 'cancel', 'compensate', 'note'));
  end if;
end $$;

create index if not exists idx_order_staff_actions_order
  on public.order_staff_actions (order_id, created_at desc);

-- One compensation per idempotency key (a double submit can't issue two coupons).
create unique index if not exists uq_order_staff_actions_compensate_key
  on public.order_staff_actions ((details ->> 'idempotency_key'))
  where action = 'compensate';

alter table public.order_staff_actions enable row level security;

-- ─── Needs attention ─────────────────────────────────────────────────
-- Since when this order has needed attention (the earliest matching Live ops
-- rule), or null. Active statuses only.
create or replace function public._order_attention_since(o public.orders)
returns timestamptz
language sql
stable
set search_path = public
as $$
  select case
    when o.status::text not in ('processing', 'searching', 'heading_to_store', 'preparation', 'pickup', 'on_the_way')
      then null
    else (
      select min(s) from unnest(array[
        -- searching: more than 5 whole minutes
        case when o.status::text = 'searching' and now() - o.created_at >= interval '6 minutes'
             then o.created_at end,
        -- store hasn't answered: more than 10 whole minutes
        case when o.type::text = 'merchant'
              and (o.status::text = 'processing' or o.merchant_status = 'pending')
              and now() - o.created_at >= interval '11 minutes'
             then o.created_at end,
        -- rider assigned but not at pickup: more than 30 whole minutes
        case when o.rider_assigned_at is not null and o.picked_up_at is null
              and o.status::text <> 'on_the_way'
              and now() - o.rider_assigned_at >= interval '31 minutes'
             then o.rider_assigned_at end,
        -- on the way: more than 60 whole minutes
        case when o.status::text = 'on_the_way'
              and now() - coalesce(o.picked_up_at, o.created_at) >= interval '61 minutes'
             then coalesce(o.picked_up_at, o.created_at) end,
        -- scheduled and nobody on it: due within 15 minutes (or late)
        case when o.scheduled_at is not null and o.rider_id is null
              and o.scheduled_at - now() <= interval '15 minutes'
             then o.scheduled_at end
      ]) as s
    )
  end;
$$;

-- ─── Orders list ─────────────────────────────────────────────────────
create or replace function public.admin_search_orders(
  p_q text default null,
  p_statuses text[] default null,
  p_type text default null,
  p_wilaya text default null,
  p_from timestamptz default null,
  p_to timestamptz default null,
  p_attention boolean default false,
  p_limit int default 30,
  p_offset int default 0
)
returns table (
  id uuid,
  short_ref text,
  type text,
  status text,
  store_name text,
  customer_id uuid,
  customer_name text,
  customer_phone text,
  rider_id uuid,
  rider_name text,
  total numeric,
  created_at timestamptz,
  wait_from timestamptz,
  attention boolean,
  wilaya text,
  total_count bigint
)
language sql
stable
security definer
set search_path = public
as $$
  with q as (
    select
      nullif(btrim(coalesce(p_q, '')), '') as raw,
      -- "#A1B2C3" / "a1b2c3": a prefix of the id without dashes
      upper(replace(regexp_replace(btrim(coalesce(p_q, '')), '^#', ''), '-', '')) as ref,
      '%' || replace(replace(replace(btrim(coalesce(p_q, '')), '\', '\\'), '%', '\%'), '_', '\_') || '%' as pat
  ),
  base as (
    select
      o.id,
      '#' || upper(left(o.id::text, 8)) as short_ref,
      o.type::text as type,
      o.status::text as status,
      o.store_name,
      o.customer_id,
      nullif(btrim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), '') as customer_name,
      c.phone_number as customer_phone,
      o.rider_id,
      nullif(btrim(coalesce(r.first_name, '') || ' ' || coalesce(r.last_name, '')), '') as rider_name,
      o.total,
      o.created_at,
      public._order_attention_since(o) as att_since,
      case
        when o.status::text in ('delivered') then coalesce(o.delivered_at, o.created_at)
        when o.status::text in ('canceled', 'merchant_rejected') then coalesce(o.canceled_at, o.created_at)
        when o.status::text in ('processing', 'searching') then o.created_at
        when o.status::text = 'on_the_way' then coalesce(o.picked_up_at, o.created_at)
        else coalesce(o.rider_assigned_at, o.created_at)
      end as natural_wait,
      c.wilaya
    from orders o
    left join users c on c.id = o.customer_id
    left join users r on r.id = o.rider_id
    cross join q
    where (p_statuses is null or cardinality(p_statuses) = 0 or o.status::text = any (p_statuses))
      and (p_type is null or p_type = '' or o.type::text = p_type)
      and (p_wilaya is null or p_wilaya = '' or c.wilaya_code = p_wilaya or public.fold_search(c.wilaya) = public.fold_search(p_wilaya))
      and (p_from is null or o.created_at >= p_from)
      and (p_to is null or o.created_at < p_to)
      and (
        q.raw is null
        or (q.ref <> '' and upper(replace(o.id::text, '-', '')) like q.ref || '%')
        or c.phone_number ilike q.pat
        or coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '') ilike q.pat
        or o.store_name ilike q.pat
      )
  ),
  page as (
    select b.*, (b.att_since is not null) as attention_flag, count(*) over () as total_count
    from base b
    where not coalesce(p_attention, false) or b.att_since is not null
  )
  select
    id, short_ref, type, status, store_name, customer_id, customer_name, customer_phone,
    rider_id, rider_name, total, created_at,
    coalesce(att_since, natural_wait) as wait_from,
    attention_flag as attention,
    wilaya, total_count
  from page
  order by
    case when coalesce(p_attention, false) then coalesce(att_since, natural_wait) end asc nulls last,
    created_at desc,
    id
  limit greatest(1, least(coalesce(p_limit, 30), 200))
  offset greatest(0, coalesce(p_offset, 0));
$$;

-- ─── Counters ────────────────────────────────────────────────────────
-- canceled_today counts canceled AND merchant_rejected orders canceled since
-- Algiers midnight; the medians are minutes from created_at to the rider's
-- accept (rider_assigned_at) over orders created today / yesterday (Algiers).
create or replace function public.admin_order_counts()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with bounds as (
    select
      (date_trunc('day', now() at time zone 'Africa/Algiers') at time zone 'Africa/Algiers') as today,
      (date_trunc('day', now() at time zone 'Africa/Algiers') - interval '1 day') at time zone 'Africa/Algiers' as yesterday
  ),
  active as (
    select o.*, public._order_attention_since(o) as att
    from orders o
    where o.status::text in ('processing', 'searching', 'heading_to_store', 'preparation', 'pickup', 'on_the_way')
  )
  select jsonb_build_object(
    'active', (select count(*) from active),
    'attention', (select count(*) from active where att is not null),
    'no_rider', (select count(*) from active where status::text = 'searching' and rider_id is null),
    'on_the_way', (select count(*) from active where status::text = 'on_the_way'),
    'canceled_today', (
      select count(*) from orders o, bounds b
      where o.status::text in ('canceled', 'merchant_rejected') and coalesce(o.canceled_at, o.updated_at) >= b.today
    ),
    'orders_today', (select count(*) from orders o, bounds b where o.created_at >= b.today),
    'median_rider_min', (
      select round((percentile_cont(0.5) within group (order by extract(epoch from (o.rider_assigned_at - o.created_at)) / 60.0))::numeric, 1)
      from orders o, bounds b
      where o.created_at >= b.today and o.rider_assigned_at >= o.created_at
    ),
    'median_rider_min_yesterday', (
      select round((percentile_cont(0.5) within group (order by extract(epoch from (o.rider_assigned_at - o.created_at)) / 60.0))::numeric, 1)
      from orders o, bounds b
      where o.created_at >= b.yesterday and o.created_at < b.today and o.rider_assigned_at >= o.created_at
    )
  );
$$;

-- ─── Rider ratings ───────────────────────────────────────────────────
create or replace function public.admin_rider_ratings(p_ids uuid[])
returns table (rider_id uuid, rating numeric)
language sql
stable
security definer
set search_path = public
as $$
  select o.rider_id, round(avg(o.rider_rating)::numeric, 1)
  from orders o
  where o.rider_id = any (p_ids) and o.rider_rating is not null
  group by o.rider_id;
$$;

-- ─── Compensation ────────────────────────────────────────────────────
-- Issues ONE fixed coupon (60 days, min order 0, source 'staff') for a final
-- order and logs it, atomically, with the order row locked.
--   p_amount: computed by the server from the order's lines (never the client).
--   delivered: all compensations together <= order total.
--   canceled / merchant_rejected: all together <= 500.
--   other statuses: 'not_final'.   above 5,000: 'needs_super_admin' unless p_is_super.
-- Errors are raised as the bare code: not_found, not_final, invalid_amount,
-- needs_super_admin, cap_exceeded (detail = remaining), idempotency_conflict.
-- A repeated p_key returns the first coupon with replay = true.
create or replace function public.admin_compensate_order(
  p_order uuid,
  p_actor uuid,
  p_kind text,
  p_amount numeric,
  p_reason text,
  p_key uuid,
  p_is_super boolean,
  p_details jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order orders%rowtype;
  v_prev order_staff_actions%rowtype;
  v_coupon customer_coupons%rowtype;
  v_already numeric;
  v_cap numeric;
  v_amount numeric := round(coalesce(p_amount, 0), 2);
  v_ref text;
  v_code text;
begin
  select * into v_order from orders where id = p_order for update;
  if not found then
    raise exception 'not_found';
  end if;

  -- Replay of an earlier submit (taken after the lock, so a concurrent twin waits for it).
  select * into v_prev
    from order_staff_actions
   where action = 'compensate' and details ->> 'idempotency_key' = p_key::text;
  if found then
    if v_prev.order_id <> p_order then
      raise exception 'idempotency_conflict';
    end if;
    select * into v_coupon from customer_coupons where id = v_prev.coupon_id;
    return jsonb_build_object(
      'coupon_id', v_prev.coupon_id,
      'coupon_code', v_coupon.code,
      'amount', v_prev.amount,
      'customer_id', v_order.customer_id,
      'replay', true
    );
  end if;

  if v_order.status::text = 'delivered' then
    v_cap := v_order.total;
  elsif v_order.status::text in ('canceled', 'merchant_rejected') then
    v_cap := 500;
  else
    raise exception 'not_final';
  end if;

  if v_amount <= 0 then
    raise exception 'invalid_amount';
  end if;
  select coalesce(sum(amount), 0) into v_already
    from order_staff_actions
   where order_id = p_order and action = 'compensate';
  -- Counted over the whole order, so splitting it into smaller coupons doesn't get around it.
  if v_already + v_amount > 5000 and not coalesce(p_is_super, false) then
    raise exception 'needs_super_admin';
  end if;
  if v_already + v_amount > v_cap then
    raise exception 'cap_exceeded' using detail = greatest(0, v_cap - v_already)::text;
  end if;

  v_ref := '#' || upper(left(replace(p_order::text, '-', ''), 6));
  v_code := 'SORRY-' || upper(left(md5(random()::text || clock_timestamp()::text || p_order::text), 6));

  insert into customer_coupons (
    user_id, code, type, title, description, discount_type, discount_value,
    min_order, expires_at, source, issued_by, note
  ) values (
    v_order.customer_id, v_code, 'others', 'Blink compensation',
    'Compensation for order ' || v_ref,
    'fixed', v_amount, 0, now() + interval '60 days', 'staff', p_actor, p_reason
  ) returning * into v_coupon;

  insert into order_staff_actions (order_id, actor_id, action, reason, amount, coupon_id, details)
  values (
    p_order, p_actor, 'compensate', p_reason, v_amount, v_coupon.id,
    coalesce(p_details, '{}'::jsonb)
      || jsonb_build_object('idempotency_key', p_key::text, 'kind', p_kind, 'order_status', v_order.status::text)
  );

  return jsonb_build_object(
    'coupon_id', v_coupon.id,
    'coupon_code', v_coupon.code,
    'amount', v_amount,
    'customer_id', v_order.customer_id,
    'replay', false
  );
end;
$$;

revoke all on function public._order_attention_since(public.orders) from public, anon, authenticated;
revoke all on function public.admin_search_orders(text, text[], text, text, timestamptz, timestamptz, boolean, int, int) from public, anon, authenticated;
revoke all on function public.admin_order_counts() from public, anon, authenticated;
revoke all on function public.admin_rider_ratings(uuid[]) from public, anon, authenticated;
revoke all on function public.admin_compensate_order(uuid, uuid, text, numeric, text, uuid, boolean, jsonb) from public, anon, authenticated;
grant execute on function public._order_attention_since(public.orders) to service_role;
grant execute on function public.admin_search_orders(text, text[], text, text, timestamptz, timestamptz, boolean, int, int) to service_role;
grant execute on function public.admin_order_counts() to service_role;
grant execute on function public.admin_rider_ratings(uuid[]) to service_role;
grant execute on function public.admin_compensate_order(uuid, uuid, text, numeric, text, uuid, boolean, jsonb) to service_role;
