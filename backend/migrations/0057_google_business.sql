-- 0057_google_business.sql
-- Google Maps for shops, Phase 1: a guided flow (spec §2.3, §2.7 "initial
-- release"). The merchant creates or claims their listing on Google
-- themselves; CPSE stores how far they got, their Google Maps link and whether
-- their Business Profile website points at their CPSE shop link.
--
-- Nothing here talks to Google or claims anything on the merchant's behalf.
-- The status is what the merchant tells us. OAuth, encrypted tokens and sync
-- come in Phase 2, once Google confirms API access for a multi-merchant
-- platform.
--
-- Idempotent.

-- ── The switch ──────────────────────────────────────────────────────────────

create table if not exists public.google_business_settings (
  id          boolean primary key default true,
  -- Off until an admin switches it on: merchants see nothing until then.
  is_enabled  boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint google_business_settings_singleton check (id)
);
insert into public.google_business_settings (id) values (true) on conflict (id) do nothing;

drop trigger if exists google_business_settings_set_updated_at on public.google_business_settings;
create trigger google_business_settings_set_updated_at before update on public.google_business_settings
  for each row execute function public.set_updated_at();
alter table public.google_business_settings enable row level security;

-- ── One connection per shop ─────────────────────────────────────────────────

create table if not exists public.google_business_connections (
  store_id            uuid primary key references public.stores (id) on delete cascade,
  -- new_listing: the shop was not on Google Maps; existing_listing: it was.
  path                text,
  -- in_progress: started on Google; pending_verification: submitted, waiting
  -- for Google's check; verified: live on Google Maps; disconnected: the
  -- merchant took the link out of CPSE.
  status              text not null default 'not_started',
  maps_url            text,
  -- The merchant confirmed their Business Profile website is their CPSE link.
  storefront_linked   boolean not null default false,
  -- The link the merchant was asked to use, at the time they confirmed it.
  storefront_url      text,
  status_changed_at   timestamptz not null default now(),
  -- Who made the last change, copied into the event log by trigger.
  updated_by_type     text not null default 'merchant',
  updated_by_id       uuid,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint google_business_connections_path check (path is null or path in ('new_listing', 'existing_listing')),
  constraint google_business_connections_status check (
    status in ('not_started', 'in_progress', 'pending_verification', 'verified', 'disconnected')
  ),
  constraint google_business_connections_maps_url check (
    maps_url is null or (maps_url ~ '^https://' and char_length(maps_url) <= 500)
  ),
  constraint google_business_connections_storefront_url check (
    storefront_url is null or char_length(storefront_url) <= 500
  ),
  -- Live on Google means there is a listing to point at.
  constraint google_business_connections_verified_has_url check (status <> 'verified' or maps_url is not null),
  constraint google_business_connections_updated_by check (updated_by_type in ('merchant', 'admin', 'system'))
);

create index if not exists google_business_connections_status_idx
  on public.google_business_connections (status, status_changed_at);

drop trigger if exists google_business_connections_set_updated_at on public.google_business_connections;
create trigger google_business_connections_set_updated_at before update on public.google_business_connections
  for each row execute function public.set_updated_at();
alter table public.google_business_connections enable row level security;

-- ── Append-only history (spec §2.8 "authorization history") ─────────────────

create table if not exists public.google_connection_events (
  id                 uuid primary key default gen_random_uuid(),
  store_id           uuid not null references public.stores (id) on delete cascade,
  from_status        text,
  to_status          text not null,
  path               text,
  maps_url           text,
  storefront_linked  boolean not null,
  actor_type         text not null,
  actor_id           uuid,
  created_at         timestamptz not null default now(),
  constraint google_connection_events_actor check (actor_type in ('merchant', 'admin', 'system'))
);

create index if not exists google_connection_events_store_idx
  on public.google_connection_events (store_id, created_at desc);
alter table public.google_connection_events enable row level security;

create or replace function public.reject_google_connection_event_change()
returns trigger
language plpgsql
as $$
begin
  -- Deleting a shop (migration 0035) takes its history with it.
  if tg_op = 'DELETE' and current_setting('cpse.deleting_store', true) = 'on' then
    return old;
  end if;
  raise exception 'google_connection_events rows are immutable';
end;
$$;

drop trigger if exists google_connection_events_immutable on public.google_connection_events;
create trigger google_connection_events_immutable before update or delete on public.google_connection_events
  for each row execute function public.reject_google_connection_event_change();

-- Every change to a connection is logged, whoever made it.
create or replace function public.log_google_connection_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'UPDATE'
     and old.status is not distinct from new.status
     and old.path is not distinct from new.path
     and old.maps_url is not distinct from new.maps_url
     and old.storefront_linked is not distinct from new.storefront_linked then
    return null;
  end if;
  insert into public.google_connection_events (store_id, from_status, to_status, path, maps_url, storefront_linked, actor_type, actor_id)
  values (new.store_id, case when tg_op = 'UPDATE' then old.status end, new.status, new.path, new.maps_url,
          new.storefront_linked, new.updated_by_type, new.updated_by_id);
  return null;
end;
$$;

revoke all on function public.log_google_connection_change() from public, anon, authenticated;

drop trigger if exists google_business_connections_log on public.google_business_connections;
create trigger google_business_connections_log
  after insert or update on public.google_business_connections
  for each row execute function public.log_google_connection_change();

-- ── Admin log ───────────────────────────────────────────────────────────────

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
  'rider_approved', 'rider_rejected', 'rider_suspended', 'rider_reinstated', 'rider_payout_recorded',
  'platform_coupon_created', 'platform_coupon_changed', 'referral_rejected',
  'google_settings_changed'
));
