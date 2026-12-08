# CPSE — notes for Claude

CPSE is a neighbourhood commerce platform: customers order from local shops, shopkeepers run online orders and counter sales, platform admins verify and support. One Node/Express service serves the API and every frontend.

Read first when the task needs context:
- `CPSE_PROJECT_OVERVIEW.md` — product, current state, design decisions.
- `docs/implementation/DELIVERY_AND_REWARDS_PLAN.md` — delivery network, riders, coins, vouchers, coupons, admin roles: decisions and what was built (§13).
- `docs/new-phase/GAP_ANALYSIS.md` — what the new-phase spec still needs (Google Maps integration and the open items).
- `backend/docs/API.md` — every route (a test enforces it, see below).

## Layout

| Path | What |
|---|---|
| `backend/src/modules/<area>/` | One folder per domain: `*.routes.js`, `*.controller.js`, `*.service.js`, `*.schemas.js` |
| `backend/src/lib/` | Shared helpers (`errors.js`, `pricing.js`, `supabase.js`, `frontendHost.js`, …) |
| `backend/src/middleware/` | `requireAuth`, `requireMerchant` + `requireStoreOwner`, `requireAdmin`, `validate`, rate limits |
| `backend/src/jobs/index.js` | Leased, idempotent background jobs |
| `backend/migrations/` | Numbered SQL, `0001`… applied in order by the project owner in Supabase |
| `backend/tests/` | Vitest; unit tests mock Supabase (`tests/helpers/supabaseMock.js`), `tests/integration/` runs against real Postgres (`tests/helpers/pgSupabase.js`) |
| `frontend-redesign-v2/` | V2 (React, TS, TanStack Router, Tailwind) served at `/v2` — **new UI work goes here** |
| `frontend/customer/`, `frontend/merchant/` | V1 apps at `/` and `/merchant` (the merchant build also serves `/admin` and `/rider`); maintain, don't extend |

## Commands

```bash
cd backend && npm run dev      # API + all frontends (Vite middleware)
cd backend && npm test         # backend tests — run after every backend change
                               # if the OS kills it (out of memory): npx vitest run --no-file-parallelism
cd frontend-redesign-v2 && npm run lint && npm test
```

## Hard rules

**Money**
- Money is **integer paise** everywhere: columns end in `_paise`, never floats, never rupees.
- The server prices everything. Never trust a total, price, discount or fee sent by a client; recompute it (`checkout.service.js` → `buildQuote`).
- Every balance (shop loyalty points, CPSE coins, khata, inventory, rider earnings) is derived from an **append-only ledger**. Write the ledger row and the balance change in the **same database transaction**, through one locked writer function (patterns: `post_loyalty_points()` in `0042`, `post_reward_entry()` in `0050`). Never update a balance directly, never update or delete ledger rows — correct with a new row.
- Anything that books, charges, credits or issues takes an **idempotency key** and is protected by a unique constraint, not by a read-then-write check in Node.
- Keep different money in different columns: customer fee, provider cost, rider earning, platform fee, merchant-funded vs platform-funded discount.

**Orders**
- `transitionOrder()` in `orders/order.service.js` is the **only writer of `orders.status`**. Legal moves live in `orders/order.state.js`.
- Orders keep snapshots (items, prices, address, store) — never rewrite history from current data.
- Multi-shop checkout: one parent payment, separate child orders per shop. Never mix one shop's lines into another shop's order.

**Security and isolation**
- Merchant routes go through `requireMerchant` + `requireStoreOwner`. Another merchant's store and a missing store both return the same 404.
- Customer data is scoped to the signed-in customer; same 404 rule.
- Validate every param, query and body with Zod (`validate` middleware).
- Secrets only in env on the server. Never in frontend code, logs, commits or docs. Provider credentials and OAuth tokens never reach a browser or app.
- Webhooks: verify the signature over the raw body, dedupe by event id, use `webhookLimiter`.
- Admin routes check a permission (`requirePermission`, roles from `0051`); admin actions are recorded with `recordAdminAction()`.

**Migrations**
- Never edit a migration that may already be applied. Add the next number (`main` ends at `0055`, so the next is `0056_…`). Two files share `0048`; don't add more duplicates.
- Make them re-runnable (`if not exists`, `drop trigger if exists`, `do $$ … exception when duplicate_object`).
- Add constraints for invariants (checks, partial unique indexes), indexes for every foreign key and hot query, `set_updated_at` triggers, and `revoke`/`grant` on new functions (service role only).
- New constraints on existing tables: think about existing rows (`not valid` + backfill).

**API**
- Every route must be documented in `backend/docs/API.md` — `tests/apiDocs.test.js` fails otherwise.
- Use the error helpers in `lib/errors.js` and the response envelope in `lib/response.js`.

**Frontend**
- V2 routes, links and logins stay under `/v2`; don't send V2 users to V1 URLs.
- Keep the CPSE palette and visual identity; mobile first; respect reduced motion.

## External integrations

Follow the provider pattern used by payments (`payments/provider.js`), delivery (`delivery/providers/`) and vouchers (`vouchers/providers/`): one interface, one module per provider, a registry, a mock for development, and a loud failure for an unknown provider. Core order code must never import a specific provider. The only payment provider today is `mock`, and Rapido, Uber Direct and Hubble run on mocks until partner access — don't describe mock success as real payment, delivery or issuance.

## Workflow

- Work on a feature branch, never `main`. Commit only when asked.
- For a new feature or anything touching money, orders, checkout or migrations: plan first, then build.
- Before calling work done, run the relevant tests and, where they apply, these agents:
  - `migration-reviewer` — any new or changed SQL in `backend/migrations/`.
  - `money-auditor` — any change to pricing, checkout, orders, payments, refunds, loyalty/coins, coupons, khata, delivery fees or earnings.
- Say plainly what was and wasn't verified (tests vs live database vs real device).
