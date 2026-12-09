-- 0056_storefront_slug_history.sql
-- A shop's link stays permanent (spec "Commerce Platform – New Feature", §2.4).
--
-- A published shop cannot change its slug (MERCHANT_RULES S-5), but a merchant
-- can unpublish, rename the link and publish again. Every old link — printed QR
-- codes, shared messages, a Google Business Profile website field — then had
-- nowhere to go. Now:
--   - when stores.slug changes, the old slug is kept here, pointing at the shop;
--   - the public store lookup falls back to this table, so an old link still
--     opens the shop (the API returns the current slug for clients to redirect);
--   - no other shop can take a slug that still points at someone else's shop;
--   - a shop may go back to one of its own old slugs.
--
-- Deleting a shop deletes its history too (on delete cascade): its current and
-- old slugs become free again. That is deliberate — a deleted shop has nowhere
-- to send its links, and the merchant's data is gone with it.
--
-- Idempotent.

create table if not exists public.store_slug_history (
  slug        citext primary key,
  store_id    uuid not null references public.stores (id) on delete cascade,
  replaced_at timestamptz not null default now(),
  constraint store_slug_history_format check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
);

create index if not exists store_slug_history_store_id_idx on public.store_slug_history (store_id);
alter table public.store_slug_history enable row level security;

-- Before a shop takes a slug: refuse one that still leads to another shop.
-- Raised as unique_violation, the same answer as a slug another shop has now,
-- so the API's existing "link taken" handling covers it.
create or replace function public.guard_store_slug()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- One slug at a time: a rename away from x and another shop taking x must not
  -- both pass this check before either commits.
  perform pg_advisory_xact_lock(hashtext('store_slug:' || new.slug::text));
  if exists (select 1 from public.store_slug_history where slug = new.slug and store_id <> new.id) then
    raise exception 'The store link "%" is taken.', new.slug using errcode = 'unique_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists stores_guard_slug on public.stores;
create trigger stores_guard_slug
  before insert or update of slug on public.stores
  for each row execute function public.guard_store_slug();

-- After a shop's slug changes: keep the old one, and drop the new one from the
-- history if the shop is going back to it.
create or replace function public.record_store_slug_change()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtext('store_slug:' || old.slug::text));
  delete from public.store_slug_history where slug = new.slug and store_id = new.id;
  insert into public.store_slug_history (slug, store_id) values (old.slug, new.id)
  on conflict (slug) do nothing;
  return null;
end;
$$;

drop trigger if exists stores_record_slug_change on public.stores;
create trigger stores_record_slug_change
  after update of slug on public.stores
  for each row
  when (old.slug is distinct from new.slug)
  execute function public.record_store_slug_change();
