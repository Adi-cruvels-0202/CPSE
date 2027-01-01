-- 0064 — collecting what shops owe for their own coin campaigns.
--
-- A shop's coin campaign (0060) gives customers coins that the shop pays for:
-- each grant records its value (coins × the coin value then). Until now that
-- was only shown. This records what CPSE has collected, written off, paid
-- back or corrected, so every shop has a balance. Money is recorded, not
-- moved: a collection is money the shop already paid CPSE outside the app.
--
-- The balance is worked out from the append-only records each time, in time
-- order (nothing is copied):
--
--   grant         + value given (reward_campaign_grants, funded_by_store_id)
--   refund        − value refunds took back (reversal ledger rows pointing at the
--                   grant's entry, at the grant's coin value, never more than it)
--   collected     − money the shop paid CPSE
--   waived        − an amount CPSE let go
--   credit_paid   + money CPSE paid back to a shop in credit
--   correction    + undoes part of an earlier collected / waived row (a typo, a
--                   bounced payment); − undoes part of a credit_paid row
--
-- A write-off can never become money owed to the shop: whenever the balance
-- goes below zero (a refund, a correction), it first uses up what is still
-- written off (that write-off is no longer needed). Only money actually
-- collected becomes a credit. A credit comes off the shop's next charges, or is paid back
-- (credit_paid).
--
-- Only refunds give value back. Campaign coins that later expire unspent, or
-- that an admin removes, stay charged: the shop paid to give them.
--
-- record_shop_campaign_settlement() is the only writer. It locks the shop row,
-- works out the balance in the same transaction and refuses more than it
-- allows. An idempotency key (unique) makes a repeated request return the
-- first row, and a key reused with different details is refused. A reference
-- is used once per shop. Rows are never changed or deleted.
--
-- Re-runnable.
--
-- Not linked to shop payouts (0070): a collection recorded here is money the
-- shop paid outside the app. Taking the same amount out of a payout with a
-- payable adjustment as well would collect it twice.

-- New references to stores and the admin_actions swap take locks on busy
-- tables: give up rather than queue their writers.
set lock_timeout = '5s';

-- ── Settlements ─────────────────────────────────────────────────────────────
create table if not exists public.shop_campaign_settlements (
  id                    uuid primary key default gen_random_uuid(),
  store_id              uuid not null references public.stores (id) on delete restrict,
  kind                  text not null,
  amount_paise          integer not null,
  -- A correction: the row it undoes part of (same shop).
  corrects_id           uuid references public.shop_campaign_settlements (id) on delete restrict,
  -- The balance just before this row (above zero owed, below zero a credit): what was seen.
  owed_before_paise     integer not null,
  reference             text,
  note                  text,
  idempotency_key       text not null,
  -- The admin who recorded it. No foreign key: the row can never change, so a
  -- removed admin must not need to clear it (as reward_ledger.created_by_id).
  recorded_by           uuid,
  created_at            timestamptz not null default now(),
  constraint shop_campaign_settlements_kind check (kind in ('collected', 'waived', 'credit_paid', 'correction')),
  constraint shop_campaign_settlements_amount check (amount_paise between 1 and 1000000000),
  constraint shop_campaign_settlements_corrects check ((kind = 'correction') = (corrects_id is not null)),
  constraint shop_campaign_settlements_within check (
    (kind in ('collected', 'waived') and amount_paise <= owed_before_paise)
    or (kind = 'credit_paid' and amount_paise <= -owed_before_paise)
    or kind = 'correction'
  ),
  constraint shop_campaign_settlements_reference check (reference is null or char_length(reference) between 1 and 100),
  constraint shop_campaign_settlements_reference_needed check (kind not in ('collected', 'credit_paid') or reference is not null),
  constraint shop_campaign_settlements_note check (note is null or char_length(note) between 1 and 300),
  constraint shop_campaign_settlements_note_needed check (kind not in ('waived', 'correction') or note is not null),
  constraint shop_campaign_settlements_key check (char_length(idempotency_key) between 8 and 100)
);

create unique index if not exists shop_campaign_settlements_key_idx on public.shop_campaign_settlements (idempotency_key);
create unique index if not exists shop_campaign_settlements_reference_idx
  on public.shop_campaign_settlements (store_id, reference) where reference is not null;
