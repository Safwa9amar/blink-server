-- DEPLOY ORDER: apply migrations 20261215120000, 20261215130000, 20261215140000 BEFORE deploying
-- the server version that calls them (pin_attempt_*, scanned_at, client_ref).
--
-- Blink Cash transaction hardening. Idempotent (ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE;
-- the functions whose signature grows drop the old one first).
--
-- 1. Limits (daily / monthly) are re-checked in SQL under the rider's wallet lock, in
--    blink_cash_create_withdrawal and the new blink_cash_create_deposit, so parallel
--    requests cannot all pass a check-then-insert. Errors: limit_daily / limit_monthly
--    (DETAIL = {"limit": n, "used": n}).
-- 2. blink_cash_complete (latest: 20261020120000_payment_gateways.sql) now
--      * serialises an agent's deposit confirms with a per-agent advisory lock and
--        re-computes the agent's outstanding dues in SQL (blink_cash_agent_dues, the twin of
--        computeAgentDues in src/lib/agent-finance.ts) against p_agent_limit
--        -> agent_limit_reached (DETAIL = {"limit","total_dues"});
--      * refuses an agent confirming their own operation -> own_transaction;
--      * snapshots platform_share_rate / tax_rate in the same UPDATE as the status change.
-- 3. blink_cash_cancel (latest: 20261016120000_blink_cash_full.sql): p_by_rider refuses a
--    rider cancel within p_scan_lock_seconds of an agent scan -> agent_processing
--    (DETAIL = {"retry_after": seconds}).
-- 4. transactions.scanned_at / scanned_by: stamped by POST /transactions/scan-qr.
-- 5. blink_wallet_post_opening: the backfill's opening posting + backfilled_at in one
--    transaction, after re-checking under the wallet lock that the ledger is what the
--    caller computed the opening from -> stale_backfill (caller recomputes).
-- All service-role only. Error convention: RAISE EXCEPTION '<code>' USING ERRCODE = 'P0001'.

alter table public.transactions
  add column if not exists scanned_at timestamptz,
  add column if not exists scanned_by uuid references public.users(id) on delete set null;

-- ─── Limit usage (called with the wallet lock held) ─────────────────

create or replace function public.blink_cash_check_usage(
  p_user uuid,
  p_type text,
  p_amount numeric,
  p_day_start timestamptz,
  p_month_start timestamptz,
  p_daily numeric,
  p_monthly numeric
)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_day numeric;
  v_month numeric;
begin
  -- Same rule as usedSince (src/lib/blink-cash-requests.ts): pending + review + completed,
  -- minus requests that already lapsed (the expiry job has not cancelled them yet).
  if p_daily is not null and p_day_start is not null then
    select coalesce(sum(t.amount), 0) into v_day
      from public.transactions t
      where t.user_id = p_user and t.type::text = p_type
        and t.status::text in ('pending', 'review', 'completed')
        and not (t.status::text = 'pending' and t.expires_at is not null and t.expires_at <= now())
        and t.created_at >= p_day_start;
    if v_day + p_amount > p_daily then
      raise exception 'limit_daily' using errcode = 'P0001',
        detail = jsonb_build_object('limit', p_daily, 'used', v_day)::text;
    end if;
  end if;
  if p_monthly is not null and p_month_start is not null then
    select coalesce(sum(t.amount), 0) into v_month
      from public.transactions t
      where t.user_id = p_user and t.type::text = p_type
        and t.status::text in ('pending', 'review', 'completed')
        and not (t.status::text = 'pending' and t.expires_at is not null and t.expires_at <= now())
        and t.created_at >= p_month_start;
    if v_month + p_amount > p_monthly then
      raise exception 'limit_monthly' using errcode = 'P0001',
        detail = jsonb_build_object('limit', p_monthly, 'used', v_month)::text;
    end if;
  end if;
end;
$$;

-- ─── Withdrawal request (20261016120000_blink_cash_full.sql + limits + fee_rate) ──

drop function if exists public.blink_cash_create_withdrawal(
  uuid, numeric, numeric, public.deposit_method, uuid, uuid, text, timestamptz, uuid, jsonb, uuid);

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
  p_monthly_limit numeric default null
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
  w := public.blink_wallet_lock(p_user, 'rider');
  perform public.blink_cash_check_usage(
    p_user, 'withdrawal', p_amount, p_day_start, p_month_start, p_daily_limit, p_monthly_limit);
  if w.status = 'frozen' then
    raise exception 'wallet_frozen' using errcode = 'P0001';
  end if;
  if p_amount > w.balance - w.held then
    raise exception 'insufficient_funds' using errcode = 'P0001';
  end if;

  insert into public.transactions
    (type, user_id, rider_id, agent_id, shop_id, amount, fees, fee_rate, total, status, method,
     pending_id, expires_at, client_ref, payout_account)
  values
    ('withdrawal', p_user, p_user, p_agent, p_shop, p_amount, p_fees, p_fee_rate, p_amount - p_fees,
     p_status::public.transaction_status, p_method,
     p_pending_id, p_expires_at, p_client_ref, p_payout_account)
  returning * into t;

  insert into public.blink_wallet_holds (transaction_id, wallet_id, amount) values (t.id, w.id, p_amount);
  update public.blink_wallets set held = held + p_amount where id = w.id;
  return t;
