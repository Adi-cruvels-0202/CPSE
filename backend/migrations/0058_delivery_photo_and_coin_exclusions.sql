-- 0058_delivery_photo_and_coin_exclusions.sql
--
-- 1. Proof-of-delivery photo (spec §1.4 "Proof of delivery where required").
--    A CPSE rider can take a photo at the door before entering the customer's
--    code. Admins decide whether the photo is required (off by default). The
--    photo lives in the private 'kyc' storage bucket (0039), under
--    deliveries/<request id>/, and is only ever read through short-lived
--    signed URLs. Partner deliveries (Rapido, Uber Direct) carry no photo here.
--
-- 2. Items that can't be paid for with CPSE coins (spec §3.5 "Product/category
--    exclusions"). Each shop's categories and products are its own, so the
--    shop marks them: a product is excluded when it, or its category, is.
--    Checkout then caps coins on the allowed items only. Both default to false,
--    so nothing changes until a shop switches one on.
--
-- Idempotent.

-- ── 1. Proof-of-delivery photo ──────────────────────────────────────────────

alter table public.delivery_settings add column if not exists proof_photo_required boolean not null default false;

alter table public.delivery_requests add column if not exists proof_photo_path   text;
alter table public.delivery_requests add column if not exists proof_photo_mime   text;
alter table public.delivery_requests add column if not exists proof_photo_bytes  integer;
alter table public.delivery_requests add column if not exists proof_photo_sha256 text;
alter table public.delivery_requests add column if not exists proof_photo_at     timestamptz;

do $$
begin
  -- Every existing row has no photo, so this holds for them all.
  if not exists (select 1 from pg_constraint where conname = 'delivery_requests_proof_photo'
                   and conrelid = 'public.delivery_requests'::regclass) then
    alter table public.delivery_requests add constraint delivery_requests_proof_photo check (
      (proof_photo_path is null and proof_photo_at is null and proof_photo_mime is null
        and proof_photo_bytes is null and proof_photo_sha256 is null)
      or (proof_photo_path is not null and proof_photo_at is not null and proof_photo_mime = 'image/webp'
        and proof_photo_bytes > 0 and proof_photo_sha256 ~ '^[0-9a-f]{64}$'
        -- Each photo sits in its own delivery's folder.
        and proof_photo_path like 'deliveries/' || id::text || '/%')
    );
  end if;
end $$;

-- A CPSE rider cannot finish a delivery without a photo while the setting is
-- on. Partner deliveries have no rider_id here and are not affected. The API
-- checks first and answers clearly; this is the backstop.
-- security definer: delivery_settings has row-level security, so a caller
-- without the service role would otherwise see no settings row and let it pass.
create or replace function public.require_delivery_proof_photo()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'delivered' and old.status is distinct from 'delivered'
     and new.rider_id is not null and new.proof_photo_path is null
     and exists (select 1 from public.delivery_settings where id and proof_photo_required) then
    raise exception 'A photo is required to finish this delivery.' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke all on function public.require_delivery_proof_photo() from public, anon, authenticated;

drop trigger if exists delivery_requests_require_proof_photo on public.delivery_requests;
create trigger delivery_requests_require_proof_photo
  before update of status on public.delivery_requests
  for each row execute function public.require_delivery_proof_photo();

-- Once a delivery is finished its photo is evidence: it cannot be swapped,
-- cleared or re-pointed afterwards.
create or replace function public.freeze_delivery_proof_photo()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.status in ('delivered', 'cancelled', 'failed') and (
       new.proof_photo_path is distinct from old.proof_photo_path
    or new.proof_photo_mime is distinct from old.proof_photo_mime
    or new.proof_photo_bytes is distinct from old.proof_photo_bytes
    or new.proof_photo_sha256 is distinct from old.proof_photo_sha256
    or new.proof_photo_at is distinct from old.proof_photo_at) then
    raise exception 'The photo of a finished delivery cannot be changed.' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke all on function public.freeze_delivery_proof_photo() from public, anon, authenticated;

drop trigger if exists delivery_requests_freeze_proof_photo on public.delivery_requests;
create trigger delivery_requests_freeze_proof_photo
  before update of proof_photo_path, proof_photo_mime, proof_photo_bytes, proof_photo_sha256, proof_photo_at on public.delivery_requests
  for each row execute function public.freeze_delivery_proof_photo();

-- ── 2. Items that can't be paid for with coins ──────────────────────────────

-- Adding a not-null column with a constant default does not rewrite the table.
alter table public.categories add column if not exists coins_excluded boolean not null default false;
alter table public.products   add column if not exists coins_excluded boolean not null default false;
-- No new index: checkout reads these by primary key (the cart's product and
-- category ids). After applying, Supabase reloads its API schema on its own;
-- if the new columns are not seen, run: notify pgrst, 'reload schema';
