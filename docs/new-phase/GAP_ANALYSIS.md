# New Commerce Phase — Technical Gap Analysis (Phase 0)

> Response to *"new dev phase commerce.pdf"* (Delivery Network, Google Maps Merchant Integration & Rewards Ecosystem).
> Written against branch `multi-store-cart-checkout` at `deec7c9`, migrations `0001`–`0048`, on 8 December 2026.
> Status: **draft for technical review**. Nothing in this document has been built yet.

## 1. Summary

CPSE already has most of the *patterns* the new phase needs: a provider adapter for payments, signed webhooks, idempotent order creation, an append-only points ledger with a locked single writer, leased background jobs, a private document bucket, an admin action log and a public storefront at `/store/:slug`. The new phase mostly **reuses these patterns for new domains** rather than rewriting existing code.

The real gaps are:

1. **Delivery does not exist as a domain.** Today "delivery" is a flag on the shop, a flat fee and a status (`out_for_delivery`) that the merchant sets by hand. There are no riders, delivery bookings, zones, quotes or tracking.
2. **Loyalty is per shop, not platform-wide.** `loyalty_*` tables (migration `0042`) are keyed by `(store_id, customer_id)`. The PDF's coin wallet is one wallet per customer across all shops, owned by the platform, with reservations and expiry. That is a new system next to the existing one.
3. **Coupons are shop-only.** `coupons.store_id` is `NOT NULL`. Platform coupons, category exclusions, funding source and stacking rules are missing.
4. **No Google integration, no OAuth token storage and no encryption helper.**
5. **Admin has a single role** (migration `0046` removed roles). The PDF needs role-based, permission-controlled actions such as manual coin adjustments.
6. **Only a mock payment provider exists.** Paid voucher redemption and rider payouts need a real gateway and payout rail.
7. **Shop slugs can be changed by the merchant**, so the storefront URL is not yet "permanent" — a problem once it is written into a Google listing.

External partner approvals (Rapido, Uber, Google, Hubble) block only the adapters. Everything in Phase 1 can be built now.

---

## 2. What exists and will be reused

| Need in the PDF | Already in CPSE | Where | Reuse plan |
|---|---|---|---|
| Provider adapters (delivery, vouchers) | Payment provider interface (`initiate`, `verify`, `handleWebhook`, `methods`) with a registry and a loud failure on unknown provider | `backend/src/modules/payments/provider.js` | Copy the pattern for `delivery/providers/*` and `vouchers/providers/*` |
| Webhook signature checking | Payment webhook keeps the raw body for signature checks; `webhookLimiter` | `backend/src/app.js:90`, `payments/payment.routes.js`, `middleware/rateLimit.js` | Generalise to `POST /api/v1/webhooks/:provider` |
| Idempotency | `Idempotency-Key` on order creation and counter sales; `create_order` re-checks everything under row locks | `orders/order.service.js`, `migrations/0020`, `0033` | Same header and unique-key approach for delivery bookings and voucher orders |
| Ledger with a single locked writer | `loyalty_ledger` (immutable rows, trigger rejects update/delete), `post_loyalty_points()` locks the account and refuses negative balances, unique index stops double earn per order | `migrations/0042_loyalty_coupons_offers.sql` | Model `reward_ledger` and `post_reward_coins()` on this exactly |
| Earn on completion / reverse on cancel | `settle_order_benefits()` trigger on order status | `migrations/0042` (~line 680) | Add coin settlement in the same trigger style |
| Refunds | Refund records opened by trigger when a paid order ends | `migrations/0038_refunds.sql`, `refunds/refund.service.js` | Hook coin reversal to refund creation |
| Order state machine, single status writer | `transitionOrder()` is the only writer of `orders.status`, with history and notifications | `orders/order.state.js`, `orders/order.service.js:679` | Delivery events drive order status *through* `transitionOrder()` |
| Server-side quote | `buildQuote()` prices offers, coupon and points and lists every blocker | `checkout/checkout.service.js:73` | Add coins and platform coupons here; `create_order` re-checks |
| Multi-shop checkout | `checkout_groups`, parent payment with per-shop allocations | `migrations/0048_multi_store_checkout.sql` | Coin discount must be allocated across child orders the same way |
| Background jobs | Leased jobs (`acquire_job_lease`), `job_runs` log, idempotent runs, retry with backoff | `backend/src/jobs/index.js`, `migrations/0043` | Delivery reconciliation, coin expiry, Google sync, Hubble reconciliation |
| KYC documents | Private storage bucket and upload helper for shop verification | `lib/documentUpload.js`, `migrations/0039` | Rider KYC and vehicle documents |
| Admin audit | Append-only `admin_actions` and `recordAdminAction()` | `migrations/0045`, `admin/adminLog.js` | All admin delivery, reward and Google actions |
| Notifications | In-app notifications, delivery attempts table, outbound channel stub | `notifications/*`, `lib/channels.js` | New notification types for delivery and rewards |
| Distance | `distanceKm()` (haversine) | `lib/offers.js:34` | Zone checks and rider matching (first version) |
| Storefront | `/store/:slug` in V1 and V2 (`store.$slug.index.tsx`), unique citext slug, `publicPath` returned to merchant | `migrations/0004`, `merchantStores/merchantStore.service.js:70` | Becomes the Google-linked storefront after the gaps in §3.2 |
| Merchant role pattern | `merchants` 1:1 with `auth.users`, `requireMerchant`, store ownership checks | `migrations/0024`, `middleware/requireMerchant.js` | Same pattern for riders (`delivery_partners`, `requireRider`) |

