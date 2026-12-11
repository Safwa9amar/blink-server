-- DEPLOY ORDER: apply this migration BEFORE deploying the server version that sends
-- p_wallet_role / reads transactions.wallet_role. Old server code keeps working against it
-- (every new parameter defaults to 'rider').
--
-- Blink Cash for the customer role: a customer deposits / withdraws through an agent exactly
-- like a rider, on a SEPARATE wallet (blink_wallets is keyed (user_id, role); role = 'customer').
--
--   * transactions.wallet_role ('rider' | 'customer', default 'rider') records which wallet a row
--     belongs to. Every existing row is a rider row. A customer row keeps rider_id NULL (rider_id is
--     only the "who is served" identity the agent app embeds, and it falls back to user_id).
--   * The create functions take p_wallet_role, lock THAT wallet and write the column; the daily /
--     monthly usage re-check (blink_cash_check_usage) only counts rows of the same wallet.
--   * Completion (blink_cash_settle), reversal (blink_cash_reverse) post to the wallet named by the
--     row's wallet_role instead of a hard-coded 'rider'. Cancellation / expiry release the hold,
--     which already points at its wallet (blink_wallet_holds.wallet_id): unchanged.
--   * client_ref uniqueness becomes per (user, wallet): a rider key and a customer key of one
--     account can never collide.
-- Idempotent (IF NOT EXISTS, CREATE OR REPLACE; functions whose signature grows drop the old one).

alter table public.transactions
  add column if not exists wallet_role text not null default 'rider';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'transactions_wallet_role_check') then
    alter table public.transactions
      add constraint transactions_wallet_role_check check (wallet_role in ('rider', 'customer'));
  end if;
end $$;

create index if not exists idx_transactions_user_wallet
  on public.transactions (user_id, wallet_role, created_at desc);

-- One live client_ref per (user, wallet). The new index goes in first, the old one out after.
create unique index if not exists uq_transactions_client_ref_wallet
  on public.transactions (user_id, wallet_role, client_ref) where client_ref is not null;
drop index if exists public.uq_transactions_client_ref;

-- ─── Limit usage (called with the wallet lock held) ─────────────────

drop function if exists public.blink_cash_check_usage(
  uuid, text, numeric, timestamptz, timestamptz, numeric, numeric);

create or replace function public.blink_cash_check_usage(
  p_user uuid,
  p_type text,
  p_amount numeric,
  p_day_start timestamptz,
  p_month_start timestamptz,
  p_daily numeric,
  p_monthly numeric,
  p_wallet_role text default 'rider'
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
  -- Same rule as usedSince (src/lib/blink-cash-requests.ts): pending + review + completed of THIS
  -- wallet, minus requests that already lapsed (the expiry job has not cancelled them yet).
  if p_daily is not null and p_day_start is not null then
    select coalesce(sum(t.amount), 0) into v_day
      from public.transactions t
      where t.user_id = p_user and t.wallet_role = p_wallet_role and t.type::text = p_type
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
      where t.user_id = p_user and t.wallet_role = p_wallet_role and t.type::text = p_type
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

-- ─── Withdrawal request ──────────────────────────────────────────────

drop function if exists public.blink_cash_create_withdrawal(
  uuid, numeric, numeric, public.deposit_method, uuid, uuid, text, timestamptz, uuid, jsonb, uuid,
  numeric, timestamptz, timestamptz, numeric, numeric);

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
  if p_wallet_role is null or p_wallet_role not in ('rider', 'customer') then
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

-- ─── Deposit request ─────────────────────────────────────────────────

drop function if exists public.blink_cash_create_deposit(
  uuid, numeric, numeric, numeric, numeric, public.deposit_method, uuid, uuid, text, timestamptz,
  uuid, uuid, uuid, text, text, timestamptz, timestamptz, numeric, numeric);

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
  p_monthly_limit numeric default null,
  p_wallet_role text default 'rider'
)
returns public.transactions
language plpgsql
security invoker
set search_path = public
as $$
declare
  t public.transactions;
begin
  if p_wallet_role is null or p_wallet_role not in ('rider', 'customer') then
    raise exception 'invalid_wallet_role: %', p_wallet_role;
  end if;
  perform public.blink_wallet_lock(p_user, p_wallet_role::public.user_role);
  perform public.blink_cash_check_usage(
    p_user, 'deposit', p_amount, p_day_start, p_month_start, p_daily_limit, p_monthly_limit, p_wallet_role);

  insert into public.transactions
    (type, user_id, rider_id, agent_id, shop_id, amount, fees, fee_rate, total, status, method,
     pending_id, expires_at, client_ref, offer_id, reference, receipt_url, wallet_role)
  values
    ('deposit', p_user, case when p_wallet_role = 'rider' then p_user else null end,
     p_agent, p_shop, p_amount, p_fees, p_fee_rate, p_total,
     p_status::public.transaction_status, p_method,
     p_pending_id, p_expires_at, p_client_ref, p_offer_id, p_reference, p_receipt_url, p_wallet_role)
  returning * into t;
  return t;
