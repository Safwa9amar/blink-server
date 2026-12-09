-- DEPLOY ORDER: apply migrations 20261215120000, 20261215130000, 20261215140000 BEFORE deploying
-- the server version that calls them (pin_attempt_*, scanned_at, client_ref).
--
-- Atomic PIN attempt accounting.
--
-- checkPin used to read the counter, verify, then write back `failed + 1` as an
-- absolute value, so N parallel wrong guesses all wrote 1 and the lock never
-- tripped. These functions reserve the attempt BEFORE the PIN is verified, under
-- a row lock, so at most p_max guesses can be verified per lock window.
--
-- Thresholds are parameters: src/lib/pin.ts (PIN_MAX_ATTEMPTS / PIN_LOCK_MS) stays
-- the single source. Service-role only (called through supabaseAdmin.rpc).

alter table public.users add column if not exists pin_last_attempt_at timestamptz;

-- Reserve one attempt. status:
--   reserved : go on and verify; `attempts` = attempts used including this one
--   locked   : do NOT verify; `retry_after` = seconds left
--   busy     : all p_max attempts are reserved and still being verified (the last reservation is
--              younger than p_busy_seconds); NOT verified, nothing written, caller retries shortly
--   none     : no such user
-- The reservation is what bounds brute force (never more than p_max unverified-or-wrong attempts
-- outstanding), but it must not lock by itself: parallel CORRECT requests would trip the lock.
-- So the lock is written only by pin_attempt_fail (a wrong guess), with one exception: if the
-- counter sits at p_max with no lock and the last reservation is older than p_busy_seconds, the
-- requests holding those attempts never reported back (crash), so this call writes the lock.
-- An active lock is never extended or cleared here.
drop function if exists public.pin_attempt_reserve(uuid, integer, integer);
create or replace function public.pin_attempt_reserve(
  p_user uuid,
  p_max integer,
  p_lock_seconds integer,
  p_busy_seconds integer default 10
)
returns table (status text, attempts integer, retry_after integer)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_attempts integer;
  v_locked timestamptz;
  v_last timestamptz;
begin
  select u.pin_failed_attempts, u.pin_locked_until, u.pin_last_attempt_at
    into v_attempts, v_locked, v_last
    from public.users u
   where u.id = p_user
   for update;

  if not found then
    return query select 'none'::text, 0, 0;
    return;
  end if;

  if v_locked is not null and v_locked > now() then
    return query select 'locked'::text, 0, ceil(extract(epoch from (v_locked - now())))::integer;
    return;
  end if;

  if v_attempts >= p_max then
    if v_last is not null and v_last > now() - make_interval(secs => p_busy_seconds) then
      return query select 'busy'::text, 0, 0;
      return;
    end if;
    update public.users
       set pin_failed_attempts = 0,
           pin_locked_until = now() + make_interval(secs => p_lock_seconds),
           pin_last_attempt_at = null
     where id = p_user;
    return query select 'locked'::text, 0, p_lock_seconds;
    return;
  end if;

  update public.users
     set pin_failed_attempts = v_attempts + 1,
         pin_locked_until = null,
         pin_last_attempt_at = now()
   where id = p_user;
  return query select 'reserved'::text, v_attempts + 1, 0;
end;
$$;

-- Record a wrong guess. The reservation already counted it, so this only locks (and restarts the
-- count) once every attempt is spent, i.e. the counter is at p_max. A no-op while a lock is active,
-- or if the counter was reset in between (a correct PIN landed).
-- status: locked | open
create or replace function public.pin_attempt_fail(
  p_user uuid,
  p_max integer,
  p_lock_seconds integer
)
returns table (status text, retry_after integer)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_attempts integer;
  v_locked timestamptz;
begin
  select u.pin_failed_attempts, u.pin_locked_until
    into v_attempts, v_locked
    from public.users u
   where u.id = p_user
   for update;

  if not found then
    return query select 'open'::text, 0;
    return;
  end if;

  if v_locked is not null and v_locked > now() then
    return query select 'locked'::text, ceil(extract(epoch from (v_locked - now())))::integer;
    return;
  end if;

  if v_attempts >= p_max then
    update public.users
       set pin_failed_attempts = 0,
           pin_locked_until = now() + make_interval(secs => p_lock_seconds),
           pin_last_attempt_at = null
     where id = p_user;
    return query select 'locked'::text, p_lock_seconds;
    return;
  end if;

  return query select 'open'::text, 0;
end;
$$;

-- A correct PIN clears the counter (and an expired lock). An active lock is left
-- alone; checkPin never reaches this while locked.
create or replace function public.pin_attempt_reset(p_user uuid)
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  update public.users
     set pin_failed_attempts = 0,
         pin_locked_until = null,
         pin_last_attempt_at = null
   where id = p_user
     and (pin_locked_until is null or pin_locked_until <= now())
     and (pin_failed_attempts > 0 or pin_locked_until is not null or pin_last_attempt_at is not null);
end;
$$;

revoke all on function public.pin_attempt_reserve(uuid, integer, integer, integer) from public, anon, authenticated;
revoke all on function public.pin_attempt_fail(uuid, integer, integer) from public, anon, authenticated;
revoke all on function public.pin_attempt_reset(uuid) from public, anon, authenticated;
