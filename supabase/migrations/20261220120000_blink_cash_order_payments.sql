-- DEPLOY ORDER: apply this migration BEFORE deploying the server version that reads / writes
-- orders.payment_method, blink_order_holds, transactions.wallet_role = 'merchant' and
-- blink_cash_settings.order_payments_enabled. The previous server keeps working against it: every
-- new column has a default and no existing function changes meaning (blink_cash_create_withdrawal
-- only widens the accepted wallet roles).
--
-- Paying orders with Blink Cash (design: docs/superpowers/specs/2026-12-11-blink-cash-order-payments-design.md
-- in the app repo).
--
--   * orders.payment_method ('cash' default | 'blink_cash') and orders.payment_status
--     (NULL for cash; held | captured | released for Blink Cash).
--   * blink_order_holds: one row per Blink Cash order, the funds reserved on the customer wallet
--     (it adds to blink_wallets.held exactly like a withdrawal hold, so `available` already reflects it).
--   * blink_wallet_entries.kind gains order_payment (customer debit) and order_earning (rider / store credit).
--   * blink_cash_settings.order_payments_enabled (default false): gates only NEW Blink Cash orders in the
--     server; the SQL functions below never read it, so a hold already taken still captures / releases
--     when the switch is turned off.
--   * transactions.wallet_role accepts 'merchant': a merchant withdraws its merchant wallet at an agent
--     (deposits for merchants stay refused by the server). blink_cash_settle / blink_cash_reverse already
--     post to the row's wallet_role, and the agent dues / fee split read transactions by agent_id only, so
--     they count merchant withdrawals like the others.
--
-- Functions (service role only, SECURITY DEFINER, errors raised P0001 with a code as the message):
--
--   blink_cash_order_hold(p_orders uuid[])  all-or-nothing: every order is held in ONE transaction under
--       the customer wallet lock, or none (insufficient_funds, wallet_frozen, not_found, invalid_amount).
--   blink_cash_order_capture(p_order uuid)  the order is delivered: customer debit, rider credit and store
--       credit in ONE transaction. Locks the hold row, then every wallet it touches in a fixed order
--       (user_id, role) so concurrent captures can never deadlock. A capture with no active hold creates
--       nothing (no credit without the matching debit). Idempotent: every posting has its own key
--       order:<order_id>:customer | rider | store, and a captured hold answers already_captured.
--       It always succeeds for the customer's money: a frozen rider / store wallet is still credited
--       (blink_wallet_post only refuses a frozen wallet for the 'withdrawal' kind) and a missing wallet row
--       is created by blink_wallet_lock. The only share that is not credited is a store with no owner
--       user, or a rider with no trip: that share stays with Blink and is reported in the result
--       (store_unpaid) and as a WARNING, never swallowed and never blocking delivery.
--   blink_cash_order_release(p_order uuid)  the order is canceled / merchant_rejected: the hold is released
--       in full (refused for an order that is still alive: order_not_canceled).
--   blink_cash_order_settle_pending(p_limit)  safety net: captures / releases the active holds of orders
--       that reached a final status but were not settled by the explicit calls (a crash between the status
--       write and the call, a path nobody hooked). Scheduled every minute below (pg_cron, best effort) and
--       also reachable from POST /cron/order-payments.
--
-- Merchant dues: a Blink Cash store order takes its commission at source, so it creates NO dues.
-- console_store_commission (the SQL twin of deliveredSales in src/routes/merchant/dues-shared.ts, used by
-- admin_store_summary / admin_search_stores for the staff "outstanding dues") skips those orders.
--
-- Money rules (mirrored by src/lib/order-payments.ts, unit-tested):
--   customer  - hold.amount (= orders.total, fixed at creation)               kind order_payment
--   rider     + the order's share of the trip's net_payout                      kind order_earning
--             (a checkout shares ONE trip: net_payout is split pro rata on the orders' delivery_fee with
--              largest-remainder rounding so the shares add up to the trip's net_payout exactly);
--             a shopper order (a Blink rider buys the items) also gets the items' subtotal back
--   store     + subtotal - round(subtotal * merchant_commission_rate, 2) (+ delivery_fee when the store's own
--             driver delivered), credited to the store OWNER's merchant wallet; shopper orders: none
-- Idempotent (IF NOT EXISTS, CREATE OR REPLACE).

-- ─── orders ──────────────────────────────────────────────────────────

alter table public.orders add column if not exists payment_method text not null default 'cash';
alter table public.orders add column if not exists payment_status text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_payment_method_check') then
    alter table public.orders
      add constraint orders_payment_method_check check (payment_method in ('cash', 'blink_cash'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'orders_payment_status_check') then
    alter table public.orders
      add constraint orders_payment_status_check check (
        payment_status is null
        or (payment_method = 'blink_cash' and payment_status in ('held', 'captured', 'released'))
      );
  end if;
end $$;

-- The derived rider balance asks "which of this rider's orders were paid with Blink Cash".
create index if not exists idx_orders_rider_blink_cash
  on public.orders (rider_id) where payment_method = 'blink_cash';

-- ─── Settings ────────────────────────────────────────────────────────

alter table public.blink_cash_settings
  add column if not exists order_payments_enabled boolean not null default false;

-- ─── Ledger kinds ────────────────────────────────────────────────────

alter table public.blink_wallet_entries drop constraint if exists blink_wallet_entries_kind_check;
alter table public.blink_wallet_entries add constraint blink_wallet_entries_kind_check check (kind in (
  'opening_balance', 'deposit', 'withdrawal', 'trip', 'challenge_reward',
  'offer_bonus', 'adjustment', 'reversal', 'flexy_purchase', 'flexy_refund', 'topup_online',
  'order_payment', 'order_earning'
));

-- ─── Order holds ─────────────────────────────────────────────────────

create table if not exists public.blink_order_holds (
  order_id uuid primary key references public.orders(id),
  wallet_id uuid not null references public.blink_wallets(id),
  amount numeric(14,2) not null check (amount > 0),
  status text not null default 'active' check (status in ('active', 'captured', 'released')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
alter table public.blink_order_holds enable row level security;
create index if not exists idx_blink_order_holds_wallet on public.blink_order_holds (wallet_id);
create index if not exists idx_blink_order_holds_active on public.blink_order_holds (created_at) where status = 'active';

-- ─── transactions.wallet_role: + merchant ────────────────────────────

alter table public.transactions drop constraint if exists transactions_wallet_role_check;
alter table public.transactions
  add constraint transactions_wallet_role_check check (wallet_role in ('rider', 'customer', 'merchant'));

-- Same signature as 20261219120000_blink_cash_customer_wallet.sql: only the accepted roles widen.
create or replace function public.blink_cash_create_withdrawal(
  p_user uuid,
  p_amount numeric,
  p_fees numeric,
  p_method public.deposit_method,
  p_agent uuid,
  p_shop uuid,
  p_status text,
  p_expires_at timestamptz,
  p_client_ref uuid,
  p_payout_account jsonb,
  p_pending_id uuid,
  p_fee_rate numeric default null,
  p_day_start timestamptz default null,
  p_month_start timestamptz default null,
  p_daily_limit numeric default null,
  p_monthly_limit numeric default null,
  p_wallet_role text default 'rider'
)
returns public.transactions
language plpgsql
security invoker
set search_path = public
as $$
declare
  w public.blink_wallets;
  t public.transactions;
begin
  if p_wallet_role is null or p_wallet_role not in ('rider', 'customer', 'merchant') then
    raise exception 'invalid_wallet_role: %', p_wallet_role;
  end if;
  w := public.blink_wallet_lock(p_user, p_wallet_role::public.user_role);
  perform public.blink_cash_check_usage(
    p_user, 'withdrawal', p_amount, p_day_start, p_month_start, p_daily_limit, p_monthly_limit, p_wallet_role);
  if w.status = 'frozen' then
    raise exception 'wallet_frozen' using errcode = 'P0001';
  end if;
  if p_amount > w.balance - w.held then
    raise exception 'insufficient_funds' using errcode = 'P0001';
  end if;

  insert into public.transactions
    (type, user_id, rider_id, agent_id, shop_id, amount, fees, fee_rate, total, status, method,
     pending_id, expires_at, client_ref, payout_account, wallet_role)
  values
    ('withdrawal', p_user, case when p_wallet_role = 'rider' then p_user else null end,
     p_agent, p_shop, p_amount, p_fees, p_fee_rate, p_amount - p_fees,
     p_status::public.transaction_status, p_method,
     p_pending_id, p_expires_at, p_client_ref, p_payout_account, p_wallet_role)
  returning * into t;

  insert into public.blink_wallet_holds (transaction_id, wallet_id, amount) values (t.id, w.id, p_amount);
  update public.blink_wallets set held = held + p_amount where id = w.id;
  return t;
end;
$$;

-- ─── Hold ────────────────────────────────────────────────────────────

create or replace function public.blink_cash_order_hold(p_orders uuid[])
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ids uuid[];
  v_customer uuid;
  v_count integer;
  v_distinct integer;
  v_total numeric;
  w public.blink_wallets;
begin
  select array_agg(distinct x) into v_ids from unnest(p_orders) x;
  if v_ids is null or cardinality(v_ids) = 0 then
    raise exception 'invalid_amount' using errcode = 'P0001';
  end if;

  -- Every order must exist, belong to ONE customer and be a Blink Cash order. Orders that already have
  -- a hold are skipped (a retried call answers already_held instead of holding twice).
  select count(*), count(distinct o.customer_id), min(o.customer_id::text)::uuid
    into v_count, v_distinct, v_customer
    from public.orders o
    where o.id = any(v_ids) and o.payment_method = 'blink_cash';
  if v_count <> cardinality(v_ids) or v_distinct <> 1 then
    raise exception 'not_found' using errcode = 'P0001';
  end if;

  w := public.blink_wallet_lock(v_customer, 'customer');

  select coalesce(sum(o.total), 0) into v_total
    from public.orders o
    where o.id = any(v_ids)
      and not exists (select 1 from public.blink_order_holds h where h.order_id = o.id);
  if v_total <= 0 then
    if exists (select 1 from public.blink_order_holds h where h.order_id = any(v_ids)) then
      return jsonb_build_object('status', 'already_held', 'amount', 0);
    end if;
    raise exception 'invalid_amount' using errcode = 'P0001';
  end if;
  if w.status = 'frozen' then
    raise exception 'wallet_frozen' using errcode = 'P0001';
  end if;
  if v_total > w.balance - w.held then
    raise exception 'insufficient_funds' using errcode = 'P0001';
  end if;

  insert into public.blink_order_holds (order_id, wallet_id, amount)
    select o.id, w.id, o.total
    from public.orders o
    where o.id = any(v_ids)
      and o.total > 0
      and not exists (select 1 from public.blink_order_holds h where h.order_id = o.id);
  update public.blink_wallets set held = held + v_total where id = w.id;
  update public.orders set payment_status = 'held'
    where id = any(v_ids) and payment_status is null and total > 0;

  return jsonb_build_object('status', 'held', 'amount', v_total, 'wallet_id', w.id);
end;
$$;

-- ─── Shares of a delivered order ─────────────────────────────────────

-- What the rider is credited for one order: its share of the trip's net_payout (+ the items for a
-- shopper order). 0 for an order with no rider, a store's own driver (no Blink trip) or no live trip.
create or replace function public.blink_cash_order_rider_credit(p_order uuid)
returns numeric
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  o public.orders;
  t public.trips;
  v_net numeric := 0;
  v_total numeric;
  v_before numeric;
begin
  select * into o from public.orders where id = p_order;
  if not found or o.rider_id is null or o.delivery_mode = 'own' then
    return 0;
  end if;

  select tr.* into t
    from public.trips tr
    where tr.rider_id = o.rider_id
      and tr.status <> 'canceled'
      and (tr.order_id = o.id
           or (o.checkout_id is not null
               and tr.order_id in (select m.id from public.orders m where m.checkout_id = o.checkout_id)))
    order by tr.created_at desc
    limit 1;
  if not found then
    return 0;
  end if;

  if o.checkout_id is null then
    v_net := t.net_payout;
  else
    -- One trip for the whole checkout: split its net_payout on the delivery fees, cumulative rounding
    -- (round(net * cum_i / total) - round(net * cum_{i-1} / total)) so the shares add up exactly.
    select coalesce(sum(m.delivery_fee), 0) into v_total
      from public.orders m
      where m.checkout_id = o.checkout_id and m.rider_id = o.rider_id
        and m.status not in ('canceled', 'merchant_rejected');
    if v_total > 0 then
      select coalesce(sum(m.delivery_fee), 0) into v_before
        from public.orders m
        where m.checkout_id = o.checkout_id and m.rider_id = o.rider_id
          and m.status not in ('canceled', 'merchant_rejected')
          and (m.created_at, m.id) <= (o.created_at, o.id);
      v_net := round(t.net_payout * v_before / v_total) - round(t.net_payout * (v_before - o.delivery_fee) / v_total);
    end if;
  end if;

  -- A Blink shopper bought the items with their own money (cash would have covered it from the
  -- customer's payment): hand the items' price back.
  if o.type = 'shopper' then
    v_net := v_net + o.subtotal;
  end if;
  return greatest(0, v_net);
end;
$$;

-- What the store owner is credited: the goods' subtotal minus Blink's commission at the rate snapshotted on
-- the order (the commission is taken at source: such an order creates no merchant dues). A store's own
-- driver also earns the delivery fee for the store. 0 for shopper / ride / courier orders.
create or replace function public.blink_cash_order_store_credit(p_order uuid)
returns numeric
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  o public.orders;
  v_commission numeric;
begin
  select * into o from public.orders where id = p_order;
  if not found or o.type <> 'merchant' or o.store_id is null then
    return 0;
  end if;
  v_commission := round(o.subtotal * coalesce(o.merchant_commission_rate, 0), 2);
  return greatest(0,
    o.subtotal - v_commission + case when o.delivery_mode = 'own' then o.delivery_fee else 0 end);
end;
$$;

-- ─── Capture ─────────────────────────────────────────────────────────

create or replace function public.blink_cash_order_capture(p_order uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  h public.blink_order_holds;
  o public.orders;
  v_owner uuid;
  v_rider numeric := 0;
  v_store numeric := 0;
  v_store_paid boolean := false;
  l record;
begin
  -- The hold row serialises every capture / release of this order.
  select * into h from public.blink_order_holds where order_id = p_order for update;
  if not found then
    -- No active hold: nothing to charge, so nothing is credited either.
    return jsonb_build_object('status', 'no_hold');
  end if;
  if h.status <> 'active' then
    return jsonb_build_object('status', case h.status when 'captured' then 'already_captured' else h.status end);
  end if;

  select * into o from public.orders where id = p_order;
  if not found or o.status <> 'delivered' then
    raise exception 'order_not_delivered' using errcode = 'P0001';
  end if;

  v_rider := public.blink_cash_order_rider_credit(p_order);
  v_store := public.blink_cash_order_store_credit(p_order);
  if v_store > 0 then
    select s.owner_id into v_owner from public.stores s where s.id = o.store_id;
    if v_owner is null then
      raise warning 'blink_cash_order_capture %: store % has no owner, its share % stays with Blink', p_order, o.store_id, v_store;
    else
      v_store_paid := true;
    end if;
  end if;

  -- Every wallet this capture touches, locked in ONE fixed order: (user_id, role).
  for l in
    select x.uid, x.role
    from (
      select o.customer_id as uid, 'customer'::text as role
      union all select o.rider_id, 'rider' where v_rider > 0 and o.rider_id is not null
      union all select v_owner, 'merchant' where v_store_paid
    ) x
    order by x.uid::text, x.role
  loop
    perform public.blink_wallet_lock(l.uid, l.role::public.user_role);
  end loop;

  update public.blink_order_holds set status = 'captured', resolved_at = now() where order_id = p_order;
  update public.blink_wallets set held = greatest(0, held - h.amount) where id = h.wallet_id;

  -- The customer's money is out: the held amount always posts.
  perform public.blink_wallet_post(
    o.customer_id, 'customer', -h.amount, 'order_payment', 'order:' || p_order || ':customer',
    null, 'order', p_order::text, null, null, true);
  if v_rider > 0 and o.rider_id is not null then
    perform public.blink_wallet_post(
      o.rider_id, 'rider', v_rider, 'order_earning', 'order:' || p_order || ':rider',
      null, 'order', p_order::text, null, null, true);
  end if;
  if v_store_paid then
    perform public.blink_wallet_post(
      v_owner, 'merchant', v_store, 'order_earning', 'order:' || p_order || ':store',
      null, 'order', p_order::text, null, null, true);
  end if;

  update public.orders set payment_status = 'captured' where id = p_order;

  return jsonb_build_object(
    'status', 'captured',
    'customer', h.amount,
    'rider', case when o.rider_id is not null then v_rider else 0 end,
    'store', case when v_store_paid then v_store else 0 end,
    'store_unpaid', case when v_store > 0 and not v_store_paid then v_store else 0 end);
end;
$$;

-- ─── Release ─────────────────────────────────────────────────────────

create or replace function public.blink_cash_order_release(p_order uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  h public.blink_order_holds;
  o public.orders;
begin
  select * into h from public.blink_order_holds where order_id = p_order for update;
  if not found then
    return jsonb_build_object('status', 'no_hold');
  end if;
  if h.status <> 'active' then
    return jsonb_build_object('status', case h.status when 'captured' then 'already_captured' else h.status end);
  end if;

  -- Never free the funds of an order that is still alive.
  select * into o from public.orders where id = p_order;
  if not found or o.status not in ('canceled', 'merchant_rejected') then
    raise exception 'order_not_canceled' using errcode = 'P0001';
  end if;

  perform 1 from public.blink_wallets where id = h.wallet_id for update;
  update public.blink_order_holds set status = 'released', resolved_at = now() where order_id = p_order;
  update public.blink_wallets set held = greatest(0, held - h.amount) where id = h.wallet_id;
  update public.orders set payment_status = 'released' where id = p_order;

  return jsonb_build_object('status', 'released', 'amount', h.amount);
end;
$$;

-- ─── Safety net ──────────────────────────────────────────────────────

create or replace function public.blink_cash_order_settle_pending(p_limit integer default 100)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  n integer := 0;
begin
  for r in
    select h.order_id, o.status
      from public.blink_order_holds h
      join public.orders o on o.id = h.order_id
      where h.status = 'active'
        and o.status in ('delivered', 'canceled', 'merchant_rejected')
        -- The explicit calls run right after the status write: give them a moment first.
        and o.updated_at < now() - interval '2 minutes'
      order by h.created_at
      limit greatest(1, least(coalesce(p_limit, 100), 500))
  loop
    begin
      if r.status = 'delivered' then
        perform public.blink_cash_order_capture(r.order_id);
      else
        perform public.blink_cash_order_release(r.order_id);
      end if;
      n := n + 1;
    exception when others then
      raise warning 'blink_cash_order_settle_pending % failed: %', r.order_id, sqlerrm;
    end;
  end loop;
  return n;
end;
$$;

-- ─── Merchant dues twin ──────────────────────────────────────────────

create or replace function public.console_store_commission(p_store uuid)
returns numeric
language sql
stable
set search_path = public
as $$
  select coalesce(round(sum(round(s.sales * s.rate, 2)), 2), 0)
  from (
    select coalesce(o.merchant_commission_rate, 0) as rate, sum(o.subtotal) as sales
    from orders o
    where o.store_id = p_store and o.status = 'delivered'
      and o.payment_method <> 'blink_cash'
    group by 1
  ) s;
$$;

-- Service role only.
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in (
        'console_store_commission', 'blink_cash_create_withdrawal', 'blink_cash_order_hold', 'blink_cash_order_rider_credit',
        'blink_cash_order_store_credit', 'blink_cash_order_capture', 'blink_cash_order_release',
        'blink_cash_order_settle_pending'
      )
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

-- ─── Safety-net job (pg_cron) ────────────────────────────────────────
-- Best effort, like blink-cash-expire: without the extension POST /cron/order-payments covers it.

do $$
begin
  begin
    create extension if not exists pg_cron;
  exception when others then
    raise notice 'pg_cron unavailable (%), skipping blink-cash-order-settle schedule', sqlerrm;
    return;
  end;
  begin
    if exists (select 1 from cron.job where jobname = 'blink-cash-order-settle') then
      perform cron.unschedule('blink-cash-order-settle');
    end if;
    perform cron.schedule('blink-cash-order-settle', '* * * * *', 'select public.blink_cash_order_settle_pending()');
  exception when others then
    raise notice 'could not schedule blink-cash-order-settle (%)', sqlerrm;
  end;
end $$;
