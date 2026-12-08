# CPSE — notes for Claude

CPSE is a neighbourhood commerce platform: customers order from local shops, shopkeepers run online orders and counter sales, platform admins verify and support. One Node/Express service serves the API and every frontend.

Read first when the task needs context:
- `CPSE_PROJECT_OVERVIEW.md` — product, current state, design decisions.
- `docs/new-phase/GAP_ANALYSIS.md` — plan for the delivery network, Google Maps and rewards phase.
- `backend/docs/API.md` — every route (a test enforces it, see below).

## Layout

| Path | What |
|---|---|
| `backend/src/modules/<area>/` | One folder per domain: `*.routes.js`, `*.controller.js`, `*.service.js`, `*.schemas.js` |
| `backend/src/lib/` | Shared helpers (`errors.js`, `pricing.js`, `supabase.js`, `frontendHost.js`, …) |
| `backend/src/middleware/` | `requireAuth`, `requireMerchant` + `requireStoreOwner`, `requireAdmin`, `validate`, rate limits |
| `backend/src/jobs/index.js` | Leased, idempotent background jobs |
| `backend/migrations/` | Numbered SQL, `0001`… applied in order by the project owner in Supabase |
| `backend/tests/` | Vitest; Supabase is mocked via `tests/helpers/supabaseMock.js` |
| `frontend-redesign-v2/` | V2 (React, TS, TanStack Router, Tailwind) served at `/v2` — **new UI work goes here** |
| `frontend/customer/`, `frontend/merchant/` | V1 apps at `/` and `/merchant`; maintain, don't extend |

## Commands

```bash
cd backend && npm run dev      # API + all frontends (Vite middleware)
cd backend && npm test         # backend tests — run after every backend change
cd frontend-redesign-v2 && npm run lint && npm test
```

## Hard rules

**Money**
- Money is **integer paise** everywhere: columns end in `_paise`, never floats, never rupees.
- The server prices everything. Never trust a total, price, discount or fee sent by a client; recompute it (`checkout.service.js` → `buildQuote`).
- Every balance (loyalty points, khata, inventory, future coins/earnings) is derived from an **append-only ledger**. Write the ledger row and the balance change in the **same database transaction**, through one locked writer function (pattern: `post_loyalty_points()` in `0042`). Never update a balance directly, never update or delete ledger rows — correct with a new row.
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
- Admin actions are recorded with `recordAdminAction()`.

**Migrations**
- Never edit a migration that may already be applied. Add the next number (`0049_…`).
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

Follow the payment provider pattern (`payments/provider.js`): one interface, one module per provider, a registry, and a loud failure for an unknown provider. Core order code must never import a specific provider. The only payment provider today is `mock` — don't describe mock success as real payment.

## Workflow

- Work on a feature branch, never `main`. Commit only when asked.
- For a new feature or anything touching money, orders, checkout or migrations: plan first, then build.
- Before calling work done, run the relevant tests and, where they apply, these agents:
  - `migration-reviewer` — any new or changed SQL in `backend/migrations/`.
  - `money-auditor` — any change to pricing, checkout, orders, payments, refunds, loyalty/coins, coupons, khata, delivery fees or earnings.
- Say plainly what was and wasn't verified (tests vs live database vs real device).
