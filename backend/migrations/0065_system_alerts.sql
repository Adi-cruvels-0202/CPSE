-- 0065_system_alerts.sql
-- Monitoring alerts (spec §4.4): tell admins when a background job, a delivery
-- partner or a voucher provider keeps failing.
--
--   1. service_health: how many times in a row each thing has failed. One row
--      per thing, only while it has failed at least once. A success clears it.
--      A partner is counted per operation (quote, book, …), so working status
--      checks cannot hide quotes that always fail.
--   2. system_alerts: opened once a thing fails p_threshold times in a row;
--      at most one open alert per thing (partial unique index). It closes by
--      itself on the next success ('recovered'), or an admin closes it.
--   3. record_service_result(): the one writer of both, under the thing's row
--      lock, so two app instances never open the same alert twice.
--
-- Nothing here changes a job, an order, a delivery or any money.
-- Re-runnable.

set lock_timeout = '5s';

create table if not exists public.service_health (
  kind                 text not null,
  subject              text not null,
  operation            text not null default '',
  consecutive_failures integer not null default 0,
  first_failed_at      timestamptz,
  last_failed_at       timestamptz,
  last_error           text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),

  primary key (kind, subject, operation),
  constraint service_health_kind check (kind in ('job', 'delivery_partner', 'voucher_provider')),
  constraint service_health_subject_len check (char_length(subject) between 1 and 80),
  constraint service_health_operation_len check (char_length(operation) <= 40),
  constraint service_health_failures check (consecutive_failures >= 0),
  constraint service_health_error_len check (last_error is null or char_length(last_error) <= 500)
);

drop trigger if exists service_health_set_updated_at on public.service_health;
create trigger service_health_set_updated_at before update on public.service_health
  for each row execute function public.set_updated_at();

create table if not exists public.system_alerts (
  id              uuid primary key default gen_random_uuid(),
  kind            text not null,
  subject         text not null,
  operation       text not null default '',
  failures        integer not null,
  last_error      text,
  first_failed_at timestamptz not null,
  last_failed_at  timestamptz not null,
  acknowledged_at timestamptz,
  acknowledged_by uuid references public.platform_admins (id) on delete set null,
  resolved_at     timestamptz,
  resolution      text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),

  constraint system_alerts_kind check (kind in ('job', 'delivery_partner', 'voucher_provider')),
  constraint system_alerts_failures check (failures > 0),
  constraint system_alerts_error_len check (last_error is null or char_length(last_error) <= 500),
  constraint system_alerts_resolution check (resolution is null or resolution in ('recovered', 'closed')),
  constraint system_alerts_resolved check ((resolved_at is null) = (resolution is null))
);

-- One open alert per thing, whatever happens at the same moment.
create unique index if not exists system_alerts_one_open
  on public.system_alerts (kind, subject, operation) where resolved_at is null;
create index if not exists system_alerts_created_idx on public.system_alerts (created_at desc);
create index if not exists system_alerts_acknowledged_by_idx on public.system_alerts (acknowledged_by);

drop trigger if exists system_alerts_set_updated_at on public.system_alerts;
create trigger system_alerts_set_updated_at before update on public.system_alerts
  for each row execute function public.set_updated_at();

-- Written only by the server (RLS on, no policies).
alter table public.service_health enable row level security;
alter table public.system_alerts enable row level security;

