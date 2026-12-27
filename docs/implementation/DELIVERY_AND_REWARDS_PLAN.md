# Delivery Network & Rewards Ecosystem — Technical Gap Analysis and Implementation Plan

**Source:** *Commerce Platform – New Feature Implementation Specification* (Delivery Network & Rewards Ecosystem).
**This document is the spec's Phase 0 deliverable:** a review of the existing repository, the gaps, proposed database changes, API contracts, dependencies and phase-wise estimates — to be approved before implementation starts.
**Status (1 Dec 2026):** decisions D1 (keep shop points and platform coins separate) and "start Phase 1 now, rewards first" approved by Mohit; lead review in parallel. **Phase 1 rewards built** — see §13.
**Repository state reviewed:** `main` at `ef95a17` (1 Dec 2026), including multi-store checkout (PR #43/#44), WhatsApp store manager (#39) and partial packing (#40).

---

## 1. Summary

| Area | What exists today | Gap |
|---|---|---|
| Delivery | Store-level delivery settings (on/off, fee, radius, free threshold, minimum order); order states `preparing → out_for_delivery → completed`; customer addresses and stores have coordinates | **Everything else is new**: zones, providers, orchestrator, delivery requests/bookings/tracking, riders, rider app, earnings, payouts, delivery admin |
| Rewards | **Per-merchant** loyalty points (programme, accounts, ledger, rewards, expiry job, earn on completion, reversal on cancellation, re-check inside `create_order`); **per-merchant** coupons with limits, audiences, stacking flag | **Platform-owned** coin wallet and ledger across all merchants (with pending/reserved states), platform coupons, campaigns, referrals, funding records, Hubble vouchers, rewards admin |
| Shared | Admin portal (single admin role), admin action log, webhook signature + idempotency patterns, background job scheduler with leases, private document storage with signed URLs, notifications (in-app, WhatsApp) | **Role-based admin permissions** (removed in migration 0046 — must return), financial reconciliation module, secure provider credential storage |
| Storefront URL | `/store/:slug` public page, share link, QR code, map link (Share page) | Mostly done — only optional extras (short/vanity link) |

**Nothing in the spec conflicts with the existing design.** Both features can be built as new modules that plug into existing extension points, without changing the core order flow for pickup orders.

---

## 2. What already exists and will be reused (do not duplicate)

| Existing piece | Where | Reused for |
|---|---|---|
| Order state machine, single writer `transitionOrder` | `backend/src/modules/orders/order.state.js`, `order.service.js` | Delivery status drives `out_for_delivery` and `completed`; no second writer |
| `create_order` / `create_checkout_group` SQL (row-locked re-checks of offers, coupons, points) | migrations 0042, 0048_multi_store_checkout | Coin redemption is re-checked the same way at commit time |
| Merchant loyalty ledger + trigger-maintained balance | migration 0042 (`loyalty_ledger`, `loyalty_accounts`) | **Pattern** for the platform coin ledger (append-only ledger, balance maintained by trigger, never written by hand) |
| Points expiry job, earn-on-completion trigger, reversal when an order ends | migration 0042, `jobs/index.js` (`points-expiry`) | Same hooks for coins |
| Coupons + redemptions, audiences, per-customer limits | migration 0042 | Extended into the platform coupon engine (no second coupon system) |
| Refunds incl. partial `adjustment` refunds | migrations 0038, 0043, 0049 | Coin reversal on refund; payment reversal when a voucher fails |
| Webhook signature verification + dedupe | payments webhook; `src/lib/whatsapp.js` | Rapido / Uber / Hubble webhooks |
| Job scheduler with leases and run log | migration 0043, `src/jobs/index.js` | Delivery reconciliation, rider re-assignment timeouts, voucher reconciliation, coin expiry, payouts |
| Private storage + signed URLs, document upload checks | `src/lib/documentUpload.js` (KYC) | Rider KYC documents, proof-of-delivery photos |
| Admin portal (`/admin`, `/v2/admin`), `admin_actions` log | `backend/src/modules/admin` | Delivery, rider, rewards, Hubble and reconciliation admin screens |
| Customer + merchant notifications, WhatsApp alerts | `notification.service.js`, `merchantNotification.service.js`, `whatsapp` | Delivery status updates, coin credits |
| Account suspension on every request | `requireAuth` | Riders get the same |
| Storefront link, QR, share | `SharePage`, `/store/:slug` | Spec's "Dedicated merchant storefront URL" |

---

## 3. Key decisions (recommendations — need lead approval)

| # | Decision | Recommendation | Why |
|---|---|---|---|
| D1 | Platform coins vs. existing merchant loyalty points | **Keep both.** Merchant points stay merchant-funded and shop-specific; platform coins are a new, separate platform-owned wallet. Checkout shows both clearly. | The spec requires a platform-owned economy; existing merchants already use their programmes. Merging would break both. |
| D2 | "Separate coupon engine" | **Extend the existing coupon engine** (`store_id` becomes optional for platform coupons; add scope, category rules, funding source, stacking rules with coins). | Spec also says "do not duplicate functionality". One engine, one checkout calculation. |
| D3 | Rider app | **A rider mode as its own mobile-first web app at `/rider`** (installable PWA), like `/admin`. Same backend, new account type `rider`. | Fastest, no app-store release; native app later if needed. |
| D4 | Delivery and order status | Delivery has its own status model (REQUESTED … FAILED). It **moves the order**: PICKED_UP → `out_for_delivery`, DELIVERED → `completed`. Merchant presses **"Ready — request delivery"** instead of "Out for delivery". | Keeps one order state machine; tracking is the same for every provider. |
| D5 | Distances and ETA | Straight-line (haversine) distance from stored coordinates; ETA from configurable speed per zone. Navigation via Google Maps links (no API key). | No paid maps dependency for Phase 1. |
| D6 | Rider bank details | **Do not store raw bank details.** Phase 1 records payouts made manually; Phase 2 uses a payout provider (e.g. RazorpayX) that tokenises accounts. | "Through a secure process" in the spec; avoids holding financial data. |
| D7 | Admin permissions | Re-introduce **roles with permissions**: `super_admin`, `operations` (delivery, riders), `finance` (rewards adjustments, reconciliation, payouts), `support`. | Spec requires permission-controlled manual adjustments. |
| D8 | Migration numbering | Two files are numbered `0048`. New migrations start at **0050**. | Keeps apply order unambiguous. |

---

## 4. Gap analysis by feature

### 4.1 Delivery network

| Spec item | Status | Work |
|---|---|---|
| Own fleet as first-class provider | ❌ | `own_fleet` adapter that assigns riders |
| Merchant requests delivery | ❌ | "Request delivery" action on delivery orders at `ready` |
| Auto-assign in-house rider, else external | ❌ | Orchestrator with rules (D-section of spec) |
| Compare price/ETA, select by rules | ❌ | `getDeliveryQuote` across eligible adapters; **never book with more than one** |
| Consistent customer tracking | ⚠️ order timeline only | Delivery status timeline + rider name/phone (masked) + OTP |
| Admin: zones, charges, providers, rules | ❌ | Delivery admin module |
| Rider registration, KYC, approval | ❌ | Rider accounts, documents (reuse KYC storage), admin approval |
| Rider app: online/offline, requests, accept/reject, pickup OTP, delivery OTP, proof, history, earnings | ❌ | `/rider` app |
| Allocation: auto, manual, reassignment, capacity, zone, distance | ❌ | Allocation service + timeout job |
| Rider earnings rules, payout cycle | ❌ | Earnings computed per delivery, separate from customer fee and platform revenue |
| Rapido adapter | ❌ blocked by partner API | Adapter skeleton + sandbox when approved |
| Uber Direct adapter | ❌ blocked by approval | Adapter skeleton (Phase 3) |
| Idempotency, webhook signatures, reconciliation, duplicate-booking prevention | ⚠️ patterns exist | Apply to delivery tables (unique active booking per order) |
| Delivery reports (cancellations, failures, by provider/region) | ❌ | Admin reports |

### 4.2 Rewards

| Spec item | Status | Work |
|---|---|---|
| Customer coin wallet (available/pending/reserved/expired/earned/redeemed) | ❌ (merchant points only) | `reward_wallets` + `reward_ledger` |
| Earning rules (per ₹100, first order, Nth order, referral, campaign) | ⚠️ merchant-level only | Platform `reward_rules` |
| Credit only after completion, no credit on cancel, reverse on refund, no duplicates | ✅ pattern exists | Same triggers, unique `(order_id, type)` |
| Expiry | ⚠️ merchant points job | Coin expiry job |
| Redeem coins for local shop discount, limits, exclusions, merchant participation | ❌ | Checkout integration incl. multi-store groups |
| Merchant- vs platform-funded discounts | ❌ | `reward_funding_records` per order |
| Hubble catalogue, issuance, status, webhooks, reconciliation | ❌ blocked by partner API | Voucher provider adapter + mock provider for development |
| Voucher safety flow (reserve → pay → issue → deduct / release) | ❌ | Reservation state machine |
| Platform coupons, referral, seasonal, category, stacking | ⚠️ merchant coupons exist | Extend coupons (D2) |
| Rewards admin: rules, wallets, manual credit/debit with reason, suspend redemption, Hubble admin, campaigns with budgets | ❌ | Rewards admin module |
| Ledger entries with customer, txn id, related order/voucher, qty, type, time, reason, reference | ⚠️ pattern exists | `reward_ledger` columns |
| Concurrent redemptions do not overspend | ✅ pattern (row locks) | Same |

### 4.3 Shared requirements

| Spec item | Status | Work |
|---|---|---|
| RBAC | ❌ (single admin since 0046) | Roles + permissions (D7) |
| Merchant-level data isolation | ✅ `requireStoreOwner`, RLS | Apply to new tables |
| Secure API credential storage | ⚠️ env vars | Provider secrets in server env only; never sent to clients |
| Audit logging | ✅ `admin_actions` | Extend to delivery/reward actions |
| Rate limiting | ✅ | Apply to new routes |
| Monitoring and error reporting | ⚠️ logs only | Job run log + failure alerts to admins |
| Financial reconciliation | ❌ | Reconciliation screens for vouchers, payouts, funding |

---

## 5. Proposed database changes (from migration 0050)

All new tables: RLS on, server (service role) access only unless stated; money in integer paise; `created_at/updated_at`; append-only ledgers.

**Delivery (0050_delivery_network.sql)**
- `delivery_providers` — `code` (`own_fleet`, `rapido`, `uber_direct`), enabled, priority, cost/time limits, reliability stats.
- `delivery_zones` — name, city, centre lat/lng + radius km (or polygon later), customer fee rules, platform fee, enabled providers.
- `delivery_requests` — one per delivery order: order, store, zone, pickup/drop coordinates, status (common model), selected provider, customer fee, idempotency key, **unique open request per order**.
- `delivery_quotes` — per provider per request: price, ETA, expiry, serviceable.
- `delivery_bookings` — provider booking ref, cost, status, cancellation reason; **unique active booking per request**.
- `delivery_status_history` — internal status, provider status, source (rider/webhook/admin/reconcile), time.
- `delivery_webhook_events` — provider, event id (**unique**), signature valid, payload, processed at.
- `riders` — account id, name, phone, vehicle, registration, emergency contact, zone, status (`applied/approved/suspended`), approval by/at.
- `rider_documents` — private storage paths (reuses KYC bucket rules).
- `rider_availability` — online/offline, last location, active deliveries count.
- `delivery_assignments` — request ↔ rider, offered/accepted/rejected/timed-out, reassignment chain.
- `delivery_otps` — hashed pickup/drop OTPs, attempts, expiry.
- `rider_earning_rules` — base, per km, peak, incentives, cancellation compensation, payout cycle.
- `rider_earnings` — per delivery line items (never mixed with customer fee).
- `rider_payouts` — period, amount, status, reference.
- Orders: `delivery_request_id` (nullable). Order states unchanged.

**Rewards (0051_rewards.sql)**
- `reward_wallets` — customer, available, pending, reserved, lifetime earned/redeemed/expired, redemption suspended flag. **Maintained only by ledger trigger.**
- `reward_ledger` — customer, type (`earn`, `bonus`, `campaign`, `referral`, `redeem`, `reserve`, `release`, `expire`, `reversal`, `adjust`), coins (signed), related order/voucher/redemption, campaign, reason, reference to original entry, actor, **idempotency key unique**.
- `reward_rules` — earn per ₹100, first-order bonus, Nth-order bonus, referral, conversion (coins → paise), min/max redemption, max discount per order, eligible categories/shop types, expiry days.
- `reward_campaigns` — type, multiplier/bonus, region, dates, budget (coins and ₹), spent, usage limits, sponsor (platform/merchant).
- `merchant_reward_participation` — store opts in, max discount share, funding split.
- `reward_redemptions` — order or voucher, coins, rupee value, funding split, status.
- `reward_reservations` — coins held for a voucher in progress, expiry, status (`held/committed/released`).
- `reward_funding_records` — who funds each discount (platform/merchant), settlement status.
- Coupons (extend 0042): `scope` (`platform`/`merchant`), `store_id` nullable for platform, category/shop-type filters, `funding`, `stackable_with_coins`, `campaign_id`, `referral` flag.
- Vouchers: `voucher_providers`, `voucher_brands` (enabled flag, coin discount limits), `voucher_products` (denominations, face value, cost price — only commercially approved prices shown), `voucher_orders` (customer, product, cash price, coin discount, payment id, reservation id, provider order ref, status, **idempotency key unique**), `voucher_issuances` (code — encrypted at rest — expiry, status).
- Referrals: `referral_codes`, `referrals` (referrer, referee, qualifying order, rewarded at).

**Admin roles (0052_admin_roles.sql)** — `platform_admins.role` (back), `admin_permissions` map; every reward adjustment and payout logged in `admin_actions`.

---

## 6. API contracts (summary; full request/response shapes go in `backend/docs/API.md` as each part ships)

**Merchant**
- `POST /merchant/stores/:storeId/orders/:orderId/delivery` — request delivery (idempotent; returns quote chosen + booking).
- `GET  /merchant/stores/:storeId/orders/:orderId/delivery` — status, rider/provider, timeline.
- `POST /merchant/stores/:storeId/orders/:orderId/delivery/cancel`
- `GET/PUT /merchant/stores/:storeId/delivery-preferences` — own staff / platform delivery / both.
- `GET/PUT /merchant/stores/:storeId/rewards` — participation, max coin discount, funded campaigns.
- `GET /merchant/stores/:storeId/rewards/history` — coin redemptions at this shop and funding.

**Customer**
- `GET /orders/:id/delivery` — tracking (status, rider first name, masked phone, OTP to give the rider).
- `GET /me/rewards` — wallet; `GET /me/rewards/ledger` — history; `GET /me/rewards/available` — rewards and vouchers.
- Checkout quote gains `coins` (requested coins → discount, funding, limits); `create_order` / `create_checkout_group` re-check under lock.
- `GET /rewards/vouchers` — Hubble catalogue (enabled brands only); `POST /rewards/vouchers/orders` (idempotency key) → reserve coins, collect payment, issue; `GET /me/vouchers`.
- `GET /me/referral` — code and status.

**Rider (`/rider`)**
- `POST /rider/auth/register`, `POST /rider/auth/login`, `GET/PATCH /rider/me`, documents upload.
- `POST /rider/availability` (online/offline + location).
- `GET /rider/offers` → `POST /rider/offers/:id/accept|reject`.
- `POST /rider/deliveries/:id/picked-up` (pickup OTP), `/delivered` (customer OTP, proof photo), `/failed`.
- `GET /rider/deliveries` history, `GET /rider/earnings`, `GET /rider/payouts`.

**Admin**
- Delivery: providers (enable, priority, limits), zones, rules, all delivery requests, manual assign/reassign, reports.
- Riders: applications, approve/suspend, documents (signed URLs), live availability, earnings rules, payouts.
- Rewards: rules, campaigns (budgets), wallets search, ledger, manual credit/debit with reason (permission `rewards.adjust`), suspend redemption, expired coins.
- Coupons: platform coupons CRUD and usage.
- Hubble: enable, catalogue sync, brands on/off, coin limits, voucher orders, failed issuances, reconciliation.
- Reconciliation: voucher payments vs. issuances, funding records, rider payouts.

**Webhooks (public, signature-checked, deduplicated)**
- `POST /delivery/webhooks/rapido`, `POST /delivery/webhooks/uber`, `POST /rewards/webhooks/hubble`.

---

## 7. Provider adapters

```
DeliveryProvider {
  code; capabilities
  checkServiceability(request) → { serviceable, reason }
  getDeliveryQuote(request)    → { pricePaise, etaMinutes, expiresAt }
  createDelivery(request, quote, idempotencyKey) → { bookingRef, status }
  cancelDelivery(booking, reason)
  getDeliveryStatus(booking)   → { providerStatus, internalStatus, rider? }
  getTrackingDetails(booking)  → { location?, trackingUrl? }
  processWebhook(rawBody, headers) → [{ eventId, bookingRef, providerStatus }]
}
VoucherProvider {
  listCatalogue(); getProduct(id); placeOrder(order, idempotencyKey); getOrderStatus(ref); processWebhook(...)
}
```
- Adapters live in `backend/src/modules/delivery/providers/` and `rewards/vouchers/providers/`; the core never imports a provider directly.
- Every adapter call is wrapped: timeouts, errors mapped to `PROVIDER_UNAVAILABLE` — **a provider failure never fails the order**; the request falls back to the next option or to "no delivery available" with merchant + customer notified.
- A **mock adapter** for each provider powers development and tests until partner access exists.
- Status mapping per provider into `REQUESTED, QUOTED, ASSIGNED, ACCEPTED, PICKED_UP, IN_TRANSIT, DELIVERED, CANCELLED, FAILED`.

---

## 8. Dependencies

| Dependency | Needed for | Blocks | Owner |
|---|---|---|---|
| Rapido business delivery API access + sandbox | Rapido adapter | Phase 2 Rapido only | Business |
| Uber Direct approval, city availability, aggregator model answers (6 questions in spec) | Uber adapter | Phase 3 Uber only | Business |
| Hubble partner API, credentials, catalogue, pricing, settlement terms | Voucher issuance | Phase 2 Hubble only | Business |
| **Real payment gateway** (only a mock provider exists today) | Paying the cash part of a voucher; refunds on failed issuance | Hubble go-live | Engineering + Business |
| Payout provider (e.g. RazorpayX) | Automated rider payouts | Optional (manual payouts first) | Business |
| Rider operations: onboarding, safety, insurance, zones, pay rates | Own fleet go-live | Own fleet launch, not development | Operations |

External approvals **do not block Phase 1** — mock adapters stand in until access exists.

---

## 9. Phases and estimates (one developer; includes tests, docs and V2 screens)

| Phase | Scope | Estimate |
|---|---|---|
| **1 — Internal foundations (P0)** | RBAC (D7) | 2–3 days |
| | Delivery core: tables, orchestrator, provider interface, own-fleet adapter, mock external adapter, status model, merchant "request delivery", customer tracking, webhooks/idempotency/reconciliation jobs | 8–10 days |
| | Riders: registration, KYC documents, admin approval, `/rider` app (availability, offers, accept/reject, OTP pickup/drop, proof, history, earnings), allocation + reassignment | 8–10 days |
| | Rewards: wallet, ledger, earning rules, earn/reverse/expire, customer wallet screens, admin rules + wallet tools | 6–8 days |
| | Storefront URL checks (exists) | 0.5 day |
| **2 — External integrations (P1)** | Coin redemption at checkout (single and multi-store), funding records, merchant participation | 5–6 days |
| | Platform coupon engine extension | 4–5 days |
| | Hubble adapter + voucher safety flow + admin (after API access + payment gateway) | 6–8 days |
| | Rapido adapter (after API access) | 4–5 days |
| | Delivery admin controls and reports | 3–4 days |
| **3 — Expansion (P2)** | Uber Direct adapter | 4–5 days |
| | Multi-provider comparison, advanced allocation | 4–5 days |
| | Referrals and campaigns with budgets, merchant-funded campaigns | 6–8 days |
| | Reward analytics, regional configuration | 4–6 days |

Rough total: **Phase 1 ≈ 5 weeks, Phase 2 ≈ 4–5 weeks (+ partner wait), Phase 3 ≈ 4 weeks.**

---

## 10. Testing plan

Every scenario in the spec's section 5 becomes an automated integration test against real Postgres (the existing PGlite harness), plus unit tests for adapters and status mapping:

- **Delivery:** own rider completes; rider rejects → another assigned; no rider; provider unavailable; provider booking fails; duplicate booking prevented; webhook delivered twice; customer cancels; rider cancels → reassigned; status reconciliation.
- **Rewards:** correct coins; duplicate event → no duplicate coins; cancelled → none; refund → reversal; redeem; insufficient balance; merchant not eligible; campaign expired; coins expired; voucher success; voucher failure → coins released and payment refunded; payment ok but issuance pending → reconciled; reservation released; **concurrent redemptions do not overspend**.

---

## 11. Risks

- **Order flow change for delivery orders** (D4): merchants switch from "Out for delivery" to "Request delivery". Mitigation: merchants who deliver with their own staff keep a "Deliver myself" option.
- **Rider safety and legal obligations** (KYC, insurance) are operational, not technical — must be settled before own-fleet launch.
- **Voucher economics:** only commercially approved Hubble prices may be shown (spec). The catalogue shows nothing until pricing is confirmed.
- **Coins and merchant points together** may confuse customers — checkout must show each clearly (D1).

---

## 12. Questions for the lead

1. Approve decisions D1–D8?
2. Delivery for merchants who use their own staff today: keep "Deliver myself" alongside platform delivery?
3. Coin values to start with (spec examples: 2 coins per ₹100, 100 coins = ₹20, first order 20 coins)?
4. Pilot city and first delivery zones?
5. Who funds coin discounts at launch — platform only, or merchant share?
6. Start order inside Phase 1: delivery first, rewards first, or both in parallel (two developers)?

---

## 13. Progress

### Phase 1 — Rewards (built, branch `feature/platform-rewards`)

| Spec item | Done | Where |
|---|---|---|
| Wallet per customer: available, pending, reserved, earned, redeemed, expired | ✅ | migration `0050_platform_rewards.sql` (`reward_wallets`) |
| Append-only ledger with customer, entry id, related order, coins, type, time, reason, reference to original entry, idempotency key | ✅ | `reward_ledger` (immutable; one writer `post_reward_entry`) |
| Earning rules (per ₹100, first order, milestone, minimum order, per-order cap, excluded shop types), configurable | ✅ | `reward_settings`, `/admin/rewards/settings` |
| Coins only after completion; none for cancelled orders; no duplicates | ✅ | `earn_platform_coins` trigger; unique keys |
| Refund reverses coins | ✅ | `reverse_platform_coins` trigger on refunds |
| Pending (return window) and expiry | ✅ | hourly `reward-coins-mature`, daily `reward-coins-expiry` jobs |
| Customer wallet and history screens | ✅ | customer app `/coins` (original and V2); coins shown on the order page |
| Admin: rules, summary/liability, wallet search, manual credit/debit with reason (logged, idempotent), suspend redemption | ✅ | Admin → Rewards (original and V2) |
| Every manual change auditable | ✅ | `admin_actions` (new reward actions) |
| Permission-controlled adjustments | ✅ | `rewards.adjust` (finance, super admin) — see RBAC below |
| Redeem coins (checkout, vouchers) | ✅ Phase 2 | see below |

Tests: backend `tests/integration/rewards.test.js` (16), customer `tests/coins.test.jsx` (3), admin `tests/admin-rewards.test.tsx` (3), admin client contract (`tests/ops.test.ts`).

### Phase 1 — Admin roles and permissions (built)

| Spec item | Done | Where |
|---|---|---|
| Role-based access control | ✅ | migration `0051_admin_roles.sql`; `src/lib/adminPermissions.js`; `requirePermission` on every admin route |
| Roles | ✅ | super admin, operations, finance, support; earlier admins became super admins |
| Manage the team | ✅ | Admin → Admins (super admins): add with a role, change role with a reason, remove — logged; never yourself, never the last super admin |
| Screens follow the role | ✅ | menus show only allowed pages; buttons a role cannot use are hidden; the server refuses anyway |

Tests: backend `tests/integration/adminRoles.test.js` (11); admin app role tests in `tests/admin-rewards.test.tsx`.

### Phase 2 — Spending coins (built)

| Spec item | Done | Where |
|---|---|---|
| Coins at checkout, single shop | ✅ | migration `0052_coin_redemption.sql`; `create_order_with_coins` takes the coins in the order's transaction |
| Coins at multi-shop checkout | ✅ | `create_checkout_group_with_coins`; never more than the wallet in total |
| Limits (% of items, per-order coins/₹, minimum coins, minimum order, with or without coupons) | ✅ | `reward_settings`, Admin → Rewards |
| Shops opt out; who pays the discount | ✅ | `store_reward_participation`, `reward_funding_records`; merchant → Loyalty, coupons & offers → CPSE coins |
| Cancelled/rejected order returns coins | ✅ | `orders_return_redeemed_coins` trigger |
| Hubble vouchers | ✅ on the mock provider; Hubble adapter written to its published API | migration `0053_vouchers.sql`; `src/modules/vouchers` (provider interface, `mock`, `hubble`); `tests/partnerAdapters.test.js` |
| Voucher safety: no charge without a voucher, no refund for an issued one | ✅ | coins taken with the order; definite failure returns them once; unknown outcome held for the `voucher-reconciliation` job |
| Admin: brands on/off, catalogue sync, voucher orders, "ask provider now" | ✅ | Admin → Rewards → Brand vouchers (original and V2); codes never shown to admins |
| Customer voucher catalogue and wallet | ✅ | customer app `/vouchers` (original and V2) |

Before switching Hubble on: set `HUBBLE_BASE_URL` (staging `https://api.dev.myhubble.money`)
and the `HUBBLE_*` keys, set `VOUCHER_PROVIDER=hubble`, sync the catalogue, test
issuing on staging, then turn brands on one by one. Production also needs Render's
outgoing IPs whitelisted by Hubble and a funded Hubble wallet (E300 otherwise).

Tests: backend `tests/integration/coinRedemption.test.js` (9), `tests/integration/vouchers.test.js` (14); customer `tests/checkout.test.jsx` (coins), `tests/vouchers.test.jsx` (5); admin `tests/admin-rewards.test.tsx`.

### Delivery network (built — Rapido and Uber Direct on mock partners)

| Spec item | Done | Where |
|---|---|---|
| Own fleet as first-class provider; orchestrator with a provider interface | ✅ | migration `0054_delivery_network.sql`; `src/modules/delivery/delivery.service.js`, `providers/` |
| Merchant requests delivery; one open request per order (no double booking) | ✅ | "Request CPSE delivery" in order details (original and V2); unique partial index |
| Quote every option, choose by rule (own riders first / cheapest / fastest), cost and time limits | ✅ | `delivery_quotes`, Admin → Delivery → Rules, partners & zones |
| Auto-allocation: nearest free online rider, timed offers, decline/timeout → next rider → partner | ✅ | `delivery_assignments`, `accept_delivery_offer` (row-locked), `delivery-reconciliation` job (30 s) |
| Manual assign / cancel by operations | ✅ | Admin → Delivery (`delivery.manage`) |
| Delivery status drives the order (D4); shop cannot move it meanwhile | ✅ | picked up → out for delivery, delivered → completed via `transitionOrder` (`changed_by: delivery`) |
| Pickup and drop OTPs, attempt lock | ✅ | shop sees the pickup code; customer sees the drop code; 5 wrong → locked |
| Customer tracking (status, rider first name, masked phone, code) | ✅ | order page (original and V2) |
| Rider registration, KYC documents (private storage), admin approval / suspension | ✅ | `/rider` app (original build `dist-rider`, and `/v2/rider`); Admin → Riders (`riders.manage`) |
| Rider app: online/offline + location, offers accept/decline, pickup/drop, can't-deliver, history, earnings | ✅ | `src/rider/RiderApp.tsx` (both apps) |
| Rider earnings separate from customer fee; payouts recorded without bank details (D6) | ✅ | `rider_earnings`, `rider_payouts`; `payouts.manage` (finance) |
| Partner webhooks: signature, dedupe, never backwards; reconciliation of lost booking answers | ✅ | `delivery_webhook_events`; `POST /delivery/webhooks/:provider` |
| Cancelled/rejected order calls off its delivery | ✅ | hook in `transitionOrder` + reconciliation sweep |
| Rapido / Uber Direct live | ⏳ partner access | `rapido.provider.js` (placeholder paths), `uber.provider.js` (Uber Direct's published API: quote id carried to the booking, addresses sent, lost bookings found by `external_id`) — test in Uber's sandbox, then `RAPIDO_MODE=live` / `UBER_DIRECT_MODE=live` |
| Proof-of-delivery photo | ⏳ later | the drop OTP is the proof today |

Tests: backend `tests/integration/delivery.test.js` (17); merchant `tests/delivery.test.tsx`, `tests/admin-delivery.test.tsx`; customer `tests/delivery.test.jsx`.

### Platform coupons and referrals (built)

| Spec item | Done | Where |
|---|---|---|
| Platform coupons on the existing engine (D2) | ✅ | migration `0055_platform_coupons_and_referrals.sql`: coupons with no store (`source: platform`); `create_order` accepts them under the same row lock |
| Any shop or chosen shop types; new / returning across CPSE; percent / flat / free delivery; limits and dates | ✅ | Admin → Rewards → CPSE coupons (original and V2), `rewards.configure`, logged |
| Stacking with coins | ✅ | `stackableWithCoins`; the quote refuses coins with a coupon that says no |
| Customers see CPSE coupons at checkout | ✅ | "Coupons you can use" list, marked "(CPSE)" |
| Referral code per customer, share link | ✅ | `/refer` (original and V2); `/register?ref=CODE` remembers the code and applies it after sign-in |
| Reward both friends once, after the friend's first completed order | ✅ | `reward_referral` trigger → coin ledger (`bonus`, pending window) |
| Fraud guards | ✅ | not your own code, not the same phone, before the first order only, once per customer, per-referrer cap; admins can stop a pending referral |
| Seasonal / category coupons with budgets (campaigns) | ⏳ | coupons have dates and shop types; budgets in ₹ and merchant-funded campaigns are the next step |

Tests: backend `tests/integration/promotions.test.js` (8); customer `tests/refer.test.jsx` (4); admin `tests/admin-rewards.test.tsx`.
