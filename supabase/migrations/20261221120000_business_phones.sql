-- Become a Partner: business numbers.
--
-- A merchant gives a business number: a second number, never the account's
-- own (users.phone_number), proved by SMS code. An account that is already a
-- merchant gives another one when it adds agent. blink-server writes the row
-- in POST /auth/partner-roles; one number serves one account and one role.

create table if not exists public.business_phones (
  user_id uuid not null references public.users(id) on delete cascade,
  role public.user_role not null,
  phone_number text not null,
  verified_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint business_phones_pkey primary key (user_id, role),
  constraint business_phones_phone_number_key unique (phone_number),
  constraint business_phones_role_check check (role in ('merchant', 'agent'))
);

drop trigger if exists update_business_phones_updated_at on public.business_phones;
create trigger update_business_phones_updated_at
  before update on public.business_phones
  for each row execute function public.update_updated_at();

-- Read your own; every write goes through blink-server (service role).
alter table public.business_phones enable row level security;

drop policy if exists business_phones_select_own on public.business_phones;
create policy business_phones_select_own on public.business_phones
  for select using (auth.uid() = user_id);

revoke all on public.business_phones from anon, authenticated;
grant select on public.business_phones to authenticated;
