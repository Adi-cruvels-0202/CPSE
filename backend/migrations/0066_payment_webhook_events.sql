-- 0066_payment_webhook_events.sql
-- Two things a real payment gateway needs (item M6).
--
-- 1. Payment webhooks a gateway has delivered, one row per event id.
--
-- A gateway delivers at least once and in any order. The unique key makes a
-- repeat recognisable; processed_at says whether the first delivery was
-- actually finished, so an event whose handling crashed is handled again when
-- the gateway retries it, instead of being mistaken for a duplicate.
--
-- The payload is deliberately not kept: it carries the customer's phone, email
-- and UPI handle.
--
-- 2. A failed refund may only be tried again while the payment still has room
-- for it (see the end of this file). Re-runnable.

set lock_timeout = '5s';

create table if not exists public.payment_webhook_events (
  id            uuid primary key default gen_random_uuid(),
  provider      text not null,
  event_id      text not null,
  event_type    text not null,
  -- What came of it: applied, or the reason nothing changed.
  result        text,
  processed_at  timestamptz,
  created_at    timestamptz not null default now(),
  constraint payment_webhook_events_provider check (provider in ('mock', 'razorpay')),
  constraint payment_webhook_events_id_len check (char_length(event_id) between 1 and 200)
);

create unique index if not exists payment_webhook_events_key on public.payment_webhook_events (provider, event_id);

-- Written only by the server (RLS on, no policies).
alter table public.payment_webhook_events enable row level security;

-- The reconciliation job asks for recent payments that are still open.
create index if not exists payments_open_idx on public.payments (provider, created_at)
  where status in ('pending', 'processing', 'failed');
-- ...and about recently paid ones, to finish any whose orders were not told.
create index if not exists payments_paid_at_idx on public.payments (provider, paid_at) where status = 'paid';

-- ── 2. Never refund more than a shop's own payment ──────────────────────────
-- A failed refund does not count as money returned, so cancelling the order
-- afterwards refunds everything that is left. Trying the failed one again would
-- then return its amount twice. With one shop the gateway would refuse; with a
-- combined payment it would pay out of the other shops' money.
create or replace function public.refund_retry_within_payment()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_paid  bigint;
  v_live  bigint;
begin
  -- The same row lock initiate_order_refund() takes before it adds up.
  select amount_paise into v_paid from public.payments where id = new.payment_id for update;
  select coalesce(sum(amount_paise), 0) into v_live from public.refunds
   where payment_id = new.payment_id and id <> new.id and status <> 'failed';
  if v_live + new.amount_paise > v_paid then
    raise exception 'REFUND_EXCEEDS_PAYMENT' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke all on function public.refund_retry_within_payment() from public, anon, authenticated;

drop trigger if exists refunds_retry_within_payment on public.refunds;
create trigger refunds_retry_within_payment before update of status on public.refunds
  for each row when (old.status = 'failed' and new.status = 'initiated')
  execute function public.refund_retry_within_payment();

reset lock_timeout;
