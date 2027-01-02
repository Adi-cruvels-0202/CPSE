# New Commerce Phase — Gap Analysis Against `main`

> Source spec: *"new dev phase commerce.pdf"*: Delivery Network, **Google Maps Merchant Integration** and Rewards Ecosystem.
> Compared with `main` at `4398842` (PR #45 merged, migrations through `0055`) on 9 December 2026.
> Companion to [`docs/implementation/DELIVERY_AND_REWARDS_PLAN.md`](../implementation/DELIVERY_AND_REWARDS_PLAN.md), the approved Phase 0 plan for the earlier version of this spec. Its §13 records what was built.

## 1. Summary

The new PDF is the earlier *Delivery Network & Rewards* spec with **one new section, Google Business Profile / Google Maps (§2)**. Because of that section, the sections are renumbered: rewards moves from §2 to §3 and shared requirements from §3 to §4.

Most of the delivery and rewards work is already on `main`:

- **Delivery:** orchestrator, CPSE riders, the `/rider` app, offers and reassignment, OTPs, tracking, partner webhooks, reconciliation, and admin screens for delivery and riders. Rapido and Uber Direct run on mock partners for now.
- **Rewards:** coin wallet and ledger, earning, return window, expiry, refund reversal, coins at single-shop and multi-shop checkout, funding records, brand vouchers (on a mock Hubble), platform coupons and referrals.
- **Admin roles and permissions:** super admin, operations, finance and support.

The remaining work splits into three groups:

1. **Google Maps merchant integration (§2): Phase 1 built** on `feature/google-maps-phase1` (migrations `0056`, `0057`; see §3.6). Phases 2 and 3 wait on Google access. See §3 below.
2. **Items from the earlier plan that are still open:** campaigns with budgets, proof-of-delivery photos, rider incentives, reports, reconciliation and analytics. See §4.
3. **Go-live dependencies:** a real payment gateway, partner access, and migrating the live database. See §5.

Backend tests on `main` had **6 failures**, including one real CSV import bug; they are fixed on `fix/backend-test-failures` (§6).

---

## 2. Spec coverage by section

✅ built · ⚠️ partly built · ❌ not built · ⏳ waiting on a partner

### §1 Delivery network & fulfilment

| Spec item | Status | Evidence / gap |
|---|---|---|
| Own fleet as first-class provider; provider-independent orchestrator | ✅ | `backend/src/modules/delivery/`, migration `0054_delivery_network.sql` |
| Merchant requests delivery; no duplicate bookings | ✅ | "Request CPSE delivery"; one open request per order (partial unique index) |
| Auto-assign, timed offers, reassignment, manual assign by admin | ✅ | `delivery_assignments`, `accept_delivery_offer`, `delivery-reconciliation` job |
| Quote and choose by rule (own fleet first / cheapest / fastest) | ✅ | `delivery_settings.selection`, `delivery_quotes` |
| Common status model; delivery moves the order via `transitionOrder` | ✅ | picked up → `out_for_delivery`, delivered → `completed` |
| Pickup and drop OTPs | ✅ | Locks after 5 wrong attempts |
| Proof of delivery (photo) | ✅ | `0058`: photo at the door, optional requirement, private short-lived links |
| Rider registration, KYC, approval, rider app | ✅ | `/rider` and `/v2/rider`; Admin → Riders |
| Max active deliveries per rider, configurable | ✅ | `0059`: `delivery_settings.max_active_deliveries` (1–5, default 1), enforced in offers, admin assign and `accept_delivery_offer` |
| Rider earnings: base, distance, cancellation | ✅ | `delivery_settings.rider_*_paise`, `rider_earnings` |
| Rider earnings: extra incentives, peak-hour incentives | ✅ | `0059`: peak-hour and daily-target bonus rules (zone, days, dates, pause); paid by `post_rider_earnings()` once per delivery / per day; rider sees *Bonuses today*; admins correct pay with signed adjustment lines; a repair job fills in missed pay |
| Payout cycle | ✅ | Weekly statements (Monday–Sunday, India time) in Admin → Riders → Weekly pay, and in the rider app; "mark paid" settles exactly the amount shown through `record_rider_payout()` (`0068`). Money is still sent by hand: no payout provider yet |
| Delivery zones, providers, priorities, pricing | ✅ | Admin → Delivery (rules, partners, zones) |
| Reports: cancellations and failures; performance by provider **and region** | ✅ | Admin → Delivery → Reports (`feature/delivery-reports`): date range (India dates, ≤ 92 days), partner and zone filters; figures by partner, zone and day; failure and cancellation reasons and who stopped them; CSV without customer details. No migration |
| Rapido adapter | ⏳ | `providers/rapido.provider.js` uses placeholder paths; `RAPIDO_MODE=live` after API access |
| Uber Direct adapter | ⏳ | `providers/uber.provider.js` follows Uber's published docs (quote → booking with `quote_id`, addresses, statuses, signed webhooks); to test with the sandbox keys and the webhook signing key |
| Uber onboarding questions (spec §1.6) | ⏳ | Business task |

### §2 Google Business Profile / Google Maps: **new in this spec**

| Spec item | Status | Gap |
|---|---|---|
| Permanent storefront URL `/store/<slug>` | ✅ | Phase 1: old slugs are kept in `store_slug_history` (`0056`), still open the shop, and can't be taken by another shop; V2 moves the address bar to the current slug |
| Storefront content (name, logo, address, hours, catalogue, availability, prices, delivery/pickup, ordering) | ✅ | Existing shop page |
| Storefront: payment options and support details | ✅ | "Ways to pay" and "Need help? Ask the shop" (phone, email) on `/v2/store/<slug>`, from the shop's own settings |
| "Connect your shop to Google Maps" onboarding step | ✅ | Phase 1: prompt on V2 store settings, guided checklist |
| Option A (not listed) and Option B (already listed) flows | ✅ | Phase 1: guided, merchant-reported; no Google API calls |
| Merchant dashboard Google section | ✅ | V2 *Store → Google Maps* tab |
| OAuth, encrypted token storage, refresh, disconnect/revoke | ❌ | No OAuth code or encryption helper exists |
| Verification and sync tracking, sync jobs, errors | ❌ | |
| Reviews, replies, photos, posts, performance | ❌ | Phase 3, and only if Google grants access |
| Admin: connected, waiting, unverified, sync failures, quota, kill switch | ⚠️ | Phase 1: status list, counts, stalled filter and on/off switch (V2 *Admin → Google Maps*); sync failures and quota are Phase 2 |

### §3 Rewards, coins and Hubble

| Spec item | Status | Evidence / gap |
|---|---|---|
| Coin wallet (available / pending / reserved / expired / totals) and history | ✅ | `0050_platform_rewards.sql`, `/coins` |
| Earning rules, return window, expiry, no coins for cancelled orders, refund reversal, no duplicates | ✅ | `reward_settings`, ledger triggers, jobs |
| Coin redemption at checkout (single and multi-shop), limits, merchant opt-out, funding split | ✅ | `0052_coin_redemption.sql` |
| Product/category exclusions for redemption | ✅ | `0058`: shops mark a category or product "No CPSE coins" |
| Hubble catalogue, issuance, reconciliation, voucher wallet | ⏳ | Works on the mock provider (`0053_vouchers.sql`); `hubble.provider.js` follows docs.myhubble.money/api — to test on Hubble staging (`HUBBLE_BASE_URL`) |
| Paying cash for part of a voucher | ❌ | Vouchers are coins-only today; the spec's "customer pays the rest" needs a real payment gateway |
| Platform coupons, stacking with coins, referrals | ✅ | `0055_platform_coupons_and_referrals.sql` |
| Seasonal, category and festival campaigns with **budgets** | ✅ | Coin campaigns (`0060`): double/N× and bonus coins, dates, shop types, cities, minimum order, per-customer limit, coin budget. Coupon campaigns (`0061`, `feature/discount-campaigns`): coupons under one rupee budget, checked under a lock as each use is recorded; cancelled orders give it back |
| Double-coins and region-specific campaigns; merchant-sponsored campaigns | ✅ | `0060`: CPSE campaigns by shop type and city; shops run their own, paid by the shop, after CPSE approves each one (value recorded per grant; collected from shops in Admin → Finance, `0064`) |
| Rewards admin: rules, wallets, manual adjust (permission-controlled), suspend | ✅ | Admin → Rewards |
| Coin rules per region | ✅ | `0063` (`feature/coin-rules-by-city`): a city (the shop's city) can override base earning and checkout spending limits; Admin → Rewards → Rules by city. Coin value, expiry, bonuses and vouchers stay platform-wide |
| Hubble admin: brands, sync, orders, ask provider | ✅ | Admin → Rewards → Brand vouchers |
| Reward analytics, voucher revenue and cost monitoring | ✅ | `0067` (`feature/reward-analytics`): Admin → Rewards → Analytics for any India date range up to 92 days: coins earned, bonus, campaign, used at shops and for vouchers, expired, refunded; coupon use; by city, shop type and day; every coin and coupon campaign with its budget used and left. Totals only, no customer details. Voucher cost vs value is in Admin → Finance (A1) |

### §4 Shared platform

| Spec item | Status | Gap |
|---|---|---|
| Role-based access | ✅ | `0051_admin_roles.sql`, `requirePermission` |
| Merchant isolation, audit log, rate limiting, webhook signatures, idempotency | ✅ | Existing patterns used by the new modules |
| OAuth token protection | ❌ | Needed for Google (§3.3 below) |
| **Financial reconciliation module** (spec §4.3) | ✅ | Admin → Finance (`feature/finance-reconciliation`, no migration): who funded discounts, discount funding by shop with CSV, vouchers, rider pay vs payouts, delivery fees vs costs, online vs cash vs khata and refunds. Read-only and not a settlement statement; recording settlements with shops and the voucher provider's cost are not built |
| Monitoring and error reporting | ⚠️ | Logs and `job_runs` only; no alerts |
| Merchant app: delivery preferences | ✅ | Store setup → Pickup & delivery: ask each time, always request CPSE delivery (asked for when preparing starts), or the shop delivers (`0068`). Each order can still go either way |

---

## 3. Plan: Google Maps merchant integration

### 3.1 Scope by phase (as the spec asks)

**Phase 1: guided flow, no Google API calls**
- Permanent storefront URL: keep a slug history and redirect old slugs.
- Onboarding step *Connect your shop to Google Maps* after shop setup, and again from the merchant's shop settings:
  - **Not listed:** prefill shop details (name, address, coordinates, category, hours, phone) for the merchant to copy, link to Google's Business Profile creation, and show their storefront URL to paste as the website.
  - **Already listed:** the merchant pastes their Google Maps link or searches by name; we store the link and remind them to set the website to their storefront URL.
- The merchant marks progress (started → submitted for verification → verified → storefront link added). The platform records each change and never claims anything on the merchant's behalf.
- A Google section in the merchant dashboard: status, Maps link, storefront link, next step.
- Admin list: merchants by status, a filter for stalled connections, a switch to turn the feature on or off.

**Phase 2: OAuth and API, only after Google confirms our multi-merchant setup is eligible**
- Google Cloud project; the merchant signs in with their own Google account through OAuth.
- Store encrypted tokens, refresh them, and allow disconnect (revoke the grant and stop syncing).
- List the merchant's own locations, link one to the shop, read verification status, set the website URL to the storefront if allowed.
- Hourly sync job, error records, quota tracking in admin.

**Phase 3: if permissions allow:** hours updates, review monitoring and replies, photos and posts, performance metrics.

### 3.2 Database (next migration numbers)

`main` ends at `0055`, so new work starts at **`0056`**.

**`0056_storefront_slug_history.sql`** (Phase 1)
- `store_slug_history`: `store_id`, `slug citext unique`, `replaced_at`. Rows are written by a trigger when `stores.slug` changes. The public store lookup falls back to this table and returns the current slug.

**`0057_google_business.sql`** (Phase 1, with Phase 2 columns nullable)
- `google_business_connections`: one per store.
  - `status`: `not_started`, `in_progress`, `pending_verification`, `verified`, `linked`, `disconnected`, `error`.
  - `path`: `new_listing`, `existing_listing`.
  - `maps_url`, `google_location_id`, `storefront_link_status`.
  - `last_synced_at`, `last_error`.
  - `status_changed_by`: merchant / system / admin.
- `google_connection_events`: append-only history of status changes and authorisations (the spec's authorization history).
- Phase 2:
  - `google_oauth_credentials`: encrypted access and refresh tokens, scopes, expiry, Google account email. Service-role only, never returned by any API.
  - `google_sync_runs` and `google_sync_errors`.
- Phase 3: `google_reviews`, `google_business_metrics`.

### 3.3 Backend pieces

- `backend/src/modules/google/`: routes, service, schemas.
- `backend/src/lib/crypto.js` (Phase 2): AES-256-GCM encrypt/decrypt with a server key (`TOKEN_ENCRYPTION_KEY`) and key versioning for rotation.
- Google client wrapped behind a small interface, so tests use a mock (same idea as the payment, delivery and voucher providers).
- Jobs: `google-sync` (hourly), `google-token-refresh`.
- Admin permission: new `google.manage` (operations, super admin).

### 3.4 API (to be added to `backend/docs/API.md` as they ship)

| Method | Path | Phase |
|---|---|---|
| GET | `/stores/:slug` | **Changed:** resolve old slugs to the current one |
| GET | `/merchant/stores/:storeId/google` | 1 |
| PUT | `/merchant/stores/:storeId/google` | 1: choose path, save Maps link, update status |
| GET | `/merchant/stores/:storeId/google/oauth/start` | 2 |
| GET | `/google/oauth/callback` | 2 (state parameter bound to merchant and store) |
| GET | `/merchant/stores/:storeId/google/locations` | 2: the merchant's own locations |
| POST | `/merchant/stores/:storeId/google/link` | 2: link one location |
| POST | `/merchant/stores/:storeId/google/disconnect` | 2 |
| GET | `/admin/google/connections` | 1 |
| GET | `/admin/google/sync-errors` | 2 |
| PUT | `/admin/google/settings` | 1 |

### 3.5 Tests (spec §6, Google)

New merchant without a listing; merchant with a listing; listing owned by another account; incorrect or duplicate listing; OAuth denied; token expired; verification still pending; disconnect stops sync; storefront slug changed (old link still works); attempt to change a listing without authorisation is refused.

### 3.6 What Phase 1 built (`feature/google-maps-phase1`)

- **`0056_storefront_slug_history.sql`:** `store_slug_history` plus two triggers. One records the old slug when a shop renames; the other refuses a slug that another shop used before. The public lookups (`findActiveStoreBySlug`, `publishedStoreBySlug`) fall back to it and return the shop with its current slug.
- **`0057_google_business.sql`:** `google_business_settings` (off by default), `google_business_connections` (statuses `not_started`, `in_progress`, `pending_verification`, `verified`, `disconnected`; `verified` needs a Maps link), and the append-only `google_connection_events`, written by a trigger. The Phase 2 columns (`google_location_id`, `last_synced_at`, `last_error`) and the `linked` and `error` statuses were left out until Phase 2 needs them.
- **API:** `GET/PUT /merchant/stores/:storeId/google`, `GET /merchant/stores/:storeId/google/history`, `GET/PUT /admin/google/settings`, `GET /admin/google/connections`. Maps links must be on Google's own hosts.
- **Permissions:** `google.view` (operations, support) and `google.manage` (operations); super admin has both.
- **V2:** a merchant *Store → Google Maps* tab and a setup prompt; an admin *Google Maps* page; customer store pages opened by an old slug switch to the current one.
- **Tests:** `backend/tests/integration/google.test.js`.
- **Decision 2 (§7):** resolved as redirect history; the slug stays editable while the shop is unpublished.

---

## 4. Other remaining work

| Item | Spec | Suggested approach | Estimate |
|---|---|---|---|
| ~~Campaigns with budgets~~ | §3.8 | **Built**: coin campaigns (`0060`) and coupon campaigns (`0061`, `feature/discount-campaigns`). Collecting shop-funded coin value: **built** (`0064`, `feature/shop-campaign-collection`) | — |
| ~~Product/category exclusions for coin redemption~~ | §3.5 | **Built** (`0058`, `feature/delivery-photo-coin-limits`): shops mark a category or product "No CPSE coins"; checkout caps coins on the other items and spreads the coin discount only over them. Open: removing items from a packed order does not yet give back the coin share (see below) | — |
| ~~Proof-of-delivery photo~~ | §1.4 | **Built** (`0058`): CPSE riders photograph the parcel at the door (private storage, short-lived links for admin, shop and customer); admins can require it; a finished delivery's photo cannot be changed | — |
| ~~Coin share when a packed order shrinks~~ | §3.5 | **Built** (`0062`, `feature/coin-share-refund`): each line keeps its coin share; a line packed in part, not at all or substituted gives its share back as coins, off the order's discount | — |
| ~~Rider incentives and peak-hour pay; configurable max active deliveries~~ | §1.4 | **Built** (`0059`, `feature/rider-incentives`). The weekly payout cycle is built (`0068`); automatic transfers wait on a payout provider | — |
| ~~Delivery reports by zone/region and date range~~ | §1.8 | **Built** (`feature/delivery-reports`) | — |
| ~~Financial reconciliation screen~~ | §4.3 | **Built** (`feature/finance-reconciliation`): Admin → Finance, read-only. What shops owe for their own campaigns is recorded and collected (`0064`). Open: a full settlement with shops, and storing the voucher provider's cost | — |
| ~~Reward analytics and regional config~~ | Phase 3 | **Built**: reward analytics (`0067`, `feature/reward-analytics`) and coin rules per city (`0063`, `feature/coin-rules-by-city`) | — |
| ~~Monitoring alerts~~ | §4.4 | **Built** (`0065`, `feature/monitoring-alerts`) | — |

**Google Maps:** Phase 1 is about 4–5 days. Phase 2 is about 6–8 days after Google approval. Phase 3 is about 5–7 days, depending on permissions.

Estimates assume one developer who knows the codebase, including tests and V2 screens.

---

## 5. Go-live dependencies

| Dependency | Blocks | Status |
|---|---|---|
| **Live database**: apply `0049`–`0055` in order | Everything on `main` since PR #45 | Not verified |
| **Real payment gateway** | Real orders; voucher cash part; refunds | Razorpay is written (`payments/razorpay.provider.js`, `0066`) but **not tested against Razorpay**: it needs test keys. `mock` stays the default |
| Rapido API access | Rapido live mode | ⏳ Business |
| Uber Direct approval and city availability | Uber live mode | ⏳ Business |
| Hubble partner credentials and pricing | Hubble live mode | ⏳ Business |
| Google: Cloud project, Business Profile API access, multi-merchant eligibility | Google Phase 2 | ⏳ Business + tech |
| Payout provider (RazorpayX) | Paying shops their online-order money; automated rider payouts later | Shop payouts are written (`payouts/`, `0070`, Admin → Payouts and the shop's Payouts page) and settle at midnight. A ₹1 payout was accepted by RazorpayX in test mode; its webhook and real money are not tested. The default `mock` moves no money, and payouts start switched off. Commission is 0% for now, with 18% tax on it once it is charged. Open: shops' share of CPSE coupons on cash orders |
| Rider operations: insurance, safety, pay rates, pilot zones | Own-fleet launch | Operations |

---

## 6. Test failures found on `main` (fixed)

Backend tests on `main` at `3aa6dfd` had **6 failures** (2808 passed). All are fixed on branch `fix/backend-test-failures`; the full suite now passes (2812 tests, 68 files).

| Failing test | Cause | Fix |
|---|---|---|
| `tests/schema.test.js`: migrations numbered uniquely | Two migrations are numbered `0048` | The test allows exactly this known pair (decision D8) and still fails on any other duplicate. Files are not renamed, since a live database may already have them. |
| `tests/apiDocs.test.js`: documents every mounted route | `POST /stores/assistant` and `GET /cart/all` were missing from `backend/docs/API.md` | Documented |
| `tests/routeAudit.test.js` (3 tests) | `POST /stores/assistant` (home assistant) is public by design but was missing from the audit's public route list, so the audit expected 401/403 | Added to `PUBLIC_ROUTES` with its reason |
| `tests/integration/merchantOperations.test.js`: CSV import | **Real bug:** with Zod 4, `.default('')` skips the transform after it, so a CSV *without* a `track_inventory` column gave `''` instead of `null`. The import read that as "stock tracking off" and refused the product's opening stock. Missing `mrp`, `cost`, `weight_grams`, `quantity_on_hand` and active columns were also passed through as `''`. | `.prefault('')` in `merchantCatalogue/bulk.service.js`, so empty cells still become `null` |

The full `vitest run` with default parallelism is killed by the OS (exit 137, out of memory) on a 16 GB machine; `--no-file-parallelism` completes in about 5½ minutes.

## 7. Decisions needed

1. ~~**Google Phase 1 now?**~~ Built (§3.6).
2. ~~**Slug changes:**~~ Redirect history (§3.6).
3. ~~**Campaigns:**~~ Decided: CPSE and shops can fund them; coin budgets for coin campaigns, rupee budgets for discount campaigns (part 2).
4. **Vouchers with cash:** keep vouchers coins-only until a real gateway exists?
5. **Next priority among the remaining items in §4.**