end;
$$;

-- ─── Deposit request: the insert under the wallet lock, after the usage re-check ──

create or replace function public.blink_cash_create_deposit(
  p_user uuid,
  p_amount numeric,
  p_fees numeric,
  p_fee_rate numeric,
  p_total numeric,
  p_method public.deposit_method,
  p_agent uuid,
  p_shop uuid,
  p_status text,
  p_expires_at timestamptz,
  p_client_ref uuid,
  p_pending_id uuid,
  p_offer_id uuid,
  p_reference text,
  p_receipt_url text,
  p_day_start timestamptz default null,
  p_month_start timestamptz default null,
  p_daily_limit numeric default null,
  p_monthly_limit numeric default null
)
returns public.transactions
language plpgsql
security invoker
set search_path = public
as $$
declare
  t public.transactions;
begin
  perform public.blink_wallet_lock(p_user, 'rider');
  perform public.blink_cash_check_usage(
    p_user, 'deposit', p_amount, p_day_start, p_month_start, p_daily_limit, p_monthly_limit);

  insert into public.transactions
    (type, user_id, rider_id, agent_id, shop_id, amount, fees, fee_rate, total, status, method,
     pending_id, expires_at, client_ref, offer_id, reference, receipt_url)
  values
    ('deposit', p_user, p_user, p_agent, p_shop, p_amount, p_fees, p_fee_rate, p_total,
     p_status::public.transaction_status, p_method,
     p_pending_id, p_expires_at, p_client_ref, p_offer_id, p_reference, p_receipt_url)
  returning * into t;
  return t;
end;
$$;

-- ─── Agent dues in SQL (twin of computeAgentDues / agentDuesFromRows) ─

-- balance = deposits - withdrawals + platform + tax - won challenge rewards - completed dues payments,
-- per operation: platform = round(fees * platform_share_rate, 2), tax = round((fees - platform) * tax_rate, 2),
-- using the row's snapshot rates, else the fallback (the agent's current rates). total_dues = max(0, balance).
-- (numeric rounds half away from zero; the TS side rounds half up on a float: they can differ by 0.01
--  on an exact half-cent, irrelevant for a limit check.)
create or replace function public.blink_cash_agent_dues(p_agent uuid, p_fb_platform numeric, p_fb_tax numeric)
returns numeric
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_ops numeric;
  v_rewards numeric;
  v_payments numeric;
begin
  select coalesce(sum(
           (case when s.type = 'deposit' then s.amount else -s.amount end)
           + s.platform
           + round((s.fees - s.platform) * coalesce(s.tax_rate, p_fb_tax), 2)
         ), 0)
    into v_ops
    from (
      select t.type::text as type, t.amount, coalesce(t.fees, 0) as fees, t.tax_rate,
             round(coalesce(t.fees, 0) * coalesce(t.platform_share_rate, p_fb_platform), 2) as platform
        from public.transactions t
        where t.agent_id = p_agent and t.status::text = 'completed'
    ) s;
  select coalesce(sum(reward_amount), 0) into v_rewards
    from public.agent_challenge_participants where agent_id = p_agent and status = 'won';
  select coalesce(sum(amount), 0) into v_payments
    from public.agent_dues_payments where agent_id = p_agent and status::text = 'completed';
  return round(greatest(0, v_ops - v_rewards - v_payments), 2);
end;
$$;

-- ─── Agent confirm ────────────────────────────────────────────────────

drop function if exists public.blink_cash_complete(uuid, uuid, uuid);

create or replace function public.blink_cash_complete(
  p_txn uuid,
  p_agent uuid,
  p_shop uuid,
  p_platform_rate numeric default null,
  p_tax_rate numeric default null,
  p_agent_limit numeric default null
)
returns public.transactions
language plpgsql
security invoker
set search_path = public
as $$
declare
  t public.transactions;
  v_dues numeric;