-- ── One result ──────────────────────────────────────────────────────────────
-- Returns { opened, alert_id }: opened is true for exactly one caller, the one
-- that should tell the admins.
create or replace function public.record_service_result(
  p_kind text, p_subject text, p_operation text, p_ok boolean, p_error text, p_threshold integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_op     text := coalesce(p_operation, '');
  v_error  text := left(coalesce(nullif(btrim(p_error), ''), 'No reason given.'), 500);
  v_health public.service_health%rowtype;
  v_alert  uuid;
begin
  if p_ok then
    -- The usual case writes nothing: there is no row, or it is already at 0.
    update public.service_health
       set consecutive_failures = 0, first_failed_at = null
     where kind = p_kind and subject = p_subject and operation = v_op and consecutive_failures > 0;
    if found then
      update public.system_alerts set resolved_at = now(), resolution = 'recovered'
       where kind = p_kind and subject = p_subject and operation = v_op and resolved_at is null;
    end if;
    return jsonb_build_object('opened', false, 'alert_id', null);
  end if;

  insert into public.service_health as h (kind, subject, operation, consecutive_failures, first_failed_at, last_failed_at, last_error)
  values (p_kind, p_subject, v_op, 1, now(), now(), v_error)
  on conflict (kind, subject, operation) do update
     set consecutive_failures = h.consecutive_failures + 1,
         first_failed_at = coalesce(h.first_failed_at, now()),
         last_failed_at = now(),
         last_error = excluded.last_error
  returning * into v_health;

  update public.system_alerts
     set failures = v_health.consecutive_failures, last_failed_at = v_health.last_failed_at, last_error = v_health.last_error
   where kind = p_kind and subject = p_subject and operation = v_op and resolved_at is null
  returning id into v_alert;
  if v_alert is not null then
    return jsonb_build_object('opened', false, 'alert_id', v_alert);
  end if;

  if v_health.consecutive_failures < greatest(coalesce(p_threshold, 3), 1) then
    return jsonb_build_object('opened', false, 'alert_id', null);
  end if;

  insert into public.system_alerts (kind, subject, operation, failures, last_error, first_failed_at, last_failed_at)
  values (p_kind, p_subject, v_op, v_health.consecutive_failures, v_health.last_error, v_health.first_failed_at, v_health.last_failed_at)
  returning id into v_alert;
  return jsonb_build_object('opened', true, 'alert_id', v_alert);
end;
$$;

revoke all on function public.record_service_result(text, text, text, boolean, text, integer) from public, anon, authenticated;
grant execute on function public.record_service_result(text, text, text, boolean, text, integer) to service_role;

-- ── An admin closes one ─────────────────────────────────────────────────────
-- Also starts the count again, so it opens again only after new failures.
-- False when it was already closed.
create or replace function public.close_system_alert(p_alert_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_alert public.system_alerts%rowtype;
begin
  select * into v_alert from public.system_alerts where id = p_alert_id;
  if not found then
    raise exception 'ALERT_NOT_FOUND' using errcode = 'P0002';
  end if;
  -- Same lock order as record_service_result: the count first, then the alert.
  update public.service_health set consecutive_failures = 0, first_failed_at = null
   where kind = v_alert.kind and subject = v_alert.subject and operation = v_alert.operation
     and exists (select 1 from public.system_alerts where id = p_alert_id and resolved_at is null);
  update public.system_alerts set resolved_at = now(), resolution = 'closed'
   where id = p_alert_id and resolved_at is null;
  return found;
end;
$$;

revoke all on function public.close_system_alert(uuid) from public, anon, authenticated;
grant execute on function public.close_system_alert(uuid) to service_role;

-- ── Admin log ───────────────────────────────────────────────────────────────
-- Adds this file's values to whatever the lists hold now, instead of writing
-- the lists out again, so it keeps the values of any migration applied before
-- it, whatever its number. A LATER migration that writes the full list out must
-- include system_alert_acknowledged, system_alert_closed and (target type)
-- system_alert, or use this same block.
do $$
declare
  v_check  record;
  v_values text[];
begin
  for v_check in
    select * from (values
      ('admin_actions_action', 'action', array['system_alert_acknowledged', 'system_alert_closed']),
      ('admin_actions_target_type', 'target_type', array['system_alert'])
    ) as t(name, col, added)
  loop
    select array_agg(distinct m[1]) into v_values
      from pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([^'']+)''', 'g') m
     where c.conname = v_check.name and c.conrelid = 'public.admin_actions'::regclass;
    if v_values is null then
      raise exception 'Constraint % is missing; apply the earlier migrations first.', v_check.name;
    end if;
    if not v_values @> v_check.added then
      select array_agg(distinct v) into v_values from unnest(v_values || v_check.added) v;
      execute format('alter table public.admin_actions drop constraint %I', v_check.name);
      execute format('alter table public.admin_actions add constraint %I check (%I in (%s))', v_check.name, v_check.col,
        (select string_agg(quote_literal(v), ', ' order by v) from unnest(v_values) v));
    end if;
  end loop;
end $$;

-- The job-health check looks for runs that started long ago and never ended.
create index if not exists job_runs_running_idx on public.job_runs (started_at) where status = 'running';

reset lock_timeout;
