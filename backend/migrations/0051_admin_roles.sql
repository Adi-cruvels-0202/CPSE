-- 0051 — admin roles and permissions.
--
-- Delivery Network & Rewards spec, 3.4 "Role-based access control" and 2.8
-- "Every manual adjustment must be auditable and permission-controlled".
-- Migration 0046 made every admin able to do everything; this brings roles
-- back, with the permissions themselves defined in the API
-- (src/lib/adminPermissions.js) and checked on every admin request.
--
--   super_admin  everything, including managing admins
--   operations   stores, verification, support, delivery and riders
--   finance      rewards rules and adjustments, vouchers, reconciliation
--   support      accounts, support, read-only elsewhere
--
-- Existing admins become super admins, so nobody loses access. Idempotent.

alter table public.platform_admins add column if not exists role text not null default 'super_admin';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'platform_admins_role') then
    alter table public.platform_admins add constraint platform_admins_role
      check (role in ('super_admin', 'operations', 'finance', 'support'));
  end if;
end $$;
