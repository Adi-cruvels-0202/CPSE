-- 0063 — coin rules per city.
--
-- reward_settings (0050, 0052) holds one set of coin rules for the whole
-- platform. A city can now override part of it. The city is the shop's city
-- (stores.city, trimmed and lower-cased, the same key coin campaigns use in
-- 0060), so an order follows the rules of the city its shop is in.
--
-- What a city may override (null = use the platform setting):
--   earning:   earning_enabled, earn_coins_per_100, min_order_paise_to_earn,
--              max_coins_per_order  (base coins on a completed order)
--   spending:  redemption_enabled, max_redeem_percent, min_order_paise_to_redeem,
--              max_redeem_coins_per_order, max_redeem_paise_per_order
--
-- What stays platform-wide, on purpose:
--   * is_active (the programme's master switch) and coin_value_paise: a coin is
--     worth the same everywhere, because one wallet is spent in any city.
--   * pending and expiry days, excluded shop types, first-order and milestone
--     bonuses, referrals and vouchers: they belong to the customer, not the shop.
--   * Coin campaigns keep their own city lists (0060). A campaign that
--     multiplies base coins multiplies what the city's rules gave.
--
-- Spending limits are applied by the server when it prices checkout
-- (rewards.service.js); only earning runs in the database, so
-- earn_platform_coins (0050) is restated here with the city overlay.
-- Nothing else in it changes.
--
-- Re-runnable.

create table if not exists public.reward_city_rules (
  id                          uuid primary key default gen_random_uuid(),
  -- lower(btrim(stores.city)), e.g. 'chennai'.
  city                        text not null,
  earning_enabled             boolean,
  earn_coins_per_100          integer,
  min_order_paise_to_earn     integer,
  max_coins_per_order         integer,
  redemption_enabled          boolean,
  max_redeem_percent          integer,
  min_order_paise_to_redeem   integer,
  max_redeem_coins_per_order  integer,
  max_redeem_paise_per_order  integer,
  updated_by                  uuid references public.platform_admins (id) on delete set null,
  created_at                  timestamptz not null default now(),
  updated_at                  timestamptz not null default now(),
  constraint reward_city_rules_city check (city = lower(btrim(city)) and char_length(city) between 1 and 100),
  constraint reward_city_rules_earn check (earn_coins_per_100 is null or earn_coins_per_100 between 0 and 1000),
  constraint reward_city_rules_min_earn check (min_order_paise_to_earn is null or min_order_paise_to_earn between 0 and 100000000),
  constraint reward_city_rules_max_earn check (max_coins_per_order is null or max_coins_per_order between 1 and 1000000),
  constraint reward_city_rules_redeem_percent check (max_redeem_percent is null or max_redeem_percent between 0 and 100),
  constraint reward_city_rules_min_redeem check (min_order_paise_to_redeem is null or min_order_paise_to_redeem between 0 and 100000000),
  constraint reward_city_rules_max_redeem_coins check (max_redeem_coins_per_order is null or max_redeem_coins_per_order between 1 and 1000000),
  constraint reward_city_rules_max_redeem_paise check (max_redeem_paise_per_order is null or max_redeem_paise_per_order between 1 and 100000000)
);

create unique index if not exists reward_city_rules_city_key on public.reward_city_rules (city);
create index if not exists reward_city_rules_updated_by_idx on public.reward_city_rules (updated_by);

drop trigger if exists reward_city_rules_set_updated_at on public.reward_city_rules;
create trigger reward_city_rules_set_updated_at before update on public.reward_city_rules
  for each row execute function public.set_updated_at();

alter table public.reward_city_rules enable row level security;
revoke all on table public.reward_city_rules from anon, authenticated;

-- ── Earning, with the city's overrides ──────────────────────────────────────
-- As 0050, plus: the shop's city rule (if any) replaces the four earning
-- settings for the base coins. Bonuses are unchanged.
create or replace function public.earn_platform_coins()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rules     public.reward_settings%rowtype;
  v_city_rule public.reward_city_rules%rowtype;
  v_category  text;
  v_city      text;
  v_earn_on   boolean := true;
  v_eligible  integer;
  v_coins     integer;
  v_completed integer;
  v_avail_at  timestamptz;
  v_expires   timestamptz;
  v_total     integer := 0;
begin
  select * into v_rules from public.reward_settings where id;
  if not found or not v_rules.is_active then
    return null;
  end if;

  select shop_category::text, lower(btrim(city)) into v_category, v_city from public.stores where id = new.store_id;
  if v_category is not null and v_category = any (v_rules.excluded_shop_categories) then
    return null;
  end if;

  if v_city is not null then
    select * into v_city_rule from public.reward_city_rules where city = v_city;
    if found then
      v_earn_on := coalesce(v_city_rule.earning_enabled, true);
      v_rules.earn_coins_per_100 := coalesce(v_city_rule.earn_coins_per_100, v_rules.earn_coins_per_100);
      v_rules.min_order_paise_to_earn := coalesce(v_city_rule.min_order_paise_to_earn, v_rules.min_order_paise_to_earn);
      v_rules.max_coins_per_order := coalesce(v_city_rule.max_coins_per_order, v_rules.max_coins_per_order);
    end if;
  end if;

  v_avail_at := now() + make_interval(days => v_rules.pending_days);
  v_expires := case when v_rules.expiry_days is null then null else v_avail_at + make_interval(days => v_rules.expiry_days) end;

  v_eligible := greatest(new.subtotal_paise - new.discount_paise, 0);
  if v_earn_on and v_eligible >= v_rules.min_order_paise_to_earn then
    v_coins := (v_eligible / 10000) * v_rules.earn_coins_per_100;
    if v_rules.max_coins_per_order is not null then v_coins := least(v_coins, v_rules.max_coins_per_order); end if;
    if v_coins > 0 then
      perform public.post_reward_entry(new.customer_id, 'earn', v_coins, 'Earned on order ' || new.order_number,
        'earn:' || new.id, new.id, new.store_id, v_eligible, null, v_avail_at, v_expires);
      v_total := v_total + v_coins;
    end if;
  end if;

  select count(*) into v_completed from public.orders where customer_id = new.customer_id and status = 'completed';

  if v_rules.first_order_bonus > 0 and v_completed = 1 then
    perform public.post_reward_entry(new.customer_id, 'bonus', v_rules.first_order_bonus, 'First order bonus',
      'bonus:first_order:' || new.customer_id, new.id, new.store_id, null, null, v_avail_at, v_expires);
    v_total := v_total + v_rules.first_order_bonus;
  end if;

  if v_rules.milestone_orders is not null and v_completed = v_rules.milestone_orders then
    perform public.post_reward_entry(new.customer_id, 'bonus', v_rules.milestone_bonus,
      'Bonus for ' || v_rules.milestone_orders || ' completed orders',
      'bonus:milestone:' || v_rules.milestone_orders || ':' || new.customer_id, new.id, new.store_id, null, null, v_avail_at, v_expires);
    v_total := v_total + v_rules.milestone_bonus;
  end if;

  if v_total > 0 then
    insert into public.notifications (customer_id, type, title, body, payload)
    values (new.customer_id, 'loyalty_updated',
      'You earned ' || v_total || ' CPSE coins',
      case when v_rules.pending_days > 0
        then 'From order ' || new.order_number || '. They can be used from ' || to_char(v_avail_at, 'DD Mon') || '.'
        else 'From order ' || new.order_number || '.' end,
      jsonb_build_object('kind', 'platform_coins', 'order_id', new.id, 'order_number', new.order_number, 'coins', v_total));
  end if;
  return null;
end;
$$;

revoke all on function public.earn_platform_coins() from public, anon, authenticated;