create index if not exists shop_campaign_settlements_store_idx on public.shop_campaign_settlements (store_id, created_at);
create index if not exists shop_campaign_settlements_corrects_idx on public.shop_campaign_settlements (corrects_id);
create index if not exists shop_campaign_settlements_recorded_by_idx on public.shop_campaign_settlements (recorded_by);

-- Written only by the server (RLS on, no policies).
alter table public.shop_campaign_settlements enable row level security;
revoke all on table public.shop_campaign_settlements from anon, authenticated;

create or replace function public.reject_shop_campaign_settlement_change()
returns trigger
language plpgsql
as $$
begin
  raise exception 'shop_campaign_settlements is append-only: record a new row instead' using errcode = 'P0001';
end;
$$;

drop trigger if exists shop_campaign_settlements_append_only on public.shop_campaign_settlements;
create trigger shop_campaign_settlements_append_only before update or delete on public.shop_campaign_settlements
  for each row execute function public.reject_shop_campaign_settlement_change();

-- ── Balances ────────────────────────────────────────────────────────────────
-- Every shop with paid-for campaign coins or a settlement (or just p_store_id),
-- folded in time order as the header describes. After every event, a balance
-- below zero first uses up write-offs still standing (newest first), so no
-- order of events turns a write-off into a credit. Each write-off row keeps
-- what is still standing of it (open_waivers: { "<row id>": paise }), so a
-- correction gives back only that row's standing part.
--
-- The columns reconcile exactly:
--   owed = charged − refunded − collected − waived + credit_paid
--          + corrected_collected + corrected_waived − corrected_credit_paid + waiver_released
drop function if exists public.shop_campaign_balances(uuid);
create or replace function public.shop_campaign_balances(p_store_id uuid default null)
returns table (
  store_id uuid, charged_paise bigint, refunded_paise bigint, collected_paise bigint, waived_paise bigint,
  credit_paid_paise bigint, corrected_collected_paise bigint, corrected_waived_paise bigint,
  corrected_credit_paid_paise bigint, waiver_released_paise bigint, waived_open_paise bigint,
  owed_paise bigint, open_waivers jsonb, grants bigint, last_grant_at timestamptz, last_settlement_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  e         record;
  v_store   uuid := null;
  v_target  text;
  v_ids     uuid[];
  v_open    bigint[];
  v_i       integer;
  v_take    bigint;
  v_need    bigint;
begin
  for e in
    with grants as (
      select g.id, g.funded_by_store_id as store_id, g.ledger_entry_id, g.coins, g.coin_value_paise, g.value_paise, g.created_at
        from public.reward_campaign_grants g
       where g.funded_by_store_id is not null
         and (p_store_id is null or g.funded_by_store_id = p_store_id)
    ), reversals as (
      -- Each reversal row's coins, never more than the grant has left.
      select gr.store_id, r.created_at, r.id,
             (least(r.coins, greatest(gr.coins - coalesce(sum(r.coins) over (
                partition by gr.id order by r.created_at, r.id rows between unbounded preceding and 1 preceding), 0), 0))
              )::bigint * gr.coin_value_paise as value
        from grants gr
        join public.reward_ledger r on r.reference_entry_id = gr.ledger_entry_id and r.kind = 'reversal'
    )
    select * from (
      select store_id, created_at, 1 as ord, id, 'grant'::text as kind, value_paise::bigint as amount, null::uuid as corrects_id from grants
      union all
      select store_id, created_at, 2, id, 'refund', value, null from reversals where value > 0
      union all
      select s.store_id, s.created_at, 3, s.id, s.kind, s.amount_paise::bigint, s.corrects_id
        from public.shop_campaign_settlements s
       where p_store_id is null or s.store_id = p_store_id
    ) ev
    order by store_id, created_at, ord, id
  loop
    if v_store is distinct from e.store_id then
      if v_store is not null then
        open_waivers := coalesce((select jsonb_object_agg(i.id, i.amt) from unnest(v_ids, v_open) as i(id, amt) where i.amt > 0), '{}'::jsonb);
        return next;
      end if;
      v_store := e.store_id;
      store_id := e.store_id;
      charged_paise := 0; refunded_paise := 0; collected_paise := 0; waived_paise := 0; credit_paid_paise := 0;
      corrected_collected_paise := 0; corrected_waived_paise := 0; corrected_credit_paid_paise := 0;
      waiver_released_paise := 0; waived_open_paise := 0; owed_paise := 0;
      grants := 0; last_grant_at := null; last_settlement_at := null;
      v_ids := '{}'; v_open := '{}';
    end if;

    if e.kind = 'grant' then
      charged_paise := charged_paise + e.amount;
      owed_paise := owed_paise + e.amount;
      grants := grants + 1;
      last_grant_at := e.created_at;
    elsif e.kind = 'refund' then
      refunded_paise := refunded_paise + e.amount;
      owed_paise := owed_paise - e.amount;
    else
      last_settlement_at := e.created_at;
      if e.kind = 'collected' then
        collected_paise := collected_paise + e.amount;
        owed_paise := owed_paise - e.amount;
      elsif e.kind = 'waived' then
        waived_paise := waived_paise + e.amount;
        owed_paise := owed_paise - e.amount;
        v_ids := v_ids || e.id;
        v_open := v_open || e.amount;
        waived_open_paise := waived_open_paise + e.amount;
      elsif e.kind = 'credit_paid' then
        credit_paid_paise := credit_paid_paise + e.amount;
        owed_paise := owed_paise + e.amount;
      elsif e.kind = 'correction' then
        select s.kind into v_target from public.shop_campaign_settlements s where s.id = e.corrects_id;
        if v_target = 'collected' then
          corrected_collected_paise := corrected_collected_paise + e.amount;
          owed_paise := owed_paise + e.amount;
        elsif v_target = 'credit_paid' then
          corrected_credit_paid_paise := corrected_credit_paid_paise + e.amount;
          owed_paise := owed_paise - e.amount;
        elsif v_target = 'waived' then
          -- Only what still stands of that write-off comes back.
          v_i := array_position(v_ids, e.corrects_id);
          v_take := least(coalesce(v_open[v_i], 0), e.amount);
          if v_take > 0 then
            v_open[v_i] := v_open[v_i] - v_take;
            waived_open_paise := waived_open_paise - v_take;
            corrected_waived_paise := corrected_waived_paise + v_take;
            owed_paise := owed_paise + v_take;
          end if;
        end if;
      end if;
    end if;

    -- Below zero with write-offs standing: they are no longer needed, newest first.
    if owed_paise < 0 and waived_open_paise > 0 then
      v_need := -owed_paise;
      v_i := coalesce(array_length(v_ids, 1), 0);
      while v_need > 0 and v_i > 0 loop
        v_take := least(v_open[v_i], v_need);
        if v_take > 0 then
          v_open[v_i] := v_open[v_i] - v_take;
          v_need := v_need - v_take;
          waived_open_paise := waived_open_paise - v_take;
          waiver_released_paise := waiver_released_paise + v_take;
          owed_paise := owed_paise + v_take;
        end if;
        v_i := v_i - 1;
      end loop;
    end if;
  end loop;
  if v_store is not null then
    open_waivers := coalesce((select jsonb_object_agg(i.id, i.amt) from unnest(v_ids, v_open) as i(id, amt) where i.amt > 0), '{}'::jsonb);
    return next;
  end if;
end;
$$;

revoke all on function public.shop_campaign_balances(uuid) from public, anon, authenticated;
grant execute on function public.shop_campaign_balances(uuid) to service_role;

-- ── The only writer ─────────────────────────────────────────────────────────
--   kind collected | waived    amount ≤ what is owed now
--        credit_paid           amount ≤ the shop's credit now
--        correction            p_corrects_id: a collected, waived or credit_paid
--                              row of this shop; amount ≤ what is left of it
--   -> <new settlement id> | replay:<id> (same key, same details: nothing written)
--      | not_found | key_reused | duplicate_reference | nothing_owed | too_much
--      | no_credit | bad_correction | nothing_open (a write-off refunds already used up)
create or replace function public.record_shop_campaign_settlement(
  p_store_id uuid, p_kind text, p_amount_paise integer, p_reference text, p_note text,
  p_idempotency_key text, p_recorded_by uuid, p_corrects_id uuid default null
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing public.shop_campaign_settlements%rowtype;
  v_target   public.shop_campaign_settlements%rowtype;
  v_owed     bigint;
  v_left     bigint;
  v_id       uuid;
begin
  -- no key update: one writer per shop at a time, without blocking the orders,
  -- grants and refunds that point at the shop. A refund landing just after can
  -- still leave a small credit, which the balance shows.
  perform 1 from public.stores where id = p_store_id for no key update;
  if not found then return 'not_found'; end if;

  select * into v_existing from public.shop_campaign_settlements where idempotency_key = p_idempotency_key;
  if found then
    if v_existing.store_id = p_store_id and v_existing.kind = p_kind and v_existing.amount_paise = p_amount_paise
       and v_existing.reference is not distinct from p_reference and v_existing.note is not distinct from p_note
       and v_existing.corrects_id is not distinct from p_corrects_id then
      return 'replay:' || v_existing.id::text;
    end if;
    return 'key_reused';
  end if;

  if p_reference is not null and exists (
    select 1 from public.shop_campaign_settlements where store_id = p_store_id and reference = p_reference
  ) then
    return 'duplicate_reference';
  end if;

  select b.owed_paise into v_owed from public.shop_campaign_balances(p_store_id) b;
  v_owed := coalesce(v_owed, 0);

  if p_kind in ('collected', 'waived') then
    if v_owed <= 0 then return 'nothing_owed'; end if;
    if p_amount_paise > v_owed then return 'too_much'; end if;
  elsif p_kind = 'credit_paid' then
    if v_owed >= 0 then return 'no_credit'; end if;
    if p_amount_paise > -v_owed then return 'too_much'; end if;
  elsif p_kind = 'correction' then
    select * into v_target from public.shop_campaign_settlements where id = p_corrects_id;
    if not found or v_target.store_id <> p_store_id or v_target.kind = 'correction' then
      return 'bad_correction';
    end if;
    if v_target.kind = 'waived' then
      -- Only what still stands of the write-off (refunds may have used it up).
      select coalesce((b.open_waivers ->> p_corrects_id::text)::bigint, 0) into v_left
        from public.shop_campaign_balances(p_store_id) b;
      v_left := coalesce(v_left, 0);
      if v_left <= 0 then return 'nothing_open'; end if;
    else
      select v_target.amount_paise - coalesce(sum(amount_paise), 0) into v_left
        from public.shop_campaign_settlements where corrects_id = p_corrects_id;
    end if;
    if p_amount_paise > v_left then return 'too_much'; end if;
  else
    return 'bad_correction';
  end if;

  insert into public.shop_campaign_settlements
    (store_id, kind, amount_paise, corrects_id, owed_before_paise, reference, note, idempotency_key, recorded_by, created_at)
  values (p_store_id, p_kind, p_amount_paise, p_corrects_id, v_owed::integer, p_reference, p_note, p_idempotency_key, p_recorded_by,
          -- The time of the write, not of the transaction start: settlements fold in lock order.
          clock_timestamp())
  returning id into v_id;
  return v_id::text;
exception
  -- The same key for another shop at the same moment (that shop's lock does not cover this one).
  when unique_violation then
    if exists (select 1 from public.shop_campaign_settlements where idempotency_key = p_idempotency_key) then
      return 'key_reused';
    end if;
    return 'duplicate_reference';
end;
$$;

drop function if exists public.record_shop_campaign_settlement(uuid, text, integer, text, text, text, uuid);
revoke all on function public.record_shop_campaign_settlement(uuid, text, integer, text, text, text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.record_shop_campaign_settlement(uuid, text, integer, text, text, text, uuid, uuid) to service_role;

-- ── Admin log ───────────────────────────────────────────────────────────────
-- Adds to whatever the list holds now (the 0065 way), so it keeps every value a
-- migration applied before it added, whatever its number.
do $$
declare
  v_values text[];
begin
  select array_agg(distinct m[1]) into v_values
    from pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([^'']+)''', 'g') m
   where c.conname = 'admin_actions_action' and c.conrelid = 'public.admin_actions'::regclass;
  if v_values is null then
    raise exception 'Constraint admin_actions_action is missing; apply the earlier migrations first.';
  end if;
  if not v_values @> array['shop_campaign_collected', 'shop_campaign_waived', 'shop_campaign_credit_paid', 'shop_campaign_corrected'] then
    select array_agg(distinct v) into v_values from unnest(v_values || array['shop_campaign_collected', 'shop_campaign_waived', 'shop_campaign_credit_paid', 'shop_campaign_corrected']) v;
    alter table public.admin_actions drop constraint admin_actions_action;
    execute format('alter table public.admin_actions add constraint admin_actions_action check (action in (%s))',
      (select string_agg(quote_literal(v), ', ' order by v) from unnest(v_values) v));
  end if;
end $$;

reset lock_timeout;
