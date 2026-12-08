-- Forgot-PIN re-verification + per-user notification preferences.
--
-- 1. users.pin_reset_verified_until: set by POST /auth/pin/reset/verify after
--    a fresh SMS code; POST /auth/pin/setup needs it to REPLACE an existing PIN
--    (single use). Written by the service role only (client UPDATE is limited to
--    display columns, see 20261006215408_users_privileged_columns.sql).
--    The pin_reset_* counters below throttle sending / guessing the code.
-- 2. notification_preferences: the customer's notification settings. No row =
--    everything on (what the server did before). Security alerts are never
--    gated by these (see src/lib/notification-preferences.ts).

alter table public.users
  add column if not exists pin_reset_verified_until timestamptz;

-- Abuse limits of the SMS flow (src/lib/pin-reset.ts): 5 verify attempts then a
-- 15 min lock; 60 s between texts, max 5 per rolling hour. Service-role only:
-- clients hold column-level UPDATE on display columns alone
-- (20261006215408_users_privileged_columns.sql), so none of these can be written
-- through PostgREST.
alter table public.users
  add column if not exists pin_reset_failed_attempts integer not null default 0,
  add column if not exists pin_reset_locked_until timestamptz,
  add column if not exists pin_reset_last_sent_at timestamptz,
  add column if not exists pin_reset_send_window_start timestamptz,
  add column if not exists pin_reset_send_count integer not null default 0;

create table if not exists public.notification_preferences (
  user_id uuid primary key references public.users(id) on delete cascade,
  mute_all boolean not null default false,
  push_enabled boolean not null default true,
  sms_enabled boolean not null default true,
  email_enabled boolean not null default true,
  special_offers boolean not null default true,
  rewards boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.notification_preferences enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'notification_preferences'
      and policyname = 'notification_preferences_all_own'
  ) then
    create policy notification_preferences_all_own on public.notification_preferences
      for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
  end if;

  if not exists (select 1 from pg_trigger where tgname = 'notification_preferences_updated_at') then
    create trigger notification_preferences_updated_at before update on public.notification_preferences
      for each row execute function update_updated_at();
  end if;
end $$;