begin
  select * into t from public.transactions where id = p_txn for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  -- An online deposit is paid by card, never confirmed by an agent.
  if t.status <> 'pending' or t.method::text = 'online' then
    raise exception 'not_pending' using errcode = 'P0001';
  end if;
  if t.expires_at is not null and t.expires_at <= now() then
    raise exception 'expired' using errcode = 'P0001';
  end if;
  -- An account holding both roles can't confirm its own operation.
  if t.user_id = p_agent then
    raise exception 'own_transaction' using errcode = 'P0001';
  end if;
  if t.agent_id is not null and t.agent_id <> p_agent then
    raise exception 'wrong_agent' using errcode = 'P0001';
  end if;

  if p_agent_limit is not null and t.type::text = 'deposit' then
    if p_platform_rate is null or p_tax_rate is null then
      raise exception 'rates_required' using errcode = 'P0001';
    end if;
    -- One deposit confirm per agent at a time: the dues below are read AFTER the previous
    -- confirm committed (each statement takes a fresh snapshot), so two parallel confirms
    -- can't both pass the limit. Held until this transaction ends.
    perform pg_advisory_xact_lock(hashtextextended('blink_cash_agent_confirm:' || p_agent::text, 0));
    v_dues := public.blink_cash_agent_dues(p_agent, p_platform_rate, p_tax_rate);
    if v_dues + t.amount > p_agent_limit then
      raise exception 'agent_limit_reached' using errcode = 'P0001',
        detail = jsonb_build_object('limit', p_agent_limit, 'total_dues', v_dues)::text;
    end if;
  end if;

  update public.transactions
    set status = 'completed', completed_at = now(), agent_id = p_agent, shop_id = p_shop,
        platform_share_rate = coalesce(p_platform_rate, platform_share_rate),
        tax_rate = coalesce(p_tax_rate, tax_rate)
    where id = p_txn;
  perform public.blink_cash_settle(p_txn);

  select * into t from public.transactions where id = p_txn;
  return t;
end;
$$;

-- ─── Cancel ───────────────────────────────────────────────────────────

drop function if exists public.blink_cash_cancel(uuid, text, uuid);

-- p_reason: rider | agent | expired | staff | rejected.
-- p_by_rider: the caller is the rider (POST /transactions/:id/cancel). A pending request an agent
-- scanned within p_scan_lock_seconds is refused (agent_processing); checked under the row lock, so
-- it cannot race with a confirm. Agent / staff / expiry callers leave it false.
create or replace function public.blink_cash_cancel(
  p_txn uuid,
  p_reason text,
  p_actor uuid default null,
  p_by_rider boolean default false,
  p_scan_lock_seconds integer default 300
)
returns public.transactions
language plpgsql
security invoker
set search_path = public
as $$
declare
  t public.transactions;
  h public.blink_wallet_holds;
  v_until timestamptz;
begin
  select * into t from public.transactions where id = p_txn for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if t.status not in ('pending', 'review') then
    raise exception 'not_pending' using errcode = 'P0001';
  end if;
  if p_by_rider and t.status = 'pending' and t.scanned_at is not null then
    v_until := t.scanned_at + make_interval(secs => p_scan_lock_seconds);
    if v_until > now() then
      raise exception 'agent_processing' using errcode = 'P0001',
        detail = jsonb_build_object('retry_after', ceil(extract(epoch from (v_until - now()))))::text;
    end if;
  end if;

  update public.transactions
    set status = 'cancelled', cancel_reason = p_reason, cancelled_by = p_actor, cancelled_at = now()
    where id = p_txn;

  select * into h from public.blink_wallet_holds where transaction_id = p_txn and status = 'active' for update;
  if found then
    perform 1 from public.blink_wallets where id = h.wallet_id for update;
    update public.blink_wallet_holds set status = 'released', resolved_at = now() where transaction_id = p_txn;
    update public.blink_wallets set held = greatest(0, held - h.amount) where id = h.wallet_id;
  end if;

  select * into t from public.transactions where id = p_txn;
  return t;
end;
$$;

-- ─── Backfill: opening balance + backfilled_at, consistent under the wallet lock ──

-- p_expected_count / p_expected_sum: the non-opening ledger entries the caller computed
-- p_amount from. If a posting landed since, raise stale_backfill and the caller recomputes.
create or replace function public.blink_wallet_post_opening(
  p_user uuid,
  p_amount numeric,
  p_expected_count integer,
  p_expected_sum numeric
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  w public.blink_wallets;
  v_count integer;
  v_sum numeric;
begin
  w := public.blink_wallet_lock(p_user, 'rider');
  if w.backfilled_at is not null then
    return jsonb_build_object('wallet_id', w.id, 'already', true);
  end if;

  select count(*), coalesce(sum(amount), 0) into v_count, v_sum
    from public.blink_wallet_entries where wallet_id = w.id and kind <> 'opening_balance';
  if v_count <> p_expected_count or round(v_sum, 2) <> round(p_expected_sum, 2) then
    raise exception 'stale_backfill' using errcode = 'P0001';
  end if;

  if p_amount is not null and p_amount <> 0 then
    perform public.blink_wallet_post(
      p_user, 'rider', p_amount, 'opening_balance', 'opening:' || p_user::text,
      null, 'backfill', null, null, null, true);
  end if;
  update public.blink_wallets set backfilled_at = now() where id = w.id and backfilled_at is null;
  return jsonb_build_object('wallet_id', w.id, 'already', false);
end;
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
        'blink_cash_check_usage', 'blink_cash_create_withdrawal', 'blink_cash_create_deposit',
        'blink_cash_agent_dues', 'blink_cash_complete', 'blink_cash_cancel', 'blink_wallet_post_opening'
      )
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;
