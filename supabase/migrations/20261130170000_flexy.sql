-- Blink POS: Flexy (mobile airtime) + cards/vouchers sold through ONE Blink-owned
-- Chargily Pro account (src/lib/chargily-pro.ts). The merchant pays from their
-- Blink Cash wallet (blink_wallets role 'merchant', the same append-only ledger the
-- riders use); Blink's Chargily balance is what Chargily debits.
--
--   flexy_reserve : lock wallet -> check balance -> insert flexy_orders (pending) + debit entry
--   flexy_settle  : idempotent. sent -> done; failed/rejected/expired -> ONE refund entry
--
-- Errors are raised as 'POS|<code>|<message>' (insufficient_balance, wallet_frozen,
-- invalid_amount, order_not_found, invalid_status).

-- ─── Ledger kinds ────────────────────────────────────────────────────
alter table public.blink_wallet_entries drop constraint if exists blink_wallet_entries_kind_check;
alter table public.blink_wallet_entries add constraint blink_wallet_entries_kind_check check (kind in (
  'opening_balance', 'deposit', 'withdrawal', 'trip', 'challenge_reward',
  'offer_bonus', 'adjustment', 'reversal', 'flexy_purchase', 'flexy_refund'
));

-- ─── Settings: the merchant commission (% off the face value) per kind ──
-- NULL = fall back to env FLEXY_MERCHANT_COMMISSION_PCT (default 0).
create table if not exists public.flexy_settings (
  kind text primary key check (kind in ('topup', 'voucher')),
  commission_pct numeric(5,2) check (commission_pct is null or (commission_pct >= 0 and commission_pct < 100)),
  updated_by uuid references public.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
alter table public.flexy_settings enable row level security;
insert into public.flexy_settings (kind) values ('topup'), ('voucher') on conflict do nothing;

-- ─── Orders ──────────────────────────────────────────────────────────
create table if not exists public.flexy_orders (
  id uuid primary key default gen_random_uuid(),         -- = Chargily request_number
  store_id uuid not null references public.stores(id) on delete cascade,
  merchant_id uuid not null references public.users(id),
  staff_id uuid references public.pos_staff(id) on delete set null,
  kind text not null check (kind in ('topup', 'voucher')),
  operator text,
  mode text,
  phone text,
  voucher_id text,
  voucher_name text,
  voucher_category text,
  quantity integer not null default 1 check (quantity >= 1),
  face_value numeric(12,2) not null check (face_value > 0),
  price numeric(12,2) not null check (price > 0),        -- what the merchant pays
  commission_pct numeric(5,2) not null default 0,
  provider_amount numeric(12,2),                          -- Chargily's cost (reconciliation)
  status text not null default 'pending'
    check (status in ('pending', 'sent', 'failed', 'rejected', 'expired', 'unknown', 'refunded')),
  provider_status text,
  provider_payload jsonb,
  voucher_serial text,
  voucher_key text,                                       -- sensitive: never logged
  customer_name text,
  error_code text,
  error_message text,
  idempotency_key text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  settled_at timestamptz,
  unique (store_id, idempotency_key)
);
alter table public.flexy_orders enable row level security;   -- no policies: service role only
create index if not exists idx_flexy_orders_store_created on public.flexy_orders (store_id, created_at desc);
create index if not exists idx_flexy_orders_open on public.flexy_orders (status) where status in ('pending', 'unknown');
drop trigger if exists trg_flexy_orders_updated_at on public.flexy_orders;
create trigger trg_flexy_orders_updated_at
  before update on public.flexy_orders for each row execute function update_updated_at();

-- ─── flexy_reserve ───────────────────────────────────────────────────
create or replace function public.flexy_reserve(
  p_store_id uuid,
  p_merchant_id uuid,
  p_staff_id uuid,
  p_kind text,
  p_operator text,
  p_mode text,
  p_phone text,
  p_voucher_id text,
  p_voucher_name text,
  p_voucher_category text,
  p_quantity integer,
  p_face_value numeric,
  p_price numeric,
  p_commission_pct numeric,
  p_provider_amount numeric,
  p_customer_name text,
  p_idempotency_key text
) returns jsonb
language plpgsql
security invoker
as $$
declare
  w public.blink_wallets;
  o public.flexy_orders;
  e public.blink_wallet_entries;
begin
  if p_price is null or p_price <= 0 or p_face_value is null or p_face_value <= 0 then
    raise exception 'POS|invalid_amount|Invalid amount';
  end if;

  -- Per-merchant serialisation: the wallet row lock covers the replay check too.
  w := public.blink_wallet_lock(p_merchant_id, 'merchant');

  select * into o from public.flexy_orders where store_id = p_store_id and idempotency_key = p_idempotency_key;
  if found then
    return jsonb_build_object('order_id', o.id, 'replayed', true, 'balance_after', w.balance);
  end if;

  if w.status = 'frozen' then
    raise exception 'POS|wallet_frozen|Your Blink Cash is frozen';
  end if;
  if round(w.balance - w.held, 2) < round(p_price, 2) then
    raise exception 'POS|insufficient_balance|Not enough Blink Cash';
  end if;

  insert into public.flexy_orders
    (store_id, merchant_id, staff_id, kind, operator, mode, phone, voucher_id, voucher_name, voucher_category,
     quantity, face_value, price, commission_pct, provider_amount, customer_name, idempotency_key, status)
  values
    (p_store_id, p_merchant_id, p_staff_id, p_kind, p_operator, p_mode, p_phone, p_voucher_id, p_voucher_name,
     p_voucher_category, greatest(coalesce(p_quantity, 1), 1), round(p_face_value, 2), round(p_price, 2),
     coalesce(p_commission_pct, 0), p_provider_amount, p_customer_name, p_idempotency_key, 'pending')
  returning * into o;

  e := public.blink_wallet_post(
    p_merchant_id, 'merchant', -round(p_price, 2), 'flexy_purchase', 'flexy_purchase:' || o.id::text,
    null, 'flexy_order', o.id::text,
    case when p_kind = 'topup' then 'Flexy ' || coalesce(p_operator, '') else coalesce(p_voucher_name, 'Card') end,
    p_merchant_id, false);

  return jsonb_build_object('order_id', o.id, 'replayed', false, 'balance_after', e.balance_after);
end $$;

-- ─── flexy_settle ────────────────────────────────────────────────────
-- p_status: pending | unknown | sent | failed | rejected | expired.
-- Idempotent: a repeat (webhook retries, refresh polling) changes nothing.
-- 'sent' is final-success; a failure refunds EXACTLY once (idempotency key
-- flexy_refund:<order id>) and marks the order 'refunded' (provider_status keeps
-- the raw failure). A late contradictory verdict is ignored and reported as conflict.
create or replace function public.flexy_settle(
  p_order_id uuid,
  p_status text,
  p_provider_status text default null,
  p_payload jsonb default null,
  p_voucher_serial text default null,
  p_voucher_key text default null,
  p_error_code text default null,
  p_error_message text default null
) returns jsonb
language plpgsql
security invoker
as $$
declare
  o public.flexy_orders;
begin
  if p_status not in ('pending', 'unknown', 'sent', 'failed', 'rejected', 'expired') then
    raise exception 'POS|invalid_status|Invalid status';
  end if;

  select * into o from public.flexy_orders where id = p_order_id for update;
  if not found then
    raise exception 'POS|order_not_found|Order not found';
  end if;

  -- Already final.
  if o.status = 'sent' then
    return jsonb_build_object('status', o.status, 'changed', false, 'refunded', false,
      'conflict', p_status in ('failed', 'rejected', 'expired'));
  end if;
  if o.status = 'refunded' then
    return jsonb_build_object('status', o.status, 'changed', false, 'refunded', false, 'conflict', p_status = 'sent');
  end if;

  -- Open (pending / unknown) from here.
  if p_status in ('pending', 'unknown') then
    if o.status = p_status then
      return jsonb_build_object('status', o.status, 'changed', false, 'refunded', false, 'conflict', false);
    end if;
    update public.flexy_orders
      set status = p_status, provider_status = coalesce(p_provider_status, provider_status),
          error_code = coalesce(p_error_code, error_code), error_message = coalesce(p_error_message, error_message)
      where id = o.id;
    return jsonb_build_object('status', p_status, 'changed', true, 'refunded', false, 'conflict', false);
  end if;

  if p_status = 'sent' then
    update public.flexy_orders
      set status = 'sent', provider_status = coalesce(p_provider_status, 'sent'),
          provider_payload = coalesce(p_payload, provider_payload),
          voucher_serial = coalesce(p_voucher_serial, voucher_serial),
          voucher_key = coalesce(p_voucher_key, voucher_key),
          error_code = null, error_message = null, settled_at = now()
      where id = o.id;
    return jsonb_build_object('status', 'sent', 'changed', true, 'refunded', false, 'conflict', false);
  end if;

  -- failed | rejected | expired: refund once.
  perform public.blink_wallet_post(
    o.merchant_id, 'merchant', o.price, 'flexy_refund', 'flexy_refund:' || o.id::text,
    null, 'flexy_order', o.id::text, 'Refund: ' || p_status, o.merchant_id, true);
  update public.flexy_orders
    set status = 'refunded', provider_status = coalesce(p_provider_status, p_status),
        provider_payload = coalesce(p_payload, provider_payload),
        error_code = coalesce(p_error_code, error_code), error_message = coalesce(p_error_message, error_message),
        settled_at = now()
    where id = o.id;
  return jsonb_build_object('status', 'refunded', 'changed', true, 'refunded', true, 'conflict', false);
end $$;

revoke execute on function public.flexy_reserve(uuid, uuid, uuid, text, text, text, text, text, text, text, integer, numeric, numeric, numeric, numeric, text, text) from public, anon, authenticated;
grant execute on function public.flexy_reserve(uuid, uuid, uuid, text, text, text, text, text, text, text, integer, numeric, numeric, numeric, numeric, text, text) to service_role;
revoke execute on function public.flexy_settle(uuid, text, text, jsonb, text, text, text, text) from public, anon, authenticated;
grant execute on function public.flexy_settle(uuid, text, text, jsonb, text, text, text, text) to service_role;