---

## 3. Gaps by feature

### 3.1 Delivery network

**Current state**

- `stores.delivery_enabled`, `delivery_fee_paise` (flat), `free_delivery_threshold_paise`, `delivery_radius_km`.
- `delivery_radius_km` is saved but **never enforced** in checkout. No code reads it outside the merchant store service.
- Store and address `latitude`/`longitude` are **nullable**; nothing geocodes an address.
- Order flow for delivery: `preparing → out_for_delivery → completed`, each step set by the merchant. There is no "ready for dispatch" step for delivery orders (`ready_for_pickup` is pickup-only).

**Missing**

| Area | Gap |
|---|---|
| Domain model | Providers, zones, requests, quotes, bookings, status history, webhook events |
| Orchestrator | Provider interface, selection rules, fallback, no parallel bookings |
| Own fleet | Rider accounts, KYC, approval, availability, location, allocation, reassignment, capacity |
| Rider app | No rider role or UI at all |
| OTP / proof of delivery | Nothing |
| Earnings | Rider earning rules, earnings ledger, payout cycles — kept apart from customer delivery fee |
| Pricing | Zone-based customer charges and platform fee; today it is one flat fee per shop |
| Tracking | Customer tracking view; no live location; no push channel (polling is fine for v1) |
| Admin | Provider on/off, priorities, zones, rider list, assignment, reports |
| Coordinates | Mandatory store coordinates for delivery shops; address geocoding |

**Design decisions to confirm**

