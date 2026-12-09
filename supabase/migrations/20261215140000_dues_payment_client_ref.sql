-- DEPLOY ORDER: apply migrations 20261215120000, 20261215130000, 20261215140000 BEFORE deploying
-- the server version that calls them (pin_attempt_*, scanned_at, client_ref).
--
-- Idempotency key for dues payments: a retried / double-tapped request carries the same client_ref
-- and gets the first request's answer instead of a second pending row + checkout.
alter table public.merchant_dues_payments add column if not exists client_ref uuid;
alter table public.agent_dues_payments add column if not exists client_ref uuid;

create unique index if not exists uq_merchant_dues_client_ref
  on public.merchant_dues_payments (merchant_id, client_ref) where client_ref is not null;
create unique index if not exists uq_agent_dues_client_ref
  on public.agent_dues_payments (agent_id, client_ref) where client_ref is not null;