end;
$$;

-- ─── Settle: posts to the wallet the row belongs to ──────────────────
-- (20261016120000_blink_cash_full.sql with 'rider' replaced by the row's wallet_role.)
-- The offer's per-user limit still counts the user's completed bonuses across BOTH wallets: one
-- account cannot collect an offer twice by switching role.

create or replace function public.blink_cash_settle(p_txn uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.transactions;
  w public.blink_wallets;
  h public.blink_wallet_holds;
  o public.blink_cash_offers;
  v_role public.user_role;
  v_bonus numeric := 0;
  v_used integer;
begin
  select * into t from public.transactions where id = p_txn;
  v_role := t.wallet_role::public.user_role;
  w := public.blink_wallet_lock(t.user_id, v_role);

  if t.type = 'deposit' then
    perform public.blink_wallet_post(
      t.user_id, v_role, t.amount, 'deposit', 'txn:' || t.id, t.id, 'transaction', t.id::text);

    if t.offer_id is not null then
      select * into o from public.blink_cash_offers where id = t.offer_id for update;
      if found
         and o.active
         and (o.starts_at is null or o.starts_at <= now())
         and (o.ends_at is null or o.ends_at > now())
         and t.amount >= o.min_deposit then
        v_bonus := case o.bonus_type
          when 'fixed' then o.bonus_value
          else round(t.amount * o.bonus_value / 100, 2)
        end;
        if o.max_bonus is not null then
          v_bonus := least(v_bonus, o.max_bonus);
        end if;
        if o.per_user_limit is not null then
          select count(*) into v_used from public.transactions x
            where x.offer_id = o.id and x.user_id = t.user_id and x.id <> t.id
              and x.status = 'completed' and coalesce(x.bonus_amount, 0) > 0;
          if v_used >= o.per_user_limit then
            v_bonus := 0;
          end if;
        end if;
        if o.budget is not null and o.used_amount + v_bonus > o.budget then
          v_bonus := 0;
        end if;
        if v_bonus > 0 then
          perform public.blink_wallet_post(
            t.user_id, v_role, v_bonus, 'offer_bonus', 'bonus:' || t.id, t.id, 'offer', o.id::text);
          update public.transactions set bonus_amount = v_bonus where id = t.id;
          update public.blink_cash_offers
            set used_count = used_count + 1, used_amount = used_amount + v_bonus
            where id = o.id;
        end if;
      end if;
    end if;
  else
    select * into h from public.blink_wallet_holds
      where transaction_id = t.id and status = 'active' for update;
    if found then
      update public.blink_wallet_holds set status = 'captured', resolved_at = now()
        where transaction_id = t.id;
      update public.blink_wallets set held = greatest(0, held - h.amount) where id = w.id;
      -- The cash is out the door: the reserved amount always posts.
      perform public.blink_wallet_post(
        t.user_id, v_role, -t.amount, 'withdrawal', 'txn:' || t.id, t.id, 'transaction', t.id::text,
        null, null, true);
    else
      -- Request from before holds existed: checked against the balance now.
      perform public.blink_wallet_post(
        t.user_id, v_role, -t.amount, 'withdrawal', 'txn:' || t.id, t.id, 'transaction', t.id::text);
    end if;
  end if;
end;
$$;

-- ─── Reverse: the opposite entry on the same wallet ──────────────────

create or replace function public.blink_cash_reverse(p_txn uuid, p_actor uuid, p_reason text)
returns public.transactions
language plpgsql
security definer
set search_path = public
as $$
declare
  t public.transactions;
  v_role public.user_role;
begin
  select * into t from public.transactions where id = p_txn for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0001';
  end if;
  if t.status <> 'completed' then
    raise exception 'not_completed' using errcode = 'P0001';
  end if;
  v_role := t.wallet_role::public.user_role;

  update public.transactions
    set status = 'reversed', reversed_by = p_actor, reversed_at = now(), reversal_reason = p_reason
    where id = p_txn;

  perform public.blink_wallet_post(
    t.user_id, v_role,
    case when t.type = 'deposit' then -t.amount else t.amount end,
    'reversal', 'reverse:' || t.id, t.id, 'transaction', t.id::text, p_reason, p_actor, true);

  if coalesce(t.bonus_amount, 0) > 0 then
    perform public.blink_wallet_post(
      t.user_id, v_role, -t.bonus_amount, 'reversal', 'reverse-bonus:' || t.id,
      t.id, 'transaction', t.id::text, p_reason, p_actor, true);
    if t.offer_id is not null then
      update public.blink_cash_offers
        set used_count = greatest(0, used_count - 1),
            used_amount = greatest(0, used_amount - t.bonus_amount)
        where id = t.offer_id;
    end if;
  end if;

  select * into t from public.transactions where id = p_txn;
  return t;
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
        'blink_cash_settle', 'blink_cash_reverse'
      )
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;