1. **Order status vs delivery status.** Recommendation: *do not* add new values to the `order_status` enum. Keep a separate `delivery_status` on the delivery request (the PDF's REQUESTED…FAILED). The orchestrator moves the order through `transitionOrder()`: `PICKED_UP → out_for_delivery`, `DELIVERED → completed`. A delivery `FAILED`/`CANCELLED` does **not** cancel the order automatically; it goes back to the merchant/admin queue.
2. **"Ready for pickup by rider".** Recommendation: a new merchant action *Request delivery* on a `preparing` delivery order. It creates the delivery request; the order stays `preparing` until pickup.
3. **Merchant's own staff.** Treated as a provider (`merchant_self`) so tracking stays uniform. The merchant uses the existing manual transitions.
4. **Who sets the customer delivery fee** when the platform delivers: the shop's flat fee (today) or an admin zone tariff? Needed before checkout changes.

### 3.2 Google Business Profile and storefront

**Current state**

- Storefront `/store/:slug` exists in V1 and V2 with catalogue, hours, product availability, pricing, pickup/delivery and ordering.
- Merchant can **change the slug** (`merchantStore.schemas.js:87`); the old URL then 404s.
- No Google code, OAuth flow, token storage, encryption helper or sync jobs.

**Missing**

| Area | Gap |
|---|---|
| Permanent URL | Slug history table and a redirect from old slugs (or lock the slug once a Google listing is linked) |
| Storefront content | Check that support/contact details and accepted payment options are shown; add if missing |
| Onboarding step | "Connect your shop to Google Maps" with *not listed* / *already listed* paths |
| OAuth | Google OAuth (merchant authorises their own Google account), callback, refresh, revoke |
| Secrets | Encrypted token storage — needs a server-side key (`TOKEN_ENCRYPTION_KEY`) and an AES-GCM helper |
| Listing link | Store the Google location ID, verification state, Maps URL, storefront-link state |
| Sync | Background job, error records, last-sync time |
| Merchant dashboard | Google section in merchant shop settings |
| Admin | Connection list, waiting/unverified, sync failures, kill switch |

**Phase 1 scope (as the PDF says):** a guided flow only. CPSE stores what the merchant tells us plus status, and links them out to Google to create/claim the listing. No API calls until Google confirms that our multi-merchant model is eligible.

### 3.3 Rewards, coupons and Hubble

**Current state**

- Per-shop loyalty: `loyalty_programs` (one per store), `loyalty_accounts (store_id, customer_id)`, `loyalty_rewards`, immutable `loyalty_ledger`, `post_loyalty_points()`, earn on completion, reverse on cancel.
- Shop coupons: `coupons` (store-scoped), `coupon_redemptions`, audiences (new / returning / loyal / followers / birthday), `stackable_with_loyalty`.
- Checkout already accepts `couponCode` and `redeemPoints` and re-checks them in `create_order`.

**Missing**

| Area | Gap |
|---|---|
| Platform coin wallet | One wallet per customer, across shops; available / pending / reserved / expired / lifetime totals |
| Coin ledger | Entry types: earn, redeem, reserve, release, expire, refund reversal, admin adjust, campaign bonus; with a reference to the original entry |
| Reservations | Coins held during voucher purchase; released on failure; never deducted before issuance |
| Earning rules | Platform rules (per ₹100, first order, Nth order, referral, campaign), exclusions, expiry |
| Partial refunds | Reverse coins in proportion to the refunded amount |
| Redemption at checkout | `redeemCoins` in the quote; merchant participation; min order, max discount, max coins, category exclusions |
| Funding | Record who funds each discount (merchant vs platform) per order — needed for settlement |
| Grouped checkout | Split the coin discount across child orders, like payment allocations |
| Platform coupons | `coupons.store_id` nullable + scope; category rules; funding source; stacking rules shown in the quote |
| Campaigns | Budgets, eligibility, dates, regions, usage limits |
| Hubble | Adapter, catalogue cache, voucher orders, issuance, webhooks, reconciliation, customer voucher wallet |
| Fraud controls | Suspend a wallet's redemptions; permission-controlled manual adjustments |
| Admin RBAC | Roles were removed in `0046`; manual coin credit/debit "must be permission-controlled" |

**Design decision to confirm:** keep the existing per-shop loyalty points as a *merchant* feature and add platform coins next to it, or replace shop points with coins? Recommendation: **keep both** for now. They are funded by different parties, and existing merchant data and screens depend on shop points. Checkout shows them as two separate lines, with a stacking rule.

### 3.4 Shared platform

| Requirement | Status | Gap |
|---|---|---|
| Role-based access | Customer, merchant, single admin | Add rider role; add admin permissions (at least `superadmin`, `ops`, `finance`, `support`) |
| Merchant data isolation | Done via `requireStoreOwner` and service-role queries scoped by store | Apply to new delivery and reward endpoints |
| Secret storage | Env vars only | Encryption helper for per-merchant OAuth tokens |
| Webhook auth | Payments only | Generic webhook router, per-provider verification, `delivery_webhook_events` / `voucher_webhook_events` dedupe tables |
| Idempotency | Orders, sales | Delivery bookings, voucher orders, coin postings |
| Audit | `admin_actions` | Extend `target_type` values |
| Rate limiting | Global, auth, write, webhook | Add rider location update limiter |
| Retry / reconciliation | Jobs framework | New jobs (see §4) |
| Monitoring | Logger, `job_runs` | Provider error dashboard in admin |
| No credentials in apps | Followed today | Keep: all adapters server-side only |

---

## 4. Proposed database changes

New migrations, in order. Table names follow existing snake_case; all money in integer paise.

### `0049_delivery_core.sql` (Phase 1)

- `delivery_providers` — `code` (`own_fleet`, `merchant_self`, `rapido`, `uber_direct`), `is_enabled`, `priority`, `config jsonb` (non-secret only).
- `delivery_zones` — name, city, polygon or centre + radius, customer fee rules, platform fee, active providers.
- `delivery_requests` — `order_id` (unique while active), `store_id`, `zone_id`, pickup/drop snapshots with coordinates, `status`, `selected_provider`, `idempotency_key` unique, customer fee, provider cost, timestamps.
- `delivery_quotes` — `request_id`, `provider`, price, ETA, `expires_at`, `raw jsonb`.
- `delivery_bookings` — `request_id`, `provider`, `provider_ref` unique per provider, status, cost, tracking URL, rider info snapshot.
- `delivery_status_history` — append-only, `from_status`, `to_status`, `source` (rider / webhook / admin / reconcile), `raw jsonb`.
- `delivery_webhook_events` — `provider`, `event_id` unique, payload, processed flag.
- Constraint: at most one *active* booking per request (partial unique index on non-terminal status) — this is the duplicate-booking guard.
- `stores`: require `latitude`/`longitude` when `delivery_enabled` (check constraint added as `NOT VALID`, then backfill).

### `0050_rider_fleet.sql` (Phase 1)

- `delivery_partners` — 1:1 with `auth.users`, profile, vehicle, `status` (`pending`, `approved`, `suspended`), `max_active_deliveries`, zone links.
- `delivery_partner_documents` — KYC/vehicle docs in the private bucket.
- `delivery_partner_payout_accounts` — tokenised/masked only; never raw account numbers in plain columns.
- `rider_availability` — online flag, last location, last seen.
- `rider_assignments` — offer → accept/reject/timeout history, for reassignment.
- `delivery_otps` — hashed pickup/drop OTPs with attempts and expiry.
- `delivery_proofs` — photo/signature references.
- `rider_earning_rules`, `rider_earnings` (ledger), `delivery_payouts`.

### `0051_storefront_and_google.sql` (Phase 1)

- `store_slug_history` — old slug → store, for permanent redirects.
- `google_business_connections` — store, status (`not_started`, `authorising`, `linked`, `pending_verification`, `verified`, `disconnected`, `error`), Google location ID, Maps URL, storefront-link state, last sync.
- `google_oauth_credentials` — encrypted access/refresh tokens, scopes, expiry (Phase 2).
- `google_authorization_history`, `google_sync_jobs`, `google_sync_errors`.
- Phase 3: `google_reviews`, `google_business_metrics`.

### `0052_reward_wallet.sql` (Phase 1)

- `reward_wallets` — one per customer; balances maintained by trigger from the ledger; `redemption_suspended`.
- `reward_ledger` — immutable; `kind` (`earn`, `bonus`, `redeem`, `reserve`, `release`, `expire`, `refund_reversal`, `adjust`); `order_id` / `voucher_order_id` / `campaign_id`; `reverses_entry_id`; `expires_at`; `actor_type`, `actor_id`, `reason`; unique `(order_id, kind)` for earn/redeem/reversal.
- `reward_reservations` — held coins with state and expiry.
- `reward_rules`, `reward_settings` (conversion, min/max redemption, expiry days).
- `post_reward_coins()` — locked single writer, refuses negative available balance (same pattern as `post_loyalty_points`).
- Trigger: on order `completed` → earn (pending until return window ends, if one is chosen); on cancel/reject → release/reverse.

### `0053_rewards_checkout_and_coupons.sql` (Phase 2)

- `merchant_reward_participation` — opt-in, limits, funding share.
- `reward_funding_records` — per order: coins used, rupee value, merchant share, platform share.
- `orders`: add `coin_discount_paise` (kept separate from `discount_paise` so reports and the `total_paise` check stay clear — check constraint updated).
- `coupons`: `store_id` nullable, `scope` (`platform` / `store`), `funding_source`, `category_ids`, `excluded_category_ids`, `stacking` rules.
- `create_order()` updated to re-check and post coin redemption under lock.

### `0054_vouchers.sql` (Phase 2)

- `voucher_providers`, `voucher_brands`, `voucher_products` (cached catalogue with negotiated price, admin enable flag).
- `voucher_orders` — idempotency key, coins reserved, cash amount, payment id, status.
- `voucher_issuances` — encrypted code/PIN, expiry, provider ref.
- `voucher_webhook_events`.

### `0055_campaigns_and_admin_roles.sql` (Phase 2–3)

- `reward_campaigns` — type, budget, spent, region, dates, eligibility, usage limits.
- `platform_admins.role` (re-added) or a `platform_admin_permissions` table, plus a permission check in `requireAdmin`.

---

## 5. Proposed API contracts (summary)

All under `/api/v1`. Same envelope, Zod validation and error codes as today.

### Customer

| Method | Path | Purpose |
|---|---|---|
| GET | `/orders/:orderId/delivery` | Delivery status, timeline, rider/provider info, tracking URL |
| GET | `/rewards/wallet` | Balances and next expiry |
| GET | `/rewards/ledger?page=` | Coin history |
| GET | `/rewards/vouchers/catalogue` | Enabled brands, denominations, coin discount allowed |
| POST | `/rewards/vouchers/orders` | Start voucher redemption (Idempotency-Key) |
| GET | `/rewards/vouchers/orders/:id` | Status |
| GET | `/rewards/vouchers` | Customer voucher wallet |
| POST | `/checkout/quote`, `/checkout/group/quote` | **Changed:** accept `redeemCoins`; return coin and coupon lines and stacking explanation |
| GET | `/stores/:slug` | **Changed:** resolve old slugs → `301`-style redirect hint |

### Merchant

| Method | Path | Purpose |
|---|---|---|
| POST | `/merchant/stores/:storeId/orders/:orderId/delivery` | Request delivery (Idempotency-Key) |
| DELETE | `/merchant/stores/:storeId/orders/:orderId/delivery` | Cancel request |
| GET/PUT | `/merchant/stores/:storeId/delivery-settings` | Own staff vs platform, preferences |
| GET/PUT | `/merchant/stores/:storeId/google` | Connection status / guided-step answers |
| GET | `/merchant/stores/:storeId/google/oauth/start` | (Phase 2) start OAuth |
| POST | `/merchant/stores/:storeId/google/disconnect` | Revoke and stop sync |
| GET/PUT | `/merchant/stores/:storeId/rewards` | Participation and merchant-funded limits |
| GET | `/merchant/stores/:storeId/rewards/funding` | Coin discounts funded per order |

### Rider (new)

| Method | Path | Purpose |
|---|---|---|
| POST | `/rider/register` | Application (+ document uploads) |
| GET | `/rider/me` | Profile and approval status |
| PUT | `/rider/availability` | Online/offline |
| POST | `/rider/location` | Location ping (rate limited) |
| GET | `/rider/offers` | Offered deliveries nearby |
| POST | `/rider/deliveries/:id/accept` · `/reject` | Respond to offer |
| POST | `/rider/deliveries/:id/pickup` | Confirm pickup (OTP) |
| POST | `/rider/deliveries/:id/deliver` | Confirm delivery (OTP / proof) |
| GET | `/rider/deliveries?status=` | Active and history |
| GET | `/rider/earnings` | Earnings and payouts |

### Admin

| Area | Endpoints |
|---|---|
| Delivery | `GET/PUT /admin/delivery/providers`, `CRUD /admin/delivery/zones`, `GET /admin/delivery/requests`, `POST /admin/delivery/requests/:id/assign`, `GET /admin/delivery/reports` |
| Riders | `GET /admin/riders`, `POST /admin/riders/:id/approve` · `/reject` · `/suspend`, `CRUD /admin/rider-earning-rules`, `GET/POST /admin/rider-payouts` |
| Google | `GET /admin/google/connections`, `GET /admin/google/sync-errors`, `PUT /admin/google/settings` |
| Rewards | `GET/PUT /admin/rewards/settings`, `CRUD /admin/rewards/rules`, `GET /admin/rewards/wallets`, `POST /admin/rewards/wallets/:customerId/adjust`, `POST /admin/rewards/wallets/:customerId/suspend` |
| Coupons | `CRUD /admin/coupons` (platform scope) |
| Vouchers | `GET/PUT /admin/vouchers/brands`, `GET /admin/vouchers/orders`, `POST /admin/vouchers/orders/:id/reconcile` |
| Campaigns | `CRUD /admin/campaigns` |
| Finance | `GET /admin/reconciliation` (delivery cost vs fee, coin funding, voucher margin) |

### Webhooks

`POST /api/v1/webhooks/:provider` — raw body, per-provider signature check, dedupe by event ID, then hand to the adapter.

### Internal provider interfaces

```js
// backend/src/modules/delivery/providers/<name>.provider.js
checkServiceability({ pickup, drop })          -> { serviceable, reason? }
getDeliveryQuote(request)                      -> { pricePaise, etaMinutes, expiresAt, raw }
createDelivery(request, { idempotencyKey })    -> { providerRef, status, trackingUrl?, raw }
cancelDelivery(booking)                        -> { status, chargePaise?, raw }
getDeliveryStatus(booking)                     -> { status, rider?, location?, raw }
getTrackingDetails(booking)                    -> { trackingUrl?, location?, etaMinutes? }
processWebhook({ rawBody, headers })           -> { providerRef, status, eventId, raw }  // throws on bad signature
capabilities()                                  -> { quote, tracking, cancel, proof, webhooks }

// backend/src/modules/vouchers/providers/hubble.provider.js
listCatalogue(), getProduct(id), placeOrder(order, { idempotencyKey }),
getOrderStatus(ref), processWebhook({ rawBody, headers })
```

### New background jobs

| Job | Interval | Purpose |
|---|---|---|
| `assignRiders` | ~30 s | Offer pending requests, time out unanswered offers, reassign |
| `reconcileDeliveries` | 5 min | Poll providers for stuck bookings; fix missed webhooks |
| `expireCoins` | daily | Write `expire` ledger rows |
| `releaseStaleReservations` | 5 min | Release coin holds whose voucher order never completed |
| `reconcileVoucherOrders` | 5 min | Ask Hubble about pending issuances |
| `syncGoogleListings` | hourly (Phase 2) | Refresh status, record errors |
| `computeRiderPayouts` | per payout cycle | Roll earnings into payouts |

---

## 6. External dependencies

| Dependency | Needed for | Blocks | Owner |
|---|---|---|---|
| Rapido business delivery API + contract | Rapido adapter | Phase 2 Rapido only | Business |
| Uber Direct onboarding, India city availability, aggregator model | Uber adapter | Phase 3 Uber only | Business |
| Google Cloud project, Business Profile API access, confirmation of multi-merchant eligibility | OAuth + listing APIs | Phase 2 Google automation | Business + tech |
| Hubble partner account, sandbox, pricing, settlement terms | Voucher catalogue and issuance | Phase 2 vouchers | Business |
| **Real payment gateway** (e.g. Razorpay) | Paying the cash part of a voucher; refunds on failed issuance | Phase 2 vouchers | Tech + business |
| **Payout rail** (e.g. RazorpayX) | Paying riders | Automated rider payouts (manual payouts recorded until then) | Business |
| Geocoding (Google Geocoding or similar) | Coordinates for addresses and shops | Zone checks and rider matching | Tech |
| SMS/WhatsApp provider | OTPs and delivery updates outside the app | Out-of-app OTP delivery (in-app OTP works without it) | Business |
| Legal review | Rider KYC data, coin terms, voucher terms | Launch | Business |

---

## 7. Phase-wise estimates

Rough estimates in **developer-weeks** for one full-stack developer who knows this codebase, including tests and V2 screens. Treat them as ±30% until the decisions in §8 are made.

| Phase | Work | Estimate |
|---|---|---|
| **0** | This analysis, decisions in §8, partner outreach | 1 |
| **1 – Delivery** | Delivery core tables, orchestrator + `own_fleet`/`merchant_self` providers, request-delivery flow, order ↔ delivery status bridge, customer tracking page, coordinates + radius enforcement | 4 |
| **1 – Riders** | Rider registration + KYC + admin approval, rider mode UI (`/v2/rider`), availability, offers/accept/reject, OTP pickup/drop, proof, auto-assign + reassignment job, earnings ledger | 5 |
| **1 – Storefront/Google** | Slug history + redirects, storefront content check, guided "Connect to Google Maps" step, merchant Google section, admin list | 1.5 |
| **1 – Rewards** | Wallet, ledger, writer function, earn/reverse triggers, expiry job, admin settings and rules, customer wallet page | 3 |
| **1 – Shared** | Admin roles/permissions, generic webhook router, encryption helper | 1.5 |
| **Phase 1 total** | | **~15** |
| **2** | Rapido adapter (2), Google OAuth + listing link + sync (3), coin redemption at checkout incl. grouped checkout and `create_order` (3), platform coupons (2), Hubble adapter + voucher flow + reconciliation (3, needs real gateway), delivery admin controls (1.5) | **~14.5** |
| **3** | Uber Direct (2), multi-provider comparison + selection rules (2), advanced allocation (2), Google reviews/metrics (2), campaigns + referrals (3), merchant-funded campaigns (1.5), analytics + regional config (2.5) | **~15** |

Phase 1 can be split across two developers along the delivery / rewards line; they touch different tables except `orders` and checkout.

---

## 8. Decisions needed before Phase 1

1. **Order vs delivery status** — accept the recommendation in §3.1 (no new order statuses)?
2. **Customer delivery fee** — shop's flat fee, or admin zone tariff when the platform delivers?
3. **Shop points vs platform coins** — keep both (recommended) or migrate shop points into coins?
4. **Coin earn timing** — credit on `completed`, or hold as *pending* for a return window first?
5. **Coins in grouped checkout** — allowed in Phase 2, or single-shop checkout only at first?
6. **Slug changes** — keep a redirect history (recommended) or lock the slug once Google is linked?
7. **Admin roles** — which roles, and who may adjust coins?
8. **Rider app** — rider mode inside V2 (`/v2/rider`, recommended for speed) or a separate app?
9. **Pilot city and zones** — needed for zone data, geocoding setup and partner talks.
10. **Payment gateway** — which provider, and when, since vouchers and rider payouts depend on it.

## 9. Risks

- **Order flow regressions.** Checkout, `create_order` and the multi-shop allocation are recent and complex. Every coin/coupon change needs tests across single and grouped checkout.
- **Money correctness.** Coins, coupons, delivery fees, rider earnings and provider costs must stay in separate columns and ledgers so reconciliation is possible.
- **Concurrency.** Coin redemption and rider assignment must use row locks or unique constraints, not read-then-write in Node.
- **Partner timelines.** Any partner can take months. Phase 1 is designed not to depend on them.
- **Branch state.** `multi-store-cart-checkout` is not merged into `main`. New-phase work should branch from `main` after it is merged, to avoid conflicts in checkout and orders.
- **Live database.** Migrations `0049+` assume `0001`–`0048` are applied in the target Supabase project, which has not been verified.
