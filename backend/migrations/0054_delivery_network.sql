-- 0054_delivery_network.sql
-- The delivery network: one request per delivery order, sent to the platform's
-- own riders first and to external partners (Rapido, Uber Direct) when no
-- rider is free. The delivery status drives the order: picked up → the order
-- is out for delivery; delivered → completed. orders.status keeps its single
-- writer (transitionOrder in the app).
--
-- Safety rules built into the schema:
--   - at most one open delivery request per order (unique partial index), so
--     a double tap, a retry or two staff members can never book twice;
--   - at most one live rider offer per request;
--   - a rider can only hold one active delivery at a time (checked under lock
--     in accept_delivery_offer);
--   - provider webhooks are stored once per (provider, event id);
--   - rider earnings are separate from the customer's delivery fee, one row
--     per delivery and kind.

-- ── Settings, providers, zones ──────────────────────────────────────────────

create table if not exists public.delivery_settings (
  id                         boolean primary key default true,
  -- Off until an admin switches it on: shops keep delivering with their own staff.
  is_active                  boolean not null default false,
  -- own_fleet_first: a platform rider if one is free, else the best partner;
  -- cheapest / fastest: compare every serviceable option.
  selection                  text not null default 'own_fleet_first',
  offer_timeout_seconds      integer not null default 60,
  max_offer_attempts         integer not null default 5,
  search_radius_km           numeric(6, 2) not null default 6,
  avg_speed_kmph             numeric(6, 2) not null default 18,
  -- What a platform rider earns per delivery (never the customer's fee).
  rider_base_paise           integer not null default 3000,
  rider_per_km_paise         integer not null default 800,
  rider_cancel_paise         integer not null default 1500,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now(),
  constraint delivery_settings_singleton check (id),
  constraint delivery_settings_selection check (selection in ('own_fleet_first', 'cheapest', 'fastest')),
  constraint delivery_settings_limits check (
    offer_timeout_seconds between 15 and 600 and max_offer_attempts between 1 and 20
    and search_radius_km > 0 and search_radius_km <= 50 and avg_speed_kmph between 5 and 80
    and rider_base_paise >= 0 and rider_per_km_paise >= 0 and rider_cancel_paise >= 0
  )
);
insert into public.delivery_settings (id) values (true) on conflict (id) do nothing;

drop trigger if exists delivery_settings_set_updated_at on public.delivery_settings;
create trigger delivery_settings_set_updated_at before update on public.delivery_settings
  for each row execute function public.set_updated_at();
alter table public.delivery_settings enable row level security;

create table if not exists public.delivery_providers (
  code              text primary key,
  name              text not null,
  is_enabled        boolean not null default false,
  priority          integer not null default 100,
  -- Never book a partner above these (blank = no limit).
  max_cost_paise    integer,
  max_eta_minutes   integer,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint delivery_providers_code check (code in ('own_fleet', 'rapido', 'uber_direct')),
  constraint delivery_providers_limits check ((max_cost_paise is null or max_cost_paise > 0) and (max_eta_minutes is null or max_eta_minutes > 0))
);
insert into public.delivery_providers (code, name, is_enabled, priority) values
  ('own_fleet', 'CPSE riders', true, 1),
  ('rapido', 'Rapido', false, 2),
  ('uber_direct', 'Uber Direct', false, 3)
on conflict (code) do nothing;

drop trigger if exists delivery_providers_set_updated_at on public.delivery_providers;
create trigger delivery_providers_set_updated_at before update on public.delivery_providers
  for each row execute function public.set_updated_at();
alter table public.delivery_providers enable row level security;

create table if not exists public.delivery_zones (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  city          text,
  centre_lat    numeric(9, 6) not null,
  centre_lng    numeric(9, 6) not null,
  radius_km     numeric(6, 2) not null,
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint delivery_zones_geo check (centre_lat between -90 and 90 and centre_lng between -180 and 180 and radius_km > 0 and radius_km <= 100)
);

drop trigger if exists delivery_zones_set_updated_at on public.delivery_zones;
create trigger delivery_zones_set_updated_at before update on public.delivery_zones
  for each row execute function public.set_updated_at();
alter table public.delivery_zones enable row level security;

-- ── Riders ──────────────────────────────────────────────────────────────────

create table if not exists public.riders (
  id                        uuid primary key references public.customers (id) on delete cascade,
  full_name                 text not null,
  phone                     text not null,
  vehicle_type              text not null,
  vehicle_number            text,
  emergency_contact_name    text,
  emergency_contact_phone   text,
  zone_id                   uuid references public.delivery_zones (id) on delete set null,
  status                    text not null default 'applied',
  status_reason             text,
  reviewed_by               uuid,
  reviewed_at               timestamptz,
  is_online                 boolean not null default false,
  last_lat                  numeric(9, 6),
  last_lng                  numeric(9, 6),
  last_seen_at              timestamptz,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  constraint riders_status check (status in ('applied', 'approved', 'rejected', 'suspended')),
  constraint riders_vehicle check (vehicle_type in ('bicycle', 'scooter', 'motorbike', 'car')),
  constraint riders_geo check ((last_lat is null or last_lat between -90 and 90) and (last_lng is null or last_lng between -180 and 180)),
  -- Only an approved rider can be online.
  constraint riders_online_needs_approval check (not is_online or status = 'approved')
);

create index if not exists riders_zone_idx on public.riders (zone_id);
create index if not exists riders_available_idx on public.riders (status, is_online);

drop trigger if exists riders_set_updated_at on public.riders;
create trigger riders_set_updated_at before update on public.riders
  for each row execute function public.set_updated_at();
alter table public.riders enable row level security;

create table if not exists public.rider_documents (
  id             uuid primary key default gen_random_uuid(),
  rider_id       uuid not null references public.riders (id) on delete cascade,
  doc_type       text not null,
  storage_path   text not null,
  mime_type      text not null,
  size_bytes     integer not null,
  sha256         text not null,
  created_at     timestamptz not null default now(),
  constraint rider_documents_type check (doc_type in ('id_proof', 'driving_licence', 'vehicle_rc', 'photo'))
);
create index if not exists rider_documents_rider_idx on public.rider_documents (rider_id, doc_type);
alter table public.rider_documents enable row level security;

-- ── Delivery requests ───────────────────────────────────────────────────────

create table if not exists public.delivery_requests (
  id                   uuid primary key default gen_random_uuid(),
  order_id             uuid not null references public.orders (id) on delete cascade,
  store_id             uuid not null references public.stores (id) on delete cascade,
  status               text not null default 'requested',
  provider             text references public.delivery_providers (code) on delete restrict,
  rider_id             uuid references public.riders (id) on delete set null,
  booking_ref          text,
  provider_status      text,
  -- The partner's courier, when a partner delivers (our riders are rider_id).
  partner_rider_name   text,
  partner_rider_phone  text,
  pickup_lat           numeric(9, 6),
  pickup_lng           numeric(9, 6),
  drop_lat             numeric(9, 6),
  drop_lng             numeric(9, 6),
  distance_km          numeric(7, 2),
  -- What the customer paid for delivery (from the order) and what the
  -- delivery costs the platform: kept apart, never mixed.
  customer_fee_paise   integer not null default 0,
  provider_cost_paise  integer,
  -- Pickup code: shown to the shop, said to the rider. Drop code: shown to the
  -- customer, said to the rider at the door. Short-lived, attempt-limited.
  pickup_otp           text not null,
  drop_otp             text not null,
  otp_failures         integer not null default 0,
  offer_attempts       integer not null default 0,
  failure_reason       text,
  cancel_reason        text,
  requested_by         text not null default 'merchant',
  assigned_at          timestamptz,
  picked_up_at         timestamptz,
  delivered_at         timestamptz,
  cancelled_at         timestamptz,
  failed_at            timestamptz,
  last_checked_at      timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint delivery_requests_status check (status in ('requested', 'searching', 'assigned', 'picked_up', 'in_transit', 'delivered', 'cancelled', 'failed')),
  constraint delivery_requests_money check (customer_fee_paise >= 0 and (provider_cost_paise is null or provider_cost_paise >= 0)),
  constraint delivery_requests_requested_by check (requested_by in ('merchant', 'admin', 'system'))
);

-- One open request per order: never two bookings for one parcel.
create unique index if not exists delivery_requests_open_order on public.delivery_requests (order_id)
  where status not in ('cancelled', 'failed');
create index if not exists delivery_requests_order_idx on public.delivery_requests (order_id, created_at desc);
create index if not exists delivery_requests_store_idx on public.delivery_requests (store_id, created_at desc);
create index if not exists delivery_requests_rider_idx on public.delivery_requests (rider_id, status);
create index if not exists delivery_requests_provider_idx on public.delivery_requests (provider);
create index if not exists delivery_requests_open_idx on public.delivery_requests (status, updated_at)
  where status in ('requested', 'searching', 'assigned', 'picked_up', 'in_transit');
create unique index if not exists delivery_requests_booking_key on public.delivery_requests (provider, booking_ref) where booking_ref is not null;

drop trigger if exists delivery_requests_set_updated_at on public.delivery_requests;
create trigger delivery_requests_set_updated_at before update on public.delivery_requests
  for each row execute function public.set_updated_at();
alter table public.delivery_requests enable row level security;

create table if not exists public.delivery_quotes (
  id            uuid primary key default gen_random_uuid(),
  request_id    uuid not null references public.delivery_requests (id) on delete cascade,
  provider      text not null references public.delivery_providers (code) on delete restrict,
  serviceable   boolean not null,
  price_paise   integer,
  eta_minutes   integer,
  reason        text,
  chosen        boolean not null default false,
  created_at    timestamptz not null default now()
);
create index if not exists delivery_quotes_request_idx on public.delivery_quotes (request_id);
create index if not exists delivery_quotes_provider_idx on public.delivery_quotes (provider);
alter table public.delivery_quotes enable row level security;

create table if not exists public.delivery_assignments (
  id             uuid primary key default gen_random_uuid(),
  request_id     uuid not null references public.delivery_requests (id) on delete cascade,
  rider_id       uuid not null references public.riders (id) on delete cascade,
  status         text not null default 'offered',
  distance_km    numeric(7, 2),
  offered_at     timestamptz not null default now(),
  expires_at     timestamptz not null,
  responded_at   timestamptz,
  assigned_by    text not null default 'system',
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint delivery_assignments_status check (status in ('offered', 'accepted', 'rejected', 'expired', 'cancelled')),
  constraint delivery_assignments_by check (assigned_by in ('system', 'admin'))
);
-- One live offer (or accepted rider) per request.
create unique index if not exists delivery_assignments_live on public.delivery_assignments (request_id)
  where status in ('offered', 'accepted');
create index if not exists delivery_assignments_request_idx on public.delivery_assignments (request_id);
create index if not exists delivery_assignments_rider_idx on public.delivery_assignments (rider_id, status);
create index if not exists delivery_assignments_expiry_idx on public.delivery_assignments (expires_at) where status = 'offered';

drop trigger if exists delivery_assignments_set_updated_at on public.delivery_assignments;
create trigger delivery_assignments_set_updated_at before update on public.delivery_assignments
  for each row execute function public.set_updated_at();
alter table public.delivery_assignments enable row level security;

create table if not exists public.delivery_status_history (
  id               uuid primary key default gen_random_uuid(),
  request_id       uuid not null references public.delivery_requests (id) on delete cascade,
  from_status      text,
  to_status        text not null,
  source           text not null,
  provider_status  text,
  note             text,
  created_at       timestamptz not null default now(),
  constraint delivery_status_history_source check (source in ('merchant', 'rider', 'provider', 'admin', 'system'))
);
create index if not exists delivery_status_history_request_idx on public.delivery_status_history (request_id, created_at);
alter table public.delivery_status_history enable row level security;

create table if not exists public.delivery_webhook_events (
  id               uuid primary key default gen_random_uuid(),
  provider         text not null,
  event_id         text not null,
  signature_valid  boolean not null,
  payload          jsonb not null,
  processed_at     timestamptz,
  error            text,
  created_at       timestamptz not null default now()
);
create unique index if not exists delivery_webhook_events_key on public.delivery_webhook_events (provider, event_id);
alter table public.delivery_webhook_events enable row level security;

-- ── Rider earnings and payouts ──────────────────────────────────────────────

create table if not exists public.rider_payouts (
  id              uuid primary key default gen_random_uuid(),
  rider_id        uuid not null references public.riders (id) on delete restrict,
  amount_paise    integer not null,
  earnings_count  integer not null,
  reference       text not null,
  note            text,
  recorded_by     uuid,
  created_at      timestamptz not null default now(),
  constraint rider_payouts_amount check (amount_paise > 0 and earnings_count > 0)
);
create index if not exists rider_payouts_rider_idx on public.rider_payouts (rider_id, created_at desc);
alter table public.rider_payouts enable row level security;

create table if not exists public.rider_earnings (
  id             uuid primary key default gen_random_uuid(),
  rider_id       uuid not null references public.riders (id) on delete restrict,
  request_id     uuid not null references public.delivery_requests (id) on delete restrict,
  kind           text not null,
  amount_paise   integer not null,
  distance_km    numeric(7, 2),
  payout_id      uuid references public.rider_payouts (id) on delete restrict,
  created_at     timestamptz not null default now(),
  constraint rider_earnings_kind check (kind in ('delivery', 'cancellation')),
  constraint rider_earnings_amount check (amount_paise >= 0)
);
create unique index if not exists rider_earnings_once on public.rider_earnings (request_id, kind);
create index if not exists rider_earnings_rider_idx on public.rider_earnings (rider_id, created_at desc);
create index if not exists rider_earnings_payout_idx on public.rider_earnings (payout_id);
create index if not exists rider_earnings_unpaid_idx on public.rider_earnings (rider_id) where payout_id is null;
alter table public.rider_earnings enable row level security;

-- ── Existing tables ─────────────────────────────────────────────────────────

alter table public.order_status_history drop constraint if exists order_status_history_changed_by_check;
alter table public.order_status_history drop constraint if exists order_status_history_changed_by;
alter table public.order_status_history add constraint order_status_history_changed_by
  check (changed_by in ('customer', 'store', 'system', 'payment_webhook', 'delivery'));

alter table public.notifications drop constraint if exists notifications_type_known;
alter table public.notifications
  add constraint notifications_type_known check (type in (
    'order_placed', 'order_status_changed', 'order_cancelled',
    'payment_succeeded', 'payment_failed',
    'refund_initiated', 'refund_processing', 'refund_completed', 'refund_failed',
    'khata_updated', 'khata_reminder',
    'loyalty_updated', 'offer', 'message', 'reorder_reminder', 'support_update',
    'substitution_requested', 'store_update', 'delivery_update'
  ));

alter table public.merchant_notifications drop constraint if exists merchant_notifications_type_known;
alter table public.merchant_notifications
  add constraint merchant_notifications_type_known check (type in (
    'order_placed', 'order_cancelled', 'payment_received',
    'refund_initiated', 'refund_completed', 'refund_failed',
    'low_stock', 'batch_expiring', 'batch_expired', 'offer_ended',
    'message', 'special_request', 'support_ticket', 'verification_update',
    'khata_due', 'recurring_task', 'substitution_response', 'delivery_update'
  ));

alter table public.admin_actions drop constraint if exists admin_actions_action;
alter table public.admin_actions add constraint admin_actions_action check (action in (
  'store_approved', 'store_rejected', 'store_verification_revoked', 'store_unpublished',
  'account_suspended', 'account_reinstated',
  'admin_added', 'admin_role_changed', 'admin_removed',
  'reward_settings_changed', 'reward_coins_credited', 'reward_coins_debited',
  'reward_redemption_suspended', 'reward_redemption_reinstated',
  'voucher_brand_changed', 'voucher_catalogue_synced', 'voucher_order_resolved',
  'delivery_settings_changed', 'delivery_provider_changed', 'delivery_zone_changed',
  'delivery_assigned', 'delivery_cancelled',
  'rider_approved', 'rider_rejected', 'rider_suspended', 'rider_reinstated', 'rider_payout_recorded'
));
alter table public.admin_actions drop constraint if exists admin_actions_target_type;
alter table public.admin_actions add constraint admin_actions_target_type
  check (target_type in ('store', 'account', 'admin', 'settings', 'voucher_brand', 'voucher_order', 'delivery', 'delivery_provider', 'delivery_zone', 'rider'));

-- ── Functions ───────────────────────────────────────────────────────────────

-- A rider accepts an offer. Everything is checked under the request's row
-- lock, so an expiring offer, a second rider or a cancellation cannot race it.
create or replace function public.accept_delivery_offer(p_assignment_id uuid, p_rider_id uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_assignment public.delivery_assignments%rowtype;
  v_request    public.delivery_requests%rowtype;
  v_rider      public.riders%rowtype;
  v_busy       integer;
begin
  select * into v_assignment from public.delivery_assignments where id = p_assignment_id;
  if not found or v_assignment.rider_id <> p_rider_id then return 'not_found'; end if;

  select * into v_request from public.delivery_requests where id = v_assignment.request_id for update;
  select * into v_assignment from public.delivery_assignments where id = p_assignment_id for update;

  if v_assignment.status <> 'offered' then return 'not_offered'; end if;
  if v_assignment.expires_at <= now() then
    update public.delivery_assignments set status = 'expired', responded_at = now() where id = p_assignment_id;
    return 'expired';
  end if;
  if v_request.status <> 'searching' then return 'not_searching'; end if;

  select * into v_rider from public.riders where id = p_rider_id for update;
  if v_rider.status <> 'approved' then return 'not_approved'; end if;

  select count(*) into v_busy from public.delivery_requests
   where rider_id = p_rider_id and status in ('assigned', 'picked_up', 'in_transit');
  if v_busy > 0 then return 'busy'; end if;

  update public.delivery_assignments set status = 'accepted', responded_at = now() where id = p_assignment_id;
  update public.delivery_requests
     set status = 'assigned', rider_id = p_rider_id, provider = 'own_fleet', assigned_at = now()
   where id = v_request.id;
  insert into public.delivery_status_history (request_id, from_status, to_status, source, note)
  values (v_request.id, v_request.status, 'assigned', 'rider', 'Rider accepted');
  return 'accepted';
end;
$$;

revoke all on function public.accept_delivery_offer(uuid, uuid) from public, anon, authenticated;
grant execute on function public.accept_delivery_offer(uuid, uuid) to service_role;
