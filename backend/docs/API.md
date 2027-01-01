# CPSE Customer API — v1

Base path: **`/api/v1`**. Every path below is relative to it.

This is the contract the frontend is built against. It is kept honest by
`tests/routeAudit.test.js`, which walks the mounted router tree and checks that
every route here requires the authentication this document claims, validates its
identifiers, and answers with the envelope described below.

- [Conventions](#conventions)
- [Authentication](#authentication)
- [Errors](#errors)
- [Endpoints](#endpoints)
  - [Health](#health)
  - [Auth](#auth)
  - [Profile](#profile)
  - [Storefront](#storefront-public)
  - [Saved stores](#saved-stores)
  - [Cart](#cart)
  - [Addresses](#addresses)
  - [Checkout](#checkout)
  - [Orders](#orders)
  - [Payments](#payments)
  - [Notifications](#notifications)
  - [Khata](#khata)
  - [Merchant account](#merchant-account)
  - [Merchant stores](#merchant-stores)
  - [Merchant catalogue](#merchant-catalogue)
  - [Merchant inventory](#merchant-inventory)
  - [Merchant orders](#merchant-orders)
  - [Merchant photos, holidays, sales and dashboard](#merchant-photos-holidays-sales-and-dashboard)
- [Rate limits](#rate-limits)
- [Invariants worth knowing](#invariants-worth-knowing)

---

## Conventions

**Money is always an integer number of paise**, in a field ending `Paise`. Never a
float, never a formatted string. ₹199.00 is `19900`.

**Success**

```json
{ "success": true, "data": { }, "meta": { } }
```

`data` is always an object with a named key (`store`, `cart`, `order`, `orders`),
never a bare array — so a response can grow a sibling field without breaking a
client. `meta` carries pagination when the endpoint is a list.

**Failure**

```json
{
  "success": false,
  "error": { "code": "NOT_FOUND", "message": "Order was not found.", "details": {} },
  "requestId": "0f1e2d3c-..."
}
```

**Pagination.** List endpoints take `?page=` (1-based) and `?limit=`, and answer with

```json
"meta": { "page": 1, "limit": 20, "total": 57, "totalPages": 3, "hasNextPage": true }
```

`limit` is capped at 100. Asking for more is a 422, not a silent clamp.

**Casing.** Requests and responses are camelCase. The database is snake_case and
never leaks — asserted by `tests/ownership.test.js`.

**Unknown fields are rejected.** Every request schema is strict: an unrecognised
body field, or an unrecognised query parameter, is a **422** listing the offending
field. Sending `email` to `PATCH /me` tells you the field is immutable instead of
pretending the edit worked. Endpoints that take no body reject a non-empty one.

**`X-Request-Id`** is echoed on every response and appears in every log line for
that request. Send your own to trace a call end to end; anything that is not 8–64
characters of `[A-Za-z0-9._:-]` is replaced with a generated one.

---

## Authentication

Supabase Auth is the identity provider. The API returns Supabase's own tokens
rather than minting a session of its own, so the frontend stores the access and
refresh pair and sends:

```
Authorization: Bearer <accessToken>
```

A missing, malformed or expired token is **401** with code `UNAUTHORIZED`. It is
never a 403, and never a 500.

Endpoints marked **public** work with no token at all — a shared store link must
open in a browser that has never signed in. Public store endpoints accept an
optional token and personalise when one is present: `isSaved` is `null` when
anonymous and a boolean when signed in.

---

## Errors

| Status | Code | When |
|---|---|---|
| 400 | `BAD_REQUEST` | A request that is well-formed but cannot be acted on |
| 400 | `MALFORMED_JSON` | The body is not valid JSON |
| 401 | `UNAUTHORIZED` | No token, a junk token, or an expired one |
| 403 | `FORBIDDEN` | Disallowed CORS origin. Never used for ownership |
| 403 | `MERCHANT_REQUIRED` | Signed in with a customer account on a `/merchant` route. A role check, not ownership |
| 403 | `SHOP_ACCOUNT` | A shop account signing in to the customer app, or on any signed-in customer route. Shop and customer accounts are separate logins — to shop, sign up with another email |
| 403 | `CUSTOMER_ACCOUNT` | A customer account signing in to the shop app. To open a shop, sign up with another email |
| 403 | `ACCOUNT_SUSPENDED` | A platform admin suspended this account. Every sign-in (customer, shop, admin) and every signed-in request is refused; the message carries the reason. Public pages still work, as a visitor |
| 404 | `NOT_FOUND` | The resource does not exist **or belongs to someone else** |
| 404 | `ROUTE_NOT_FOUND` | No such endpoint |
| 409 | `CONFLICT` | An illegal state change — cancelling a delivered order, settling a settled payment, publishing a published store |
| 409 | `SLUG_TAKEN` | A store link already used by another store, or an old link that still leads to another store (migration 0056). `details.slug` |
| 409 | `GOOGLE_MAPS_OFF` | A Google Maps change while an admin has the feature switched off |
| 409 | `CATEGORY_NAME_TAKEN` | The store already has a category with that name, ignoring case. `details.name` |
| 409 | `SKU_TAKEN` | The store already uses that SKU, ignoring case. `details.sku` when known |
| 409 | `INSUFFICIENT_COINS` | A manual coin debit larger than the wallet's usable coins |
| 409 | `LAST_SUPER_ADMIN` | Demoting or removing the only super admin |
| 409 | `VOUCHERS_OFF` | Brand vouchers are switched off |
| 409 | `VOUCHER_UNAVAILABLE` | That brand or face value is not on sale |
| 409 | `VOUCHER_DAILY_LIMIT` | Over the vouchers-per-day limit |
| 409 | `DELIVERY_OFF` | CPSE delivery is switched off; the shop delivers with its own staff |
| 409 | `DELIVERY_IN_PROGRESS` | The shop tried to move a delivery order itself while a rider or partner has it |
| 409 | `OFFER_GONE` / `OFFER_EXPIRED` | A rider answered an offer that has moved on |
| 409 | `RIDER_BUSY` | A rider accepted while already carrying as many deliveries as allowed (`maxActiveDeliveries`) |
| 422 | `INVALID_RANGE` | A report range with an impossible date, that ends before it starts, or covers more than 92 days |
| 422 | `INVALID_CAMPAIGN` | A coin or coupon campaign that cannot work: a start in the past, an end before the start or over a year later, a multiplier or bonus missing for its kind, a budget below what was given, CPSE coins off, a shop that does not take coins, or coupons from the wrong shop |
| 422 | `INVALID_INCENTIVE` | A rider bonus that cannot work: a peak window must end after it starts on the same day; a daily target needs a number of deliveries; the zone must exist |
| 403 | `NOT_A_RIDER` / `RIDER_NOT_APPROVED` | The rider app, for an account that is not (yet) an approved rider |
| 429 | `OTP_LOCKED` | Five wrong pickup/drop codes on one delivery |
| 503 | `DELIVERY_PROVIDER_UNAVAILABLE` | A delivery partner is not set up here |
| 503 | `VOUCHER_PROVIDER_UNAVAILABLE` | The voucher provider is not set up (no coins are taken) |
| 409 | `COUPON_CODE_TAKEN` | A CPSE coupon already uses that code |
| 409 | `REFERRALS_OFF` / `REFERRAL_SELF` / `REFERRAL_TOO_LATE` / `REFERRAL_LIMIT` | A referral code that cannot be used (off; your own or same phone; after your first order; used up) |
| 404 | `REFERRAL_CODE_INVALID` | No such referral code |
| 409 | `PHONE_TAKEN` | That WhatsApp number is already linked to another CPSE account |
| 413 | `PAYLOAD_TOO_LARGE` | Body over the configured cap (32kb by default) |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Unsupported charset or content encoding |
| 422 | `VALIDATION_FAILED` | Schema failure. `details.issues[]` is `{ source, field, message }` |
| 429 | `RATE_LIMITED` | Over a rate limit |
| 500 | `INTERNAL_ERROR` | Our fault. Never carries internals |
| 503 | `SERVICE_UNAVAILABLE` | An upstream (Supabase, the payment provider) is down |

Domain-specific 422 codes, each meaning "your request was understood and
refused for a reason the customer can act on":

| Code | Meaning |
|---|---|
| `CART_EMPTY` | Nothing to check out |
| `MINIMUM_ORDER_NOT_MET` | Below the store's floor. `details.shortfallPaise` says by how much |
| `ITEM_UNAVAILABLE` | An item sold out between the quote and the commit |
| `VARIANT_REQUIRED` | Added a product that has several options without saying which |
| `PAYMENT_METHOD_UNAVAILABLE` | The store does not take that payment method. `details.accepts` says what it does take |
| `WRONG_OTP` | The pickup or drop code the rider entered is wrong |
| `PROOF_PHOTO_REQUIRED` | Admins require a proof-of-delivery photo; the rider has not taken one yet |
| `PHOTO_INVALID` | The proof-of-delivery upload is not a JPEG, PNG or WebP photo |
| `STORE_LOCATION_MISSING` | Delivery asked for a shop with no map location |
| `INVALID_DELIVERY_SETTINGS` | Delivery settings outside their limits |
| `INVALID_COUPON` | Coupon details that do not fit together |
| `INVALID_VOUCHER_BRAND` | Face values for a brand that are empty, too many, or not above zero |
| `INVALID_REWARD_SETTINGS` | Reward settings that cannot go together, e.g. a milestone count without a bonus |
| `COINS_UNAVAILABLE` | CPSE coins cannot be used on this order (programme off, shop not taking part, paused, …); `coins.reason` in the quote says which |
| `BELOW_MIN_REDEEM_COINS` / `ABOVE_MAX_REDEEM_COINS` | Outside the coins allowed on this order; `maxRedeemableCoins` is given |
| `INSUFFICIENT_COINS` | More coins than the wallet holds (also when another checkout spent them first) |
| `BAD_QUANTITY` | Marking an order line short with a quantity that is not below what was ordered |
| `NOT_TRACKED` | A stock movement on a product whose stock is not counted (`trackInventory: false`) |
| `BELOW_RESERVED` | A stock count lower than what open orders hold. `details.reservedQuantity` |
| `IMAGE_REQUIRED` | An upload with no photo in a multipart field named `file` |
| `IMAGE_INVALID` | The file is not really a JPEG, PNG or WebP — judged from its bytes, not its name |
| `IMAGE_LIMIT` | A product already has 10 photos |
| `DISCOUNT_TOO_LARGE` | A counter sale's discount is more than the bill. `details.maxDiscountPaise` |
| `STORE_INCOMPLETE` | A merchant tried to publish a store that is missing something customers need. `details.missing[]`: `address`, `phone`, `openingHours`, `fulfilment` |
| `OUT_OF_STOCK` / `INSUFFICIENT_STOCK` | Nothing, or not enough, is **available** — on hand minus what open orders hold. `details.available` says how many |
| `PRICE_CHANGED` | A line's price moved since the client last saw it |
| `TOTAL_CHANGED` | `expectedTotalPaise` no longer matches. Nobody is charged a number they did not see |
| `ADDRESS_REQUIRED` | Delivery was asked for without an address |
| `FULFILMENT_UNAVAILABLE` | The store does not offer that mode |
| `STORE_CLOSED` | Surfaced as a *warning* on a quote, not a blocker |
| `NOT_AN_ONLINE_ORDER` | Payment endpoints called on a cash order |
| `PAYMENT_FAILED` | The provider declined |

**The ownership rule.** A resource that exists but belongs to another customer
returns **404**, never 403 — a 403 would confirm it exists. This holds for
addresses, cart items, orders, payments, notifications and khata accounts.

---

## Endpoints

### Health

| | |
|---|---|
| `GET /health` | **public.** Liveness. Does not touch the database. |

### Auth

| | |
|---|---|
| `POST /auth/register` | **public.** `{ email, password, fullName, phone? }` → **201** `{ customer, session, emailConfirmationRequired }`. `session` is `null` when email confirmation is on. A duplicate email is **409**. |
| `POST /auth/login` | **public.** `{ email, password }` → `{ customer, session, roles }`, `roles` always `["customer"]`. **401** on bad credentials, with the same message for an unknown email as for a wrong password. A shop account is **403 `SHOP_ACCOUNT`**, and the session the sign-in opened is ended. |
| `POST /auth/refresh` | **public.** `{ refreshToken }` → a rotated `{ session }`. |
| `POST /auth/logout` | Bearer. No body. **204**. Revokes refresh tokens globally. |
| `POST /auth/forgot-password` | **public.** `{ email }` → always **200**, whether or not the address is registered. |
| `POST /auth/reset-password` | **public.** `{ accessToken, password }` — the token comes from the emailed link. |

Login, forgot-password and reset all answer identically whether or not the
account exists, so the forms cannot be used to enumerate accounts.

### Profile

| | |
|---|---|
| `GET /me` | Bearer. `{ customer }`. |
| `PATCH /me` | Bearer. `{ fullName?, phone?, avatarUrl? }`. Sending `email` or `id` is a **422**, not a silent no-op. |

### Storefront (public)

All five accept an optional bearer token and personalise when one is present.

| | |
|---|---|
| `GET /stores` | **public.** The shop directory: every active, published store, newest first, each in the same shape as `GET /stores/:slug` (with `isSaved: null`). `q` matches the name or city; paged with `page` / `limit` (max 50). |
| `GET /stores/:slug` | **public.** The store page: contact, location, `hours` (with `isOpen` and `opensAt`, computed in the store's own timezone), `fulfilment` (`minOrderPaise`, `deliveryFeePaise`, and `freeDeliveryThresholdPaise` — delivery is free once the subtotal reaches it; `null` = never), `isSaved`. **Old links:** a slug the shop used before (migration 0056) still finds it, here and on every `/stores/:slug/…` route; the response carries the current `slug`, so a client that sees a different one should replace the address. |
| `GET /stores/:slug/categories` | **public.** Active categories, in sort order. |
| `GET /stores/:slug/products` | **public.** `?categoryId=&page=&limit=&availableOnly=`. Sold-out and withdrawn products are **listed**, with `isPurchasable: false`. `stock` is what can still be ordered across the product's variants — on hand minus what open orders hold — and `null` means not counted. `pricePaise` is the cheapest variant's. `taxPercent` is added on top at checkout: show "+ GST" when it is above 0. |
| `GET /stores/:slug/products/:productId` | **public.** Full detail: images and `variants` (each with its own `pricePaise`, `mrpPaise` and available `stock`). A product sold without options returns `variants: []` — it has one hidden Default variant, which the cart fills in. Once a merchant adds options to such a product, its Default is listed with them so it can still be chosen. A product id from another store is **404**. |
| `GET /stores/:slug/search` | **public.** `?q=&categoryId=&page=&limit=`. Store-scoped, name and description, minimum 2 characters. |

An unknown slug, an inactive store, a store its merchant has not published (or
has unpublished), and a `categoryId` belonging to another store all return
**404** — never an empty list, which would confirm the id is real somewhere. The
same holds for the cart, checkout and saved stores.

The store page's `payment: { online, cashOnDelivery }` is what the merchant has
switched on; `POST /orders` with a method the store does not take is **422
`PAYMENT_METHOD_UNAVAILABLE`**.

### Saved stores

| | |
|---|---|
| `POST /stores/:storeId/save` | Bearer, no body. Idempotent — saving twice is still 200 and still one row. |
| `DELETE /stores/:storeId/save` | Bearer, no body. Idempotent — unsaving something never saved succeeds. |
| `GET /saved-stores` | Bearer. `?page=&limit=`. `{ savedStores: [{ savedAt, store }] }`, newest save first. Each entry carries the slug, name, logo and open/closed state, so the screen can link straight to the store. A store that has since been deactivated is dropped from the list; the save is kept, so it returns if the store does. |

The store is addressed by **uuid** here, not slug: the public storefront is
slug-keyed because that is what a shared link carries, while every authenticated
write (cart, checkout, orders, save) takes a `storeId`.

### Cart

The cart is **store-scoped** — one active cart per customer per store — so
`storeId` is required.

| | |
|---|---|
| `GET /cart?storeId=` | `{ cart }`: `lines`, `totals`, per-line `issues`, `isCheckoutReady`. |
| `GET /cart/all` | Every non-empty cart the customer has open, one per shop, for the multi-shop cart: `{ carts: [{ cart, store: { id, slug, name, location: { city }, fulfilment, payment: { online, cash, khata } }], itemCount, totalPaise }`, sorted by shop name. No carts → `{ carts: [], itemCount: 0, totalPaise: 0 }`. |
| `POST /cart/items` | `{ storeId, productId, variantId?, quantity? }` → **201** with the updated cart. `variantId` may be left out when the product has only one variant; with several it is **422 `VARIANT_REQUIRED`**. Same product with a different variant is a separate line; the same line again bumps the quantity. |
| `PATCH /cart/items/:itemId` | `{ quantity }`. Capped by stock and by 999. `quantity: 0` is a **422** — use DELETE. |
| `DELETE /cart/items/:itemId` | Removes one line. |
| `DELETE /cart?storeId=` | Empties the cart, keeps the cart row. |
| `POST /cart/validate` | `{ storeId, items?: [{ itemId, unitPricePaise }] }` → per-item availability and price-drift issues. Pass what the client last displayed to have drift reported against it. |

**The cart stores no prices.** Every read reprices from the catalogue, so a
merchant's change is visible immediately rather than at the till.

**A line** carries `unitPricePaise`, `quantity`, `lineSubtotalPaise` (price ×
quantity), `taxPercent`, `taxPaise` and `lineTotalPaise` — **tax included**. The
same shape is used on order lines and receipts. `variantName` is `null` for a
product sold without options.

### Addresses

| | |
|---|---|
| `GET /addresses` | Default first, then newest. |
| `POST /addresses` | `{ recipientName, phone, line1, line2?, landmark?, city, state, postalCode, country?, label?, latitude?, longitude?, isDefault? }` → **201**. The first address saved becomes the default. |
| `GET /addresses/:id` | |
| `PATCH /addresses/:id` | Any subset of the above. |
| `DELETE /addresses/:id` | An address referenced by an order is not orphaned — the order keeps its own snapshot. |
| `POST /addresses/:id/default` | No body. Moves the default; at most one per customer. |

### Checkout

| | |
|---|---|
| `POST /checkout/quote` | `{ storeId, fulfilmentMode, addressId?, customerNote?, paymentMethod? }` → `{ quote }`. Changes nothing. `paymentMethod` (`cash`, `online`, `khata`) only decides whether CPSE coins can be used. |

The quote is the single gate every order passes through. It returns the full
priced breakdown plus:

- `blockers[]` — every reason the order cannot be placed, all at once, each with a code and a message the customer can act on;
- `warnings[]` — things they should know but that do not stop them, such as a closed store or a price that moved;
- `canPlaceOrder` — the boolean the checkout button binds to.

A closed store is a warning, not a blocker: there is no scheduled ordering, so
blocking would simply lose the order. It waits in `placed` until the store opens.

### Orders

| | |
|---|---|
| `POST /orders` | `{ storeId, fulfilmentMode, addressId?, paymentMethod, customerNote?, expectedTotalPaise? }` → **201** `{ order, replayed }`. **Send `Idempotency-Key`.** If two checkouts clash on the same rows, the server tries once more; if they clash again: **409** with `reason: 'busy'` (try again). |
| `GET /orders` | `?status=&storeId=&page=&limit=`. Newest first. |
| `GET /orders/:id` | Items, totals, payment, fulfilment, and a `timeline` of `{ steps, history }`. |
| `POST /orders/:id/cancel` | `{ reason? }`. Only from `pending_payment`, `placed` or `accepted`; anything later is **409** — the goods may already be packed. One exception: an order the shop could not pack in full (`itemsChangedAt` set) can still be cancelled while `preparing`; only what was not already refunded is refunded. |
| `GET /orders/:id/receipt` | Derived from the order's own snapshot, never recalculated. |
| `POST /orders/:id/reorder` | No body. Rebuilds the cart and reports what could not be added, per item. |

**Idempotency.** Send an `Idempotency-Key` header. A replay returns the original
order with **200** (not 201) and `replayed: true` — no second charge, no second
stock reservation. Keys are scoped per customer.

**Stock.** Placing an order **reserves** its items: they stop being available to
anyone else, but stay on the shelf. Cancelling (by the customer or the store),
rejecting, or an unpaid order expiring gives them back; completing the order
takes them off the shelf. So two customers can never both buy the last unit, and
a cancelled order always returns its stock.

**Status machine.**

```
pending_payment ─▶ placed ─▶ accepted ─▶ preparing ─┬▶ ready_for_pickup ─▶ completed
                                                    └▶ out_for_delivery ─▶ completed
```

`cancelled` and `rejected` are reachable from the early states. `completed`,
`cancelled` and `rejected` are terminal. An illegal transition is **409**.

The timeline is fulfilment-aware: a pickup order never shows
`out_for_delivery`, and a delivery order never shows `ready_for_pickup`.

**Snapshots.** Product name, price, variant, SKU, tax rate and tax, store
contact and delivery address are copied onto the order at creation. Order history stays truthful even after a
merchant edits a product or the customer deletes the address.

### Payments

| | |
|---|---|
| `GET /payments/methods` | **public.** What the platform can take — the checkout screen needs it before anything exists. |
| `POST /payments/:orderId/initiate` | Bearer, no body. → `{ payment, clientPayload }`. Mock: `clientPayload.checkoutUrl` is the page to open. Razorpay: `{ provider: 'razorpay', keyId, providerRef (the Razorpay order), amountPaise, currency, orderNumber, checkoutUrl }`, to open Checkout with. Partner not answering: **503 `PAYMENT_PARTNER_UNAVAILABLE`**. |
| `POST /payments/:orderId/verify` | Bearer. Mock: `{ providerRef?, outcome? }`. Razorpay: `{ razorpayPaymentId?, razorpaySignature? }` from Checkout (a wrong signature is **400**), or `{}` to ask again. The client's claim is a prompt to ask the provider, not an answer. |
| `POST /payments/webhook` | **public**, signature-authenticated. `X-CPSE-Signature: <hex>` = HMAC-SHA256 of the **raw request body** with `PAYMENT_WEBHOOK_SECRET`. Idempotent. Mock provider only: **404** while a real gateway is on. |
| `POST /payments/webhook/razorpay` | **public**, signature-authenticated: `X-Razorpay-Signature` = HMAC-SHA256 of the raw body with `RAZORPAY_WEBHOOK_SECRET` (**404** while that is not set). Acts on `payment.captured`, `order.paid`, `payment.failed`, `refund.created`, `refund.processed`, `refund.failed`; other events are acknowledged. A repeat of a finished `x-razorpay-event-id` changes nothing (`DUPLICATE_EVENT`). |

**An order is never marked paid on a client's say-so.** A cash order is `placed`
immediately. An online order is created as `pending_payment` and becomes `placed`
only when the provider confirms — through the signed webhook or the verify
endpoint. A failed payment leaves the order where it is so the customer can
retry; a cancelled one cancels the order.

Webhook specifics: the signature is over the exact bytes sent, so a
re-serialised body will not verify. A replayed event is a 200 that changes
nothing. An unknown provider reference is also answered **200** — a 4xx would
make a real gateway retry forever.

### Notifications

In-app only, written by the API and polled by the client. There is no create
endpoint: a client cannot manufacture a notification.

| | |
|---|---|
| `GET /notifications` | `?unreadOnly=&page=&limit=` → `{ notifications, unreadCount }`, newest first. |
| `GET /notifications/unread-count` | `{ unreadCount }` — the badge, without fetching the rows. |
| `POST /notifications/:id/read` | No body. Idempotent: an already-read row keeps its original `readAt`. |
| `POST /notifications/read-all` | No body. `{ updated, unreadCount }`. |

Types: `order_placed`, `order_status_changed`, `order_cancelled`,
`payment_succeeded`, `payment_failed`, `khata_updated`. `payload` carries only
deep-link ids — `order_id`, `order_number`, `store_id`. No prices, no addresses,
no phone numbers: this is the most-polled screen in the app.

Emission is tied to the single writer of `orders.status`, so each change is
notified exactly once, whoever caused it. A notification that fails to write is
logged and dropped — it never fails the order that caused it.

### Khata

Store credit, **read-only for customers**. There are no write endpoints at all:
the router mounts only GET verbs, the service exports no writer, RLS grants the
customer `select` and nothing else, and ledger rows are immutable by trigger.
Merchant-side khata administration is out of scope.

| | |
|---|---|
| `GET /khata` | `{ accounts, totalOutstandingPaise }`. |
| `GET /khata/:accountId` | `?page=&limit=` → `{ account, totals, transactions }`. |
| `GET /khata/:accountId/statement` | `?from=&to=&page=&limit=` → `{ account, period, totals, transactions }`. Dates are ISO 8601 with an offset. `to` before `from` is a 422. |

`balancePaise` is signed: positive means the customer owes the store.
`outstandingPaise` and `creditPaise` are the two sides of it, already clamped, so
a client never has to reason about the sign. A statement's `openingPaise` is the
balance carried into the period and `closingPaise` the balance leaving it; with
no `from`, the period starts at the beginning of the ledger and opens at zero.

The account's `balancePaise` comes from the trigger-maintained column rather than
from re-adding the ledger. If those two ever disagreed, the number the store acts
on is the one to show.


### Merchant account

The shopkeeper side uses the same Supabase Auth, but a **shop account and a
customer account are separate logins with separate emails** (MERGE_MAPPING D-2,
revised). A shop account cannot sign in to the customer app or use any customer
route (**403 `SHOP_ACCOUNT`**); a shopkeeper who wants to shop creates a customer
account with another email. Refresh, logout and password reset are the shared
`/auth` endpoints above; sign-in is not.

| | |
|---|---|
| `POST /merchant/auth/register` | **public.** `{ email, password, fullName, phone? }` → **201** `{ merchant, session, emailConfirmationRequired }`. Same rules and wording as `/auth/register`: a taken email is **409**; with email confirmation on, `merchant` and `session` are `null`. |
| `POST /merchant/auth/login` | **public.** `{ email, password }` → `{ merchant, session, roles: ["merchant"] }`. **401** on bad credentials, worded as `/auth/login`. A customer account is **403 `CUSTOMER_ACCOUNT`**, and the session the sign-in opened is ended. A shop sign-up whose merchant profile was never written is finished here. |
| `GET /merchant/me` | Bearer, merchant. `{ merchant, stores: [{ id, name, slug, isPublished, logoUrl }] }`, stores newest first. |
| `PATCH /merchant/me` | Bearer, merchant. `{ fullName?, phone? }` (`phone: null` clears it) → `{ merchant }`. `email` or `id` is a **422**. |

```json
"merchant": { "id": "7c1e…", "email": "owner@shop.in", "fullName": "Ravi Sharma", "phone": "+919876543210", "createdAt": "2026-10-01T09:00:00Z" }
```

**Guards on every `/merchant` route, in order:** no or bad token → **401**; a
malformed id in the path → **422**; not a merchant → **403 `MERCHANT_REQUIRED`**;
a `storeId` that is not yours, or does not exist → **404** (never 403, so a store
id cannot confirm that someone else's store exists); a malformed body → **422**.


### Merchant stores

Every route here is **Bearer, merchant**, and every `:storeId` is the caller's
own store — anyone else's, or one that does not exist, is the same **404**.

| | |
|---|---|
| `GET /merchant/stores` | Bearer, merchant. `{ stores }`, newest first, in every state. |
| `POST /merchant/stores` | Bearer, merchant. `{ name, slug?, description?, shopCategory?, phone?, email?, address?, latitude?, longitude?, timezone? }` → **201** `{ store }`. Created **unpublished**, pickup on, delivery off, cash only, no hours. No `slug` → one made from the name (`sharma-kirana`, then `sharma-kirana-2`, …); a `slug` already used is **409 `SLUG_TAKEN`**. |
| `GET /merchant/stores/:storeId` | Bearer, merchant. `{ store }` |
| `PATCH /merchant/stores/:storeId` | Bearer, merchant. Any subset of the create fields → `{ store }`. `address: null` clears it. `slug` can change only while unpublished — once published it is in shared links and QR codes, so a change is **409**. |
| `DELETE /merchant/stores/:storeId` | Bearer, merchant. `{ confirmName }` — the store's name, typed to confirm → **204**. Permanent: the catalogue, stock history, orders, counter sales, khata and photos go with it. A name that does not match is **422**; an order still in progress is **409** (complete or cancel it first). |
| `POST /merchant/stores/:storeId/publish` | Bearer, merchant. No body → `{ store }`. Missing details are **422 `STORE_INCOMPLETE`**, listed in `details.missing`, with `details.verificationStatus` and `details.publishWhenVerified`; already published is **409**. When verification is among the missing, the request is remembered (`store.publishRequestedAt`) and approving the store publishes it — the owner does not have to come back. Unpublishing clears it. |
| `POST /merchant/stores/:storeId/unpublish` | Bearer, merchant. No body → `{ store }`. Customers get **404** on it again; orders already placed carry on. Not published is **409**. |
| `PUT /merchant/stores/:storeId/hours` | Bearer, merchant. `{ timezone?, openingHours }` → `{ store }`. Replaces the whole week. |
| `PUT /merchant/stores/:storeId/delivery` | Bearer, merchant. `{ pickupEnabled, deliveryEnabled, deliveryFeePaise, minOrderPaise, freeDeliveryThresholdPaise?, deliveryRadiusKm? }` → `{ store }`. At least one of pickup and delivery (**422**). |
| `PUT /merchant/stores/:storeId/payments` | Bearer, merchant. `{ cash, online }`, at least one true → `{ store }`. |

**`openingHours`** — all seven keys (`mon` … `sun`), each a list of up to three
`{ open, close }` windows in 24-hour `HH:MM`. `[]` is a closed day. A window
whose `close` is earlier than its `open` runs past midnight. `timezone` is an
IANA zone (default `Asia/Kolkata`); an unknown one is **422**. This is the same
format the customer store page computes open/closed from.

**`store`** (the merchant's view — includes what customers never see):

```json
"store": {
  "id": "3f2a…", "slug": "sharma-kirana", "name": "Sharma Kirana",
  "description": "Groceries and daily needs", "shopCategory": "grocery",
  "phone": "+919876543210", "email": "sharma@shop.in",
  "address": { "line1": "12 MG Road", "line2": null, "city": "Pune", "state": "MH", "postalCode": "411001", "country": "IN" },
  "latitude": 18.5204, "longitude": 73.8567, "logoUrl": null, "coverImageUrl": null,
  "timezone": "Asia/Kolkata", "openingHours": { "mon": [{ "open": "09:00", "close": "21:30" }], "…": [] },
  "hours": { "isOpen": false, "opensAt": "09:00" },
  "fulfilment": { "pickupEnabled": true, "deliveryEnabled": true, "deliveryFeePaise": 3000, "minOrderPaise": 19900, "freeDeliveryThresholdPaise": 99900, "deliveryRadiusKm": 5 },
  "paymentMethods": { "cash": true, "online": true },
  "isPublished": true, "publicPath": "/store/sharma-kirana",
  "createdAt": "…", "updatedAt": "…"
}
```

`shopCategory`: `grocery`, `pharmacy`, `restaurant`, `bakery`, `electronics`,
`clothing`, `stationery`, `general`, `dairy`, `fruits_vegetables`, `meat_fish`,
`hardware`, `home_kitchen`, `beauty`, `footwear`, `toys_gifts`, `pet_supplies`,
`other` (migration 0047). Every type except `other` has a starter template. `publicPath` is what a "share" or QR-code button
links to.


### Merchant catalogue

Bearer, merchant, on the caller's own store. A category, product or variant id
from another store is the same **404** as one that does not exist.

**Categories** — there is no delete; deactivating hides a category from
customers and leaves its products listed under "all".

| | |
|---|---|
| `GET /merchant/stores/:storeId/categories` | Bearer, merchant. `{ categories }` — inactive ones too, in sort order, each with `productCount`. |
| `POST /merchant/stores/:storeId/categories` | Bearer, merchant. `{ name, description? }` → **201** `{ category }`. Name 1–100 characters, unique in the store ignoring case (**409 `CATEGORY_NAME_TAKEN`**). Added at the end of the order. |
| `PATCH /merchant/stores/:storeId/categories/:categoryId` | Bearer, merchant. `{ name?, description?, coinsExcluded? }` → `{ category }`. `coinsExcluded: true`: customers cannot pay for this category's products with CPSE coins (migration 0058); categories carry `coinsExcluded`. |
| `POST /merchant/stores/:storeId/categories/:categoryId/activate` | Bearer, merchant. No body → `{ category }`. |
| `POST /merchant/stores/:storeId/categories/:categoryId/deactivate` | Bearer, merchant. No body → `{ category }`. |

```json
"category": { "id": "c1…", "name": "Rice & Grains", "slug": "rice-grains", "description": null, "isActive": true, "sortOrder": 2, "productCount": 14, "createdAt": "…", "updatedAt": "…" }
```

**Products and variants.** Every product has at least one variant; price, MRP,
cost, SKU and stock live on the variant. Stock is **never set here** except as a
new variant's `openingQuantity`, which is logged as a `stock_in` — every other
change goes through inventory. Delete archives (migration 0034): the product
leaves every list, the store and the till, and past orders keep pointing at it.
Deactivate to hide it for a while instead.

| | |
|---|---|
| `GET /merchant/stores/:storeId/products` | Bearer, merchant. `?search=&categoryId=&isActive=&lowStock=&page=&limit=` → `{ products }` with pagination `meta`. Inactive products included unless `isActive=true`. `lowStock=true`: some active variant can sell no more than the product's `lowStockThreshold`. |
| `POST /merchant/stores/:storeId/products` | Bearer, merchant. The body below → **201** `{ product }`. One transaction: product, variants, opening stock and images, or nothing. |
| `GET /merchant/stores/:storeId/products/:productId` | Bearer, merchant. `{ product }` |
| `PATCH /merchant/stores/:storeId/products/:productId` | Bearer, merchant. `{ name?, description?, categoryId?, unit?, taxPercent?, trackInventory?, lowStockThreshold?, coinsExcluded?, images? }` → `{ product }`. `categoryId: null` uncategorises; `images` replaces the list. `coinsExcluded: true`: customers cannot pay for it with CPSE coins (migration 0058); products carry `coinsExcluded`. |
| `POST /merchant/stores/:storeId/products/:productId/activate` | Bearer, merchant. No body → `{ product }`. |
| `DELETE /merchant/stores/:storeId/products/:productId` | Bearer, merchant. No body → 204. Archives the product: gone from the merchant's lists, the store and carts; a 404 from then on. Order and stock history keep it. |
| `POST /merchant/stores/:storeId/products/:productId/deactivate` | Bearer, merchant. No body → `{ product }`. Customers still see it, unavailable. |
| `POST /merchant/stores/:storeId/products/:productId/variants` | Bearer, merchant. One variant (below) → **201** `{ product }`. |
| `PATCH /merchant/stores/:storeId/products/:productId/variants/:variantId` | Bearer, merchant. `{ name?, sku?, barcode?, weightGrams?, pricePaise?, mrpPaise?, costPaise? }` → `{ product }`. No stock here. |
| `POST /merchant/stores/:storeId/products/:productId/variants/:variantId/activate` | Bearer, merchant. No body → `{ product }`. |
| `POST /merchant/stores/:storeId/products/:productId/variants/:variantId/deactivate` | Bearer, merchant. No body → `{ product }`. |

```json
{
  "name": "India Gate Basmati Rice", "description": "Aged basmati", "categoryId": "c1…",
  "unit": "kg", "taxPercent": 5, "trackInventory": true, "lowStockThreshold": 5,
  "images": [{ "url": "https://…/rice.jpg", "altText": "Rice bag" }],
  "variants": [
    { "name": "1 kg", "sku": "RICE-1KG", "pricePaise": 12900, "mrpPaise": 14500, "costPaise": 10500, "openingQuantity": 40 },
    { "name": "5 kg", "pricePaise": 59900, "openingQuantity": 10 }
  ]
}
```

- `variants`: 1–50, names different within the product (ignoring case). `sku`
  optional — generated as `SKU-<name letters>-<6 random>` if left out — and
  unique in the store, ignoring case (**409 `SKU_TAKEN`**). `mrpPaise` is never
  below `pricePaise` (**422**). `openingQuantity` needs `trackInventory: true`.
- `unit`: `pcs`, `kg`, `g`, `l`, `ml`, `m`, `cm`, `dozen`, `pack`, `box`, `pair`,
  `set`, `roll`, `plate`, `serving`; default `pcs`. `taxPercent`: 0–100, two
  decimals at most, default 0 — added on top at checkout. At most 10 images,
  http(s) URLs.
- A simple product is one variant; call it `Default` and customers never see a
  picker for it.

```json
"product": {
  "id": "p1…", "slug": "india-gate-basmati-rice", "name": "India Gate Basmati Rice", "description": "Aged basmati",
  "categoryId": "c1…", "categoryName": "Rice & Grains", "unit": "kg", "taxPercent": 5,
  "trackInventory": true, "lowStockThreshold": 5, "isActive": true, "pricePaise": 12900,
  "images": [{ "id": "i1…", "url": "https://…/rice.jpg", "altText": "Rice bag", "sortOrder": 0 }],
  "variants": [{
    "id": "v1…", "name": "1 kg", "sku": "RICE-1KG", "barcode": null, "weightGrams": null,
    "pricePaise": 12900, "mrpPaise": 14500, "costPaise": 10500, "isActive": true, "sortOrder": 0,
    "quantityOnHand": 40, "reservedQuantity": 3, "availableQuantity": 37, "isLowStock": false
  }],
  "stock": { "quantityOnHand": 50, "reservedQuantity": 3, "availableQuantity": 47 },
  "isLowStock": false, "createdAt": "…", "updatedAt": "…"
}
```

`pricePaise` is the cheapest active variant's — what the customer's product card
shows. Stock fields are `null` when `trackInventory` is false. `costPaise` is the
merchant's alone: no customer response carries it, and the public database roles
cannot read the column.


### Merchant inventory

Bearer, merchant, on the caller's own store. Stock is per variant: **on hand**
is on the shelf, **reserved** is held by open orders, and **available = on hand −
reserved** is what can still be sold. Every change is a ledger row and the
ledger is append-only — a mistake is corrected by a new movement, never an edit.
A variant from another store is **404**; one whose product has
`trackInventory: false` is **422 `NOT_TRACKED`**.

| | |
|---|---|
| `GET /merchant/stores/:storeId/inventory/levels` | Bearer, merchant. `{ levels: [{ variantId, quantityOnHand, reservedQuantity }] }` for every variant. Small, for screens that keep stock live; it has its own rate limit (120 a minute) and does not count towards the API limit. |
| `POST /merchant/stores/:storeId/inventory/stock-in` | Bearer, merchant. `{ variantId, quantity, unitCostPaise?, notes? }` → `{ variant, entry }`. `quantity` 1–100000. |
| `POST /merchant/stores/:storeId/inventory/stock-out` | Bearer, merchant. `{ variantId, quantity, reason, notes? }` → `{ variant, entry }`. `reason`: `damaged`, `expired`, `lost`, `returned_to_supplier`, `own_use`, `other`. More than **available** is **422 `INSUFFICIENT_STOCK`** with `details.availableQuantity` — reserved units cannot be taken out. |
| `POST /merchant/stores/:storeId/inventory/adjust` | Bearer, merchant. `{ variantId, newQuantity, reason }` → `{ variant, entry }`. Sets on hand after a physical count; `reason` is required. Below what open orders hold is **422 `BELOW_RESERVED`** with `details.reservedQuantity`; the same number as now is **422**. |
| `GET /merchant/stores/:storeId/inventory/history` | Bearer, merchant. `?variantId=&productId=&movementType=&from=&to=&page=&limit=` → `{ entries }` with pagination `meta`, newest first. `from`/`to` are ISO date-times. Includes the movements orders make. |

There is no separate stock list: `GET …/products` already carries every
variant's on hand, reserved and available.

```json
"variant": { "id": "v1…", "productId": "p1…", "productName": "India Gate Basmati Rice", "name": "1 kg", "sku": "RICE-1KG",
             "quantityOnHand": 40, "reservedQuantity": 3, "availableQuantity": 37, "isLowStock": false },
"entry": {
  "id": "l1…", "movementType": "order_reserved",
  "productId": "p1…", "productName": "India Gate Basmati Rice", "variantId": "v1…", "variantName": "1 kg", "sku": "RICE-1KG",
  "onHandChange": 0, "reservedChange": 2, "onHandAfter": 40, "reservedAfter": 3, "availableAfter": 37,
  "unitCostPaise": null, "reason": null, "notes": null,
  "reference": { "type": "order", "id": "o1…", "number": "CPSE-261002-65U5NC" },
  "performedBy": { "type": "customer", "id": "u1…" },
  "createdAt": "…"
}
```

`movementType`: `stock_in`, `stock_out`, `adjustment`, `order_reserved`,
`order_released`, `order_fulfilled` (later `sale`, `purchase`). `reference` is
`null` for the merchant's own movements. `performedBy.type` is `merchant`,
`customer` or `system`; releases and completions are `system`, and the order's
own history says who changed its status.


### Merchant orders

Bearer, merchant, on the caller's own store. An order of another store is
**404**, whichever store path it is asked through. The states are the ones in
*Orders* above, and every action goes through the same single writer as the
customer's cancel — so **the customer is notified of every merchant action**,
and stock is released or taken off the shelf with it (see *Stock*).

| | |
|---|---|
| `GET /merchant/stores/:storeId/orders` | Bearer, merchant. `?status=&fulfilmentMode=&from=&to=&page=&limit=` → `{ orders, counts }` with pagination `meta`, newest first. `status` takes a comma list (`placed,accepted`). Orders still waiting for online payment are left out unless asked for by name. `counts` is per status, for tab badges. |
| `GET /merchant/stores/:storeId/orders/:orderId` | Bearer, merchant. `{ order }` |
| `POST /merchant/stores/:storeId/orders/:orderId/accept` | Bearer, merchant. No body. `placed → accepted`. |
| `POST /merchant/stores/:storeId/orders/:orderId/reject` | Bearer, merchant. `{ reason? }` (≤ 300). `placed` or `accepted → rejected`; the stock comes back and the customer sees the reason. |
| `POST /merchant/stores/:storeId/orders/:orderId/status` | Bearer, merchant. `{ status }`: `preparing` (from accepted), then `ready_for_pickup` for a pickup order or `out_for_delivery` for a delivery order — never the other one. |
| `POST /merchant/stores/:storeId/orders/:orderId/complete` | Bearer, merchant. No body. `ready_for_pickup` or `out_for_delivery → completed`; the stock leaves the shelf. |
| `POST /merchant/stores/:storeId/orders/:orderId/cancel` | Bearer, merchant. `{ reason }`, 3–300 characters. From `accepted` onwards — a `placed` order is rejected instead. The stock comes back. |
| `POST /merchant/stores/:storeId/orders/:orderId/items/:itemId/unavailable` | Bearer, merchant. `{ quantityLeft? }` (default 0 = none of it). The shop could not pack this line, or only `quantityLeft` of it. Only while `placed`, `accepted` or `preparing` (else **409**); `quantityLeft` must be below what was ordered (**422 `BAD_QUANTITY`**). The order carries on: the missing quantity's stock hold is released, the bill is recomputed, a prepaid difference is refunded at once (an `adjustment` refund; khata is credited), the line's share of any CPSE coin discount comes off the discount and goes back to the wallet as coins (0062; the same for a substituted line), and the customer is told and may cancel the rest. A line with nothing left moves to `unavailableItems`; a partly packed line keeps `orderedQuantity`. If nothing at all is left, the order is rejected (`placed`) or cancelled instead. → `{ order }` with `items[].orderedQuantity`, `items[].unavailableQuantity`, `unavailableItems`, `itemsChangedAt`, `canChangeItems`. |

All actions answer `{ order }`. Anything not in the order's `allowedActions` is
**409 `CONFLICT`** with `details: { status, action }`. An order in
`pending_payment` has no actions — only a confirmed payment moves it.

**Show the buttons `allowedActions` lists**; the server works them out from the
state and the fulfilment mode, so the screen never re-implements the rules.
Values: `accept`, `reject`, `cancel`, `complete`, `status:preparing`,
`status:ready_for_pickup`, `status:out_for_delivery`.

```json
"order": {
  "id": "o1…", "orderNumber": "CPSE-261002-65U5NC",
  "status": "accepted", "statusLabel": "Accepted by the store", "paymentStatus": "pending", "paymentMethod": "cash",
  "fulfilmentMode": "delivery",
  "allowedActions": ["status:preparing", "reject", "cancel"],
  "customer": { "id": "u1…", "name": "Jane Doe", "phone": "+919812345678" },
  "customerNote": "Ring the bell twice", "cancellationReason": null,
  "totals": { "subtotalPaise": 25800, "discountPaise": 0, "deliveryFeePaise": 3000, "taxPaise": 1290, "totalPaise": 30090 },
  "itemCount": 1,
  "deliveryAddress": { "recipientName": "Jane Doe", "phone": "+919812345678", "line1": "…", "city": "Pune", "postalCode": "411001" },
  "items": [{
    "id": "oi1…", "productId": "p1…", "variantId": "v1…", "productName": "India Gate Basmati Rice", "variantName": "1 kg", "sku": "RICE-1KG",
    "quantity": 2, "unitPricePaise": 12900, "lineSubtotalPaise": 25800, "taxPercent": 5, "taxPaise": 1290, "lineTotalPaise": 27090
  }],
  "history": [
    { "status": "placed", "changedBy": "customer", "note": null, "at": "…" },
    { "status": "accepted", "changedBy": "store", "note": null, "at": "…" }
  ],
  "placedAt": "…", "acceptedAt": "…", "completedAt": null, "cancelledAt": null, "updatedAt": "…"
}
```

List rows are the same object without `deliveryAddress`, `items` and `history`.


### Merchant photos, holidays, sales and dashboard

Bearer, merchant, on the caller's own store.

**Photos** are uploaded as `multipart/form-data` with one field named `file`:
JPEG, PNG or WebP, at most 5 MB (**413** above). The type is read from the
file's own bytes, so a renamed file is **422 `IMAGE_INVALID`**. Photos are
stored in Supabase Storage under a fresh random name and served from a public
URL; a replaced or removed photo the app stored is deleted.

| | |
|---|---|
| `POST /merchant/stores/:storeId/logo` | Bearer, merchant. Multipart `file` → `{ store }` with the new `logoUrl`. |
| `POST /merchant/stores/:storeId/cover` | Bearer, merchant. Multipart `file` → `{ store }` with the new `coverImageUrl`. |
| `POST /merchant/stores/:storeId/products/:productId/images` | Bearer, merchant. Multipart `file` → **201** `{ product }`, the photo added last. At most 10 (**422 `IMAGE_LIMIT`**). The first photo is what customers see on the product card. |
| `DELETE /merchant/stores/:storeId/products/:productId/images/:imageId` | Bearer, merchant. → `{ product }`. A photo of another product is **404**. |

**Holidays** close the store for the whole day, in its own timezone, whatever
its weekly hours say. The customer store page shows it closed, and `opensAt` /
`opensOnDate` skip to the next working day.

| | |
|---|---|
| `GET /merchant/stores/:storeId/holidays` | Bearer, merchant. `{ holidays: [{ id, date, reason }] }` — today's and later, in date order. |
| `POST /merchant/stores/:storeId/holidays` | Bearer, merchant. `{ date: "YYYY-MM-DD", reason? }` → **201** `{ holiday }`. Today or later; a date already listed is **409**. |
| `DELETE /merchant/stores/:storeId/holidays/:holidayId` | Bearer, merchant. **204**. |

**Counter (POS) sales** — a walk-in customer paying at the till. Priced by the
same engine as an order (tax per line, on top), and it sells only what is
**available**, so it never takes stock an online order holds. The stock leaves
the shelf at once and the movement is in the stock history as `sale`. An item
with no product can be typed in with its name and price (tax included; no stock
moves). A customer may pay part of the bill: the balance stays on the bill and is
paid later. Every payment is its own permanent row. Typed-in items, part payment
and later payments need migration 0069; before it they are **409 `NOT_READY`**.

| | |
|---|---|
| `POST /merchant/stores/:storeId/sales` | Bearer, merchant. **Send `Idempotency-Key`.** `{ items: [{ variantId, quantity } or { name, pricePaise, quantity }], paymentMethod: cash\|upi\|card\|other, paidPaise? (default: the whole bill), expectedTotalPaise? (the total shown at the till; only checked), customerName?, customerPhone?, discountPaise?, notes? }` → **201** `{ sale, replayed: false }`; a replayed key is **200** with the first sale. Each variant once. Not enough available is **422 `INSUFFICIENT_STOCK`** with `details: { productName, availableQuantity }`; a discount above the bill is **422 `DISCOUNT_TOO_LARGE`**; more received than the bill is **422 `PAYMENT_TOO_LARGE`**; a part payment without `customerPhone` is **422 `CUSTOMER_REQUIRED`**; above ₹2,14,74,836.47 is **422 `BILL_TOO_LARGE`**; `expectedTotalPaise` no longer right is **409 `TOTAL_CHANGED`** with `details.totalPaise`; the same key with a different bill is **409 `BILL_ALREADY_SAVED`** with `details.saleId`. |
| `POST /merchant/stores/:storeId/sales/:saleId/payments` | Bearer, merchant. **`Idempotency-Key` required.** `{ amountPaise, paymentMethod }` → **201** `{ sale, replayed: false }`; a replayed key is **200**. More than is owed: **422 `PAYMENT_TOO_LARGE`** with `details.balancePaise`; already paid, or the key used for a different payment: **409**. |
| `POST /merchant/stores/:storeId/sales/:saleId/payments/:paymentId/reverse` | Bearer, merchant. Undoes a payment entered by mistake with a new negative row; the money is owed again. Asking twice undoes it once → `{ sale }`. |
| `GET /merchant/stores/:storeId/sales` | Bearer, merchant. `?from=&to=&due=true&page=&limit=` (`due`: only bills with a balance) → `{ sales }` with pagination `meta`, newest first, without `items`. |
| `GET /merchant/stores/:storeId/sales/:saleId` | Bearer, merchant. `{ sale }` |

```json
"sale": {
  "id": "s1…", "invoiceNumber": "INV-000001", "paymentMethod": "upi",
  "customerName": "Walk-in", "customerPhone": null, "notes": null,
  "totals": { "subtotalPaise": 20000, "discountPaise": 0, "taxPaise": 1000, "totalPaise": 21000 },
  "payment": { "status": "paid", "paidPaise": 21000, "balancePaise": 0 },
  "payments": [{ "id": "p1…", "amountPaise": 21000, "paymentMethod": "upi", "reversesId": null, "at": "…" }],
  "itemCount": 1,
  "items": [{ "productName": "Basmati Rice", "variantName": null, "sku": "RICE-1", "quantity": 2, "unitPricePaise": 10000, "lineSubtotalPaise": 20000, "taxPercent": 5, "taxPaise": 1000, "lineTotalPaise": 21000 }],
  "createdAt": "…"
}
```

Invoice numbers count up per store: `INV-000001`, `INV-000002`, …

**Dashboard**

| | |
|---|---|
| `GET /merchant/stores/:storeId/dashboard` | Bearer, merchant. `{ dashboard }` below. |

```json
"dashboard": {
  "date": "2026-10-02",
  "today": { "ordersCount": 4, "ordersRevenuePaise": 120500, "salesCount": 6, "salesRevenuePaise": 84000 },
  "openOrders": { "placed": 2, "accepted": 1, "preparing": 0, "ready": 1 },
  "lowStock": [{ "productId": "p1…", "productName": "Basmati Rice", "variantId": "v1…", "variantName": "1 kg", "sku": "RICE-1", "availableQuantity": 3, "lowStockThreshold": 5 }],
  "recentOrders": [{ "id": "o1…", "orderNumber": "CPSE-…", "status": "placed", "statusLabel": "Order placed", "fulfilmentMode": "pickup", "totalPaise": 30090, "placedAt": "…" }]
}
```

"Today" is the store's own local day. Orders count when placed today and not
cancelled, rejected or still unpaid. `ready` covers ready for pickup and out for
delivery. Low stock lists variants of counted, active products that can sell no
more than their product's threshold, fewest first.

### Refunds (paid cancellations)

A paid order that ends **cancelled** or **rejected** — by the customer, the
store, or the system — opens a refund in the same database transaction as the
status change (migration 0038). The refund is linked to the order **and** the
payment it returns; there is at most one live refund per payment, so a retried
request or a replayed webhook can never refund twice.

| Refund `status` | Meaning |
|---|---|
| `initiated` | Opened; not yet accepted by the payment partner. |
| `processing` | The payment partner has accepted it and is moving the money. |
| `refunded` | Confirmed — by the payment partner (webhook or status lookup), by the khata credit entry, or by the merchant handing cash back. Only now do the payment and the order say `refunded`. |
| `failed` | Not completed; `failureReason` says why. The store can retry. |

`method` is `provider` (back to the card/UPI/bank), `khata_credit` (a separate
credit entry in the customer's khata at the store — settled at once, the
original charge is never edited) or `cash`. A payment that arrives **after** its
order was cancelled is refunded automatically.

Customers see the refund on `GET /orders/:id` (`order.refund`, with its
`events` timeline and `nextStep`) and on the receipt. Before cancelling,
`order.cancellation` states the rule, whether the order can be cancelled, and
`refundOnCancelPaise`.

| | |
|---|---|
| `GET /merchant/stores/:storeId/refunds` | Bearer, merchant. `?status=initiated,processing&page=&limit=` → `{ refunds }` (each with `orderNumber`), newest first. |
| `GET /merchant/stores/:storeId/refunds/:refundId` | Bearer, merchant. `{ refund }` with its `events`. |
| `POST /merchant/stores/:storeId/refunds/:refundId/retry` | Bearer, merchant. No body. A `failed` gateway refund is sent again → `{ refund }`. Anything else is **409**, also when the money has since gone back with another refund of the order; a non-gateway refund is **422 `NOT_A_GATEWAY_REFUND`**. |
| `POST /merchant/stores/:storeId/refunds/:refundId/confirm-cash` | Bearer, merchant. `{ note? }`. Records that a cash refund was handed back → `{ refund }`. Not a cash refund: **422 `NOT_A_CASH_REFUND`**. |

Refund webhooks arrive on `POST /payments/webhook` with
`{ event: "refund.processing" | "refund.processed" | "refund.failed", providerRefundRef, eventId?, failureReason? }`,
signed like payment events. Replays (same `eventId`) and out-of-order events (a
`processing` after `refunded`) are acknowledged with **200** and ignored.

```json
"refund": {
  "id": "r1…", "orderId": "o1…", "paymentId": "p1…",
  "status": "processing", "statusLabel": "Refund processing",
  "amountPaise": 38850, "currency": "INR",
  "method": "provider", "methodLabel": "To your original payment method",
  "reference": "mock_rfnd_…", "reason": "Out of stock", "initiatedBy": "store",
  "failureReason": null, "attempts": 1,
  "initiatedAt": "…", "processingAt": "…", "refundedAt": null, "failedAt": null,
  "nextStep": "We have asked the payment partner to return your money. …",
  "isFinal": false,
  "events": [{ "fromStatus": null, "toStatus": "initiated", "label": "Refund initiated", "source": "system", "note": "…", "at": "…" }]
}
```

### Merchant khata

Bearer, merchant, on the caller's own store. The khata is the merchant's
credit ledger with a customer. Entries are **never edited or deleted**: a
mistake is corrected by a reversal entry that points at it, and every entry
records who made it. Outstanding and overdue amounts are computed from the
ledger, oldest charges settled first.

| | |
|---|---|
| `PUT /merchant/stores/:storeId/khata-settings` | Bearer, merchant. `{ khataEnabled?, khataDueDays? }` → `{ settings }`. `khataEnabled` lets customers with a credit limit choose **khata** at checkout. |
| `GET /merchant/stores/:storeId/khata` | Bearer, merchant. `?search=&status=all\|outstanding\|overdue` → `{ accounts, summary: { accountCount, outstandingPaise, overduePaise } }`. |
| `POST /merchant/stores/:storeId/khata` | Bearer, merchant. `{ customerId \| email \| phone, creditLimitPaise?, notes? }` → **201**. `customerId` must have ordered from the store; an email or phone must match exactly one customer (**422 `CUSTOMER_NOT_FOUND`**). One account per customer per store (**409**). |
| `GET /merchant/stores/:storeId/khata/:accountId` | Bearer, merchant. `{ account, totals, openCharges, transactions, reminders }`. |
| `PATCH /merchant/stores/:storeId/khata/:accountId` | Bearer, merchant. `{ creditLimitPaise?, isActive?, notes?, remindersEnabled? }`. A closed account still takes payments and corrections. |
| `POST /merchant/stores/:storeId/khata/:accountId/entries` | Bearer, merchant. **Send `Idempotency-Key`.** `{ kind: charge\|payment\|adjustment, amountPaise, description?, dueDate?, paymentMethod?, direction?, orderId? }` → **201** `{ transaction, replayed, account }`. A charge gets `dueDate` (default: today + the store's `khataDueDays`); an adjustment needs `direction` and a reason (**422 `REASON_REQUIRED`**). |
| `POST /merchant/stores/:storeId/khata/:accountId/entries/:transactionId/reverse` | Bearer, merchant. `{ reason }` → **201**. Adds the opposite entry for the same amount, linked to the original. Already reversed: **409**; a reversal cannot be reversed: **422 `CANNOT_REVERSE_REVERSAL`**. |
| `POST /merchant/stores/:storeId/khata/:accountId/reminders` | Bearer, merchant. `{ note? }` → **201**. Records a snapshot of what is owed and notifies the customer. Nothing owed: **422 `NOTHING_OUTSTANDING`**; reminders off: **422 `REMINDERS_OFF`**. |
| `GET /merchant/stores/:storeId/khata/:accountId/statement` | Bearer, merchant. `?from=&to=&page=&limit=` → opening, debits, credits, closing for the period. |

**Paying on khata.** `POST /orders` accepts `paymentMethod: "khata"` when the
store has `khataEnabled` and the customer has an active account with a credit
limit. The charge is written in the same transaction as the order and must fit
the limit (**422 `KHATA_LIMIT_EXCEEDED`** with `details.availablePaise`; no
credit: **422 `KHATA_UNAVAILABLE`**). Cancelling such an order credits the
amount back as a separate, linked `refund_credit` entry.

### Merchant notifications

The store's inbox: new orders, refunds that completed or failed, low stock,
expiring batches, customer messages.

| | |
|---|---|
| `GET /merchant/stores/:storeId/notifications` | Bearer, merchant. `?unreadOnly=&page=&limit=` → `{ notifications, unreadCount }`, newest first. |
| `POST /merchant/stores/:storeId/notifications/read-all` | Bearer, merchant. No body → `{ updated, unreadCount }`. |
| `POST /merchant/stores/:storeId/notifications/:notificationId/read` | Bearer, merchant. No body → `{ notification }`. Idempotent. |

### Store verification (KYC)

A store is **verified before it is published** (migration 0039; the database
refuses `is_published = true` on an unverified store, behind the API's own
check — `POST …/publish` lists `verification` in `details.missing`). A reviewer
revoking a verification unpublishes the store at once.

| `verificationStatus` | Meaning |
|---|---|
| `not_submitted` | Details and documents can be edited. |
| `pending` | Submitted; locked while a reviewer looks at it. |
| `verified` | Approved. The store may be published. |
| `rejected` | `rejectionReason` says what to fix; editable again, then resubmitted. |

Documents go to a **private** bucket: JPEG, PNG, WebP or PDF, at most 5 MB,
type read from the bytes (**422 `DOCUMENT_INVALID`**), images re-encoded so
their metadata (GPS, camera) is dropped. A document is never a public URL; the
owner or a reviewer gets a link valid for 5 minutes. No identity number is
collected as text — mask the Aadhaar number on an Aadhaar card.

Required to submit: legal name, business type, owner name and phone, a shop
photo, identity proof and address proof — plus a GSTIN and the GST certificate
when `gstApplicable` (**422 `VERIFICATION_INCOMPLETE`** with
`details.missing`).

| | |
|---|---|
| `GET /merchant/stores/:storeId/verification` | Bearer, merchant. `{ verification: { status, statusLabel, isEditable, details, documents, requiredDocuments, missing, rejectionReason, reviewNote, events } }`. |
| `PUT /merchant/stores/:storeId/verification` | Bearer, merchant. `{ legalName?, businessType?, gstApplicable?, gstin?, ownerName?, ownerPhone?, ownerEmail?, businessAddress? }`. While `pending` or `verified`: **409**. |
| `POST /merchant/stores/:storeId/verification/documents/:docType` | Bearer, merchant. Multipart `file` → **201**. `docType`: `gst_certificate`, `shop_photo`, `identity_proof`, `business_proof`, `address_proof`, `other`. Replaces the current one of that type; the old one stays on record. |
| `DELETE /merchant/stores/:storeId/verification/documents/:documentId` | Bearer, merchant. Withdraws a document before submission. |
| `GET /merchant/stores/:storeId/verification/documents/:documentId/url` | Bearer, merchant. `{ document, url, expiresInSeconds }`. |
| `POST /merchant/stores/:storeId/verification/submit` | Bearer, merchant. No body → `pending`. |

### WhatsApp store manager

A shop owner links one WhatsApp number and then runs the shop by messaging the
CPSE business number: open orders, order actions, sales, stock, closing for the
day, and new-order alerts. Built on Meta's WhatsApp Cloud API
(`WHATSAPP_PROVIDER=meta`); with `none` everything works but nothing is sent —
each outgoing message is recorded as skipped. Set-up: `docs/implementation/WHATSAPP.md`.

**Linking proves the number.** `POST /merchant/whatsapp/link` returns a 6-digit
code (15 minutes, 5 tries). The link becomes active only when `LINK <code>`
arrives *from that number*. Until then nothing that number sends is acted on.

| | |
|---|---|
| `GET /merchant/whatsapp` | Bearer, merchant. `{ whatsapp: { configured, businessNumber, chatLink, link: { phone, status: "pending"\|"active", notifyOrders, activeStoreId, linkedAt, lastMessageAt } \| null } }`. |
| `POST /merchant/whatsapp/link` | Bearer, merchant. `{ phone }` (any format; a bare 10-digit Indian mobile gets 91) → **201** `{ linking: { phone, code, message: "LINK 123456", expiresAt, chatLink, status } }`. `chatLink` opens WhatsApp with the message ready. A number linked to another account: **409 `PHONE_TAKEN`**. Calling again issues a new code. |
| `PATCH /merchant/whatsapp` | Bearer, merchant. Any of `{ notifyOrders, activeStoreId }` (the shop messages are about; must be yours, else **404**). No link: **404**. |
| `DELETE /merchant/whatsapp/link` | Bearer, merchant. The number stops managing the shop at once. → `{ whatsapp }`. |
| `GET /whatsapp/webhook` | **public.** Meta's registration check: answers `hub.challenge` as text when `hub.verify_token` equals `WHATSAPP_VERIFY_TOKEN`, else **403**. |
| `POST /whatsapp/webhook` | **public.** Meta's message delivery. Refused (**403**) unless `X-Hub-Signature-256` is the HMAC-SHA256 of the exact body with `WHATSAPP_APP_SECRET`. Always **200** otherwise, so Meta does not retry; a message id seen before is ignored. |

What a linked number can send (any case; order codes are the last part of the
order number, e.g. `7UWQ4T` for `CPSE-261114-7UWQ4T`):

| Message | Does |
|---|---|
| `hi`, `help`, `menu` | The commands, and a tap-to-choose menu |
| `orders` | Open orders, oldest first, each tappable |
| `order 7UWQ4T` | The order's lines, customer and total, with buttons for what it allows now |
| `accept`, `preparing`, `ready`, `dispatch`, `done` + code | Moves the order on (`ready` steps through preparing when needed) |
| `reject`, `cancel` + code [+ reason] | Asks first, with a Yes button; the customer gets the reason |
| `missing` + code, or the **Item missing** button | Pick the item the shop cannot pack, then *None available* or *Only N−1*; the order goes ahead with the rest, exactly as `POST …/items/:itemId/unavailable`. Offered only until the order is ready |
| `sales`, `sales yesterday`, `sales week` | Online orders and counter sales, with totals |
| `stock rice`, `low stock` | What can be sold; what is at or under its alert level |
| `add 10 rice` | Stock received — confirms the product first (a list when several match) |
| `close today`, `open today` | Adds or removes today as a holiday |
| `shop` | Switch shop, for an owner with several |
| `unlink` | Stops this number (asks first) |

Order actions go through the same rules as the app (`allowedActions`), so the
customer is told of each change. A suspended account gets no answers but a
notice. New orders alert the owner (buttons: Accept, Reject, View) while
`notifyOrders` is on; outside WhatsApp's 24-hour window this needs an approved
template (`WHATSAPP_ORDER_TEMPLATE`), and without one the alert is recorded as
skipped with that reason.

**Roles and permissions (migration 0051).** Every admin has a role; every
admin route checks one permission on the server (**403** otherwise). Admins
that existed before 0051 are super admins.

| Role | Permissions |
|---|---|
| `super_admin` | all, including `admins.manage` |
| `operations` | `overview.view`, `stores.view`, `stores.review`, `stores.unpublish`, `accounts.view`, `support.handle`, `log.view`, `rewards.view`, `delivery.view`, `delivery.manage`, `riders.manage` |
| `finance` | `overview.view`, `stores.view`, `accounts.view`, `log.view`, `rewards.view`, `rewards.configure`, `rewards.adjust`, `vouchers.manage`, `reconciliation.view`, `delivery.view`, `payouts.manage` |
| `support` | `overview.view`, `stores.view`, `accounts.view`, `accounts.suspend`, `support.handle`, `log.view`, `rewards.view`, `delivery.view` |

Route permissions: verification → `stores.review`; overview → `overview.view`;
stores → `stores.view` / unpublish `stores.unpublish`; accounts →
`accounts.view` / suspend, reinstate `accounts.suspend`; support →
`support.handle`; log → `log.view`; rewards reads → `rewards.view`, settings
→ `rewards.configure`, wallet adjust/suspend/reinstate → `rewards.adjust`;
team → `admins.manage`.

| | |
|---|---|
| `GET /admin/admins` | `admins.manage`. `{ admins: [{ id, email, fullName, role, roleLabel, permissions, since }], roles: [{ role, label, permissions }] }`. |
| `POST /admin/admins` | `admins.manage`. `{ email, role }` — an existing customer-app account, not a shop account, not suspended, not already an admin (**409**); unknown email **404**. → **201** with the list. Logged. |
| `PATCH /admin/admins/:adminId` | `admins.manage`. `{ role, reason }`. Not yourself (**403**); never the last super admin (**409 `LAST_SUPER_ADMIN`**). Logged with from/to. |
| `DELETE /admin/admins/:adminId` | `admins.manage`. `{ reason }`. Same rules. Logged. |

### Platform rewards — CPSE coins

A platform-owned coin wallet for every customer, across every shop (migration
0050; spec *Delivery Network & Rewards*, section 2). Separate from each shop's
own loyalty points, which are unchanged. Phase 1 covers earning, the return
window, expiry, refund reversals and admin tools; redeeming coins (checkout,
Hubble vouchers) is Phase 2.

**How coins move.** The ledger is append-only; balances change only through
`post_reward_entry` under a row lock, and every entry has a unique idempotency
key, so a replayed event never credits twice.
- **Earn:** when an order reaches `completed`: `earnCoinsPer100` for every full
  ₹100 of items after discounts (not delivery, not GST), if at least
  `minOrderPaiseToEarn`, at most `maxCoinsPerOrder`, unless the shop type is in
  `excludedShopCategories`. Plus `firstOrderBonus` on the customer's first
  completed order anywhere, and `milestoneBonus` on their `milestoneOrders`-th.
  Cancelled and rejected orders never earn.
- **Pending:** with `pendingDays` > 0 earned coins wait (return window), then an
  hourly job makes them usable.
- **Expiry:** with `expiryDays`, a daily job expires coins oldest-first, less
  what was already spent, expired or taken back.
- **Reversal:** any refund on an order that earned coins takes back its share
  (all of it for a cancellation refund), once per refund, from pending first.
  Available may go below zero if the coins were already spent; nothing can be
  redeemed until it is positive again.

| | |
|---|---|
| `GET /me/rewards` | Bearer, customer. `{ wallet: { available, pending, reserved, lifetimeEarned, lifetimeRedeemed, lifetimeExpired, availableValuePaise, redemptionSuspended, redemptionSuspendedReason, expiringSoon: { coins, on } \| null }, programme: { isActive, earnCoinsPer100, coinValuePaise, firstOrderBonus, milestoneOrders, milestoneBonus, pendingDays, expiryDays, minOrderPaiseToEarn } }`. A customer with no wallet yet gets zeros. |
| `GET /me/rewards/ledger` | Bearer, customer. Paged, newest first. `{ entries: [{ id, kind, label, coins, change, pending, availableAfter, pendingAfter, reason, order: { id, orderNumber } \| null, store: { id, name } \| null, availableAt, expiresAt, byAdmin, at }] }`. `change` is the signed effect on the usable balance. |
| `GET /admin/rewards/settings` | Bearer, admin. `{ settings }` (the fields above plus `isActive`, `excludedShopCategories`). The programme starts **off**. |
| `PUT /admin/rewards/settings` | Bearer, admin. Any of `{ isActive, earnCoinsPer100 (0–1000), coinValuePaise (1–100000), minOrderPaiseToEarn, maxCoinsPerOrder\|null, firstOrderBonus, milestoneOrders (2–1000)\|null, milestoneBonus, pendingDays (0–90), expiryDays (30–3650)\|null, excludedShopCategories }`. A milestone needs both parts (**422 `INVALID_REWARD_SETTINGS`**). Every change is logged with from/to values. |
| `GET /admin/rewards/city-rules` | Bearer, admin (`rewards.view`). Coin rules per city (migration 0063) → `{ rules: [{ city, earningEnabled, earnCoinsPer100, minOrderPaiseToEarn, maxCoinsPerOrder, redemptionEnabled, maxRedeemPercent, minOrderPaiseToRedeem, maxRedeemCoinsPerOrder, maxRedeemPaisePerOrder, shops, updatedAt }], cities: [{ city, shops }] }`. A city is the shop's city, trimmed and lower-cased; `null` keeps the platform setting. An order earns, and checkout limits coins, by the rules of its shop's city. Coin value, pending/expiry days, excluded shop types, bonuses, referrals and vouchers stay platform-wide. |
| `PUT /admin/rewards/city-rules` | Bearer, admin (`rewards.configure`). `{ city }` plus any of the fields above (each a value or `null` to use the platform setting) → `{ rule }`. Creates the city's row if needed. Out of range → **422**. Logged with from/to values. |
| `DELETE /admin/rewards/city-rules?city=` | Bearer, admin (`rewards.configure`). The city goes back to the platform rules → `{ removed: true }`; no rules for it → **404**. Logged. |
| `GET /admin/rewards/analytics` | Bearer, admin (`rewards.view`). `?from=YYYY-MM-DD&to=YYYY-MM-DD` (India dates, at most 92 days; otherwise **422**). Reward analytics (migration 0067) → `{ from, to, coinValuePaise, totals: { earned, bonus, campaign, usedAtShops, returnedAtShops, usedForVouchers, returnedForVouchers, reversed, expired, adjustedIn, adjustedOut, ordersEarning, ordersWithCoins, coinDiscountPaise, coinDiscountPlatformPaise, coinDiscountMerchantPaise, voucherValuePaise, couponUses, couponUsesReversed, couponDiscountPaise, couponWaivedDeliveryPaise }, byCity: [place], byShopType: [place], byDay: [{ day, given, used, expired }], coinCampaigns: [{ id, name, kind, fundedBy, storeName, startsAt, endsAt, isActive, approved, givenCoins, givenValuePaise, takenBackCoins, customers, orders, budgetCoins, spentCoins, leftCoins }], couponCampaigns: [{ id, name, fundedBy, storeName, startsAt, endsAt, isActive, uses, givenPaise, budgetPaise, spentPaise, leftPaise }], coupons: [top 20 by amount given] }`. A place: `{ key, earned, bonus, campaign, used, reversed, ordersEarning, ordersWithCoins, coinDiscountPaise, couponUses, couponDiscountPaise, couponWaivedDeliveryPaise }`, keyed by the shop's city (lower-cased) or shop type. Ledger rows count on the day they were written; rows with no shop (referral bonus, vouchers, expiry, adjustments) are only in the totals. Coin discount money comes from the funding records of orders not called off; voucher value is face value of orders not failed; coupons count uses still applied. Campaigns are those whose dates overlap the period or that gave coins in it, with their whole budget (coupon campaigns: the counter checkout enforces). Totals only, no customer details. |
| `GET /admin/rewards/campaigns` | Bearer, admin (`rewards.view`). `?scope=cpse|shops|all&state=running|upcoming|paused|awaiting_approval|ended|all`. Coin campaigns (migration 0060) → `{ campaigns: [campaign], ready }`; `ready: false` until 0060 is run. A campaign: `{ id, name, description, kind ('multiplier' | 'bonus'), multiplier, bonusCoins, minOrderPaise, shopCategories, cities, store: { id, name } | null, fundedBy ('cpse' | 'shop'), budgetCoins, maxPerCustomer, startsAt, endsAt, isActive, approved, state ('upcoming' | 'running' | 'paused' | 'awaiting_approval' | 'ended'), spent: { coins, remainingCoins, valuePaise, customers, orders }, createdAt }`. `spent.coins` is coins given less those refunds took back; `spent.valuePaise` is what they were worth when given (owed by the shop for a shop campaign). |
| `POST /admin/rewards/campaigns` | Bearer, admin (`rewards.configure`). A CPSE campaign, paid by CPSE. Required `name, kind, budgetCoins, startsAt, endsAt` (ISO with offset; start not in the past, at most a year long); `multiplier` (1.1–5, the normal coins × this; the extra part is given) for `multiplier`, `bonusCoins` (1–100,000 per order) for `bonus`; optional `description, minOrderPaise, maxPerCustomer, shopCategories, cities` (null = all). Coins go to completed orders **placed** while it runs (and before any switch-off), through the coin ledger (return window, expiry and refund reversal as normal), until the budget is used: the last order gets what is left. Campaigns stack, and campaign coins are not limited by the programme's per-order maximum (each campaign has its own budget). The per-customer limit counts every grant, refunded or not. Expired coins still count as spent. Needs CPSE coins on. **422 `INVALID_CAMPAIGN`**; **409** before migration 0060. Logged. → 201 `{ campaign }`. |
| `PATCH /admin/rewards/campaigns/:campaignId` | Bearer, admin (`rewards.configure`). Any create field plus `isActive`, and `approved` for a shop's campaign. Once started, only `name, description, endsAt, budgetCoins, isActive` can change (**409** otherwise); the budget cannot go below what was given (**422**); an ended campaign cannot change (**409**). A shop's campaign: only `approved` and `isActive` (**409** otherwise); it gives nothing until approved, and a shop cannot switch back on one CPSE switched off. Logged. → `{ campaign }`. |
| `GET /admin/rewards/summary` | Bearer, admin. `{ summary: { isActive, coinValuePaise, issued, adjustedIn, adjustedOut, reversed, expired, redeemed, outstanding, liabilityPaise, wallets } }` — `liabilityPaise` is what outstanding coins are worth today. |
| `GET /admin/rewards/wallets` | Bearer, admin. `?search=` name, email or phone (else most recently changed wallets). Paged. `{ wallets: [{ customer, wallet }] }`. |
| `GET /admin/rewards/wallets/:customerId` | Bearer, admin. Paged ledger. `{ customer, wallet, entries }`. |
| `POST /admin/rewards/wallets/:customerId/adjust` | Bearer, admin. `{ coins (±, not 0), reason (3–300), idempotencyKey? }`. Credit or debit usable coins; a debit beyond what is usable is **409 `INSUFFICIENT_COINS`**. The same `idempotencyKey` applies once. Logged (`reward_coins_credited`/`_debited`). |
| `POST /admin/rewards/wallets/:customerId/suspend` | Bearer, admin. `{ reason }`. Stops redemption (earning carries on). Already suspended: **409**. Logged. |
| `POST /admin/rewards/wallets/:customerId/reinstate` | Bearer, admin. `{ reason }`. Not suspended: **409**. Logged. |

The customer order (`GET /orders/:id`) carries `coins: { earned, reversed, used?, usedDiscountPaise?, returned?, returnedDiscountPaise? } | null`. `returned` is the coins that came back because the shop could not pack a line (migration 0062); the merchant order carries the same two fields in `coins`.

**Spending coins at checkout (migration 0052).** `POST /checkout/quote`,
`POST /orders`, `POST /checkout/group/quote` and `POST /orders/group` (per
shop) take `redeemCoins`. Every quote carries `coins: { availableCoins,
maxRedeemableCoins, coinValuePaise, coinsUsed, discountPaise, canUse, reason,
excludedItemIds, eligibleValuePaise }`
(`reason`: `programme_off`, `suspended`, `shop_not_participating`,
`shop_type_excluded`, `online_only`, `not_with_coupons`, `below_min_order`, `items_excluded`,
`no_coins`, `below_min_redeem`, `unavailable`). **Coins need
online payment:** with `paymentMethod` `cash` or `khata` the reason is
`online_only`, and asking for coins is refused with **422 `COINS_UNAVAILABLE`**.
**Items that can't take coins
(migration 0058):** a line whose product, or the product's category, has
`coinsExcluded` is listed in `excludedItemIds`; `eligibleValuePaise` is what the
other lines have left after any coupon and points, and `maxRedeemPercent` applies
to it. The coin discount is spread only over those lines (so an excluded line's
discount and tax are untouched); a cart of only excluded lines gets
`items_excluded`. The discount is `coins × coinValuePaise`
on the items after any coupon and shop points, at most the tightest of: what
the wallet holds, `maxRedeemPercent` of the items, `maxRedeemCoinsPerOrder`,
`maxRedeemPaisePerOrder`; at least `minRedeemCoins`; only from
`minOrderPaiseToRedeem`; with a coupon only if `coinsStackWithCoupons`.
The coins are taken in the same transaction as the order
(`create_order_with_coins`, `create_checkout_group_with_coins`): if another
checkout spent them meanwhile, nothing is placed (**422 `INSUFFICIENT_COINS`**).
A multi-shop checkout may not use more coins in total than the wallet holds.
A cancelled or rejected order gives its coins back. Each redemption records
who pays for the discount (`reward_funding_records`: platform / shop share).
If the coin lookup itself fails, checkout carries on without coins.

Admin settings add `redemptionEnabled` (off by default), `minRedeemCoins`,
`maxRedeemPercent` (0–100, default 20), `maxRedeemCoinsPerOrder`,
`maxRedeemPaisePerOrder`, `minOrderPaiseToRedeem`, `coinsStackWithCoupons`.

| | |
|---|---|
| `GET /merchant/stores/:storeId/rewards` | Bearer, merchant. Paged. `{ participation: { acceptsCoins, merchantFundedPercent, programmeOn }, redemptions: [{ order: { id, orderNumber }, coins, discountPaise, paidByPlatformPaise, paidByShopPaise, status, at }] }`. A shop accepts coins unless it opts out; the platform pays for the discount unless a share is agreed. |
| `PUT /merchant/stores/:storeId/rewards` | Bearer, merchant. `{ acceptsCoins }`. |
| `GET /merchant/stores/:storeId/campaigns` | Bearer, merchant. The shop's own coin campaigns → `{ campaigns: [campaign], ready }` (shape as `GET /admin/rewards/campaigns`). `spent.valuePaise` is the value of coins given, less refunds; what CPSE has collected is recorded in Admin → Finance (`/admin/finance/shop-campaigns`, migration 0064). |
| `POST /merchant/stores/:storeId/campaigns` | Bearer, merchant. The shop's own campaign, for its own orders, paid by the shop. Body as the admin create without `shopCategories` and `cities`. Starts **awaiting CPSE approval** and gives no coins until approved. Needs CPSE coins on and the shop taking coins. **422 `INVALID_CAMPAIGN`**. → 201 `{ campaign }`. |
| `PATCH /merchant/stores/:storeId/campaigns/:campaignId` | Bearer, merchant. As the admin change, for the shop's own campaigns only (another shop's: **404**). Once started, the budget can only go up (**422**). Changing the offer, budget or dates clears the approval. Cannot switch back on a campaign CPSE switched off (**409**). → `{ campaign }`. |

The merchant order carries `coins: { used, discountPaise } | null`.

**Brand vouchers bought with coins (migration 0053).** Provider: `mock`
or `hubble` (`VOUCHER_PROVIDER`; the Hubble adapter follows docs.myhubble.money/api and needs `HUBBLE_BASE_URL` and the partner keys; Hubble refuses a reused reference with E160, which is answered by looking the order up, never as a failure). The coins are taken in the
same transaction that creates the voucher order (`create_voucher_order`);
the provider is then asked to issue with our voucher order id as its
reference. A definite provider failure returns the coins once
(`fail_voucher_order`); an unknown outcome (timeout) leaves the voucher
`issuing` with the coins held, and the `voucher-reconciliation` job (every 2
minutes) asks the provider and issues or fails it. An order the provider
never received is retried, and refunded only after 15 minutes. Admin
settings add `vouchersEnabled` (off by default) and `maxVouchersPerDay`
(1–100 or null, default 3). Coins for a voucher are `ceil(valuePaise /
coinValuePaise)`.

| | |
|---|---|
| `GET /vouchers` | Bearer, customer. `{ vouchersEnabled, coinValuePaise, availableCoins, redemptionSuspended, brands: [{ id, name, category, description, terms, logoUrl, options: [{ valuePaise, coins }] }] }`. Only switched-on brands; none while vouchers are off. |
| `POST /me/vouchers` | Bearer, customer. Header `Idempotency-Key` (required). `{ brandId, valuePaise }` → **201** `{ voucher }`. A replayed key returns the same voucher and takes no more coins. Errors: **409 `VOUCHERS_OFF` / `VOUCHER_UNAVAILABLE` / `VOUCHER_DAILY_LIMIT`**, **422 `INSUFFICIENT_COINS` / `COINS_UNAVAILABLE`**, **503 `VOUCHER_PROVIDER_UNAVAILABLE`**. |
| `GET /me/vouchers` | Bearer, customer. Paged, newest first. `{ vouchers: [{ id, brand: { id, name }, valuePaise, coins, status: issuing\|issued\|failed, code, pin, validUntil, failureReason, createdAt, issuedAt }] }`. `code`/`pin` only once issued, and only to the owner. |
| `GET /me/vouchers/:voucherId` | Bearer, customer. `{ voucher }`; if still `issuing`, asks the provider first. Someone else's: **404**. |
| `GET /admin/vouchers/summary` | Bearer, admin (`rewards.view`). `{ summary: { issued, issuing, failed, coinsSpent, valueIssuedPaise } }`. |
| `GET /admin/vouchers/brands` | Bearer, admin (`rewards.view`). `{ brands: [{ id, provider, providerBrandId, name, category, description, terms, logoUrl, denominationsPaise, isActive, sortOrder }], provider }`. |
| `POST /admin/vouchers/brands/sync` | Bearer, admin (`vouchers.manage`). Pulls the provider's catalogue: new brands arrive **off**; existing ones keep their on/off and order. `{ brands, provider, sync: { added, updated } }`. Logged. |
| `PATCH /admin/vouchers/brands/:brandId` | Bearer, admin (`vouchers.manage`). Any of `{ isActive, sortOrder, denominationsPaise (1–20 values) }` → `{ brand }`. Logged with from/to. |
| `GET /admin/vouchers/orders` | Bearer, admin (`rewards.view`). `?status=issuing\|issued\|failed`. Paged. `{ orders: [{ id, customer, brand, provider, valuePaise, coins, status, providerOrderRef, hasCode, failureReason, attempts, lastAttemptAt, createdAt, issuedAt, failedAt }] }` — never the code itself. |
| `POST /admin/vouchers/orders/:voucherOrderId/check` | Bearer, admin (`vouchers.manage`). For an `issuing` voucher: asks the provider now. `{ order, outcome }`. Not issuing: **409**. Logged. |

### Platform admin portal

The admin portal (`/admin`) is run by one kind of admin, who can do
everything: an auth user with a `platform_admins` row (migrations 0039, 0045,
0046). The operator makes one with `npm run admin -- grant <email>` (the seed
also makes `demo.admin@cpse.local`); there is no way to add admins from the
API. Any customer or shop account gets **403 `FORBIDDEN`** on every route
here. An admin account — your own included — cannot be suspended. Every
decision is written to the append-only action log (`admin_actions`) with the
admin, the reason and the target; store decisions are also in the store's
verification events.

| | |
|---|---|
| `POST /admin/auth/login` | **public.** `{ email, password }` → `{ admin: { id, email, fullName }, session, roles: ["admin"] }`. Not an admin: **403**, and the session is ended. Suspended: **403 `ACCOUNT_SUSPENDED`**. |
| `GET /admin/me` | Bearer, admin. `{ admin: { id, email, fullName, role, roleLabel, permissions[] } }`. Login answers the same `admin`. |
| `GET /admin/overview` | Admin. `{ overview: { you: { id, email }, stores: { total, published, waitingForReview, sentBack, waitingToPublish }, accounts: { total, merchants, customers, suspended }, support: { escalated }, recentActions } }`. |
| `GET /admin/verifications` | Admin. `?status=pending&page=&limit=` → `{ stores }`, oldest first. |
| `GET /admin/verifications/:storeId` | Admin. `{ store: { …, publishRequestedAt }, verification }` — `publishRequestedAt` set means approving also publishes the store. |
| `GET /admin/verifications/:storeId/documents/:documentId/url` | Admin. A 5-minute link to one document. |
| `POST /admin/verifications/:storeId/approve` | Admin. `{ note? }`. `pending` → `verified`. If the owner already pressed Publish and nothing else is missing, the store is published in the same step (`published: true` in the reply) and the owner is told it is live. |
| `POST /admin/verifications/:storeId/reject` | Admin. `{ reason, note? }` (reason 3–500 characters). `pending` → `rejected` (sent back), or `verified` → `rejected` (verification revoked — the store is unpublished). |
| `GET /admin/stores` | Admin. `?search=&verification=pending\|verified\|rejected\|not_submitted&published=yes\|no&page=&limit=` → `{ stores: [{ id, name, slug, city, shopCategory, isPublished, verificationStatus, verificationLabel, publishRequestedAt, owner: { id, email, name, phone, isSuspended } }] }`, newest first. |
| `GET /admin/stores/:storeId` | Admin. `{ store: { …, phone, email, address, missingForPublish }, counts: { products, orders, ordersLast30Days }, actions }`. |
| `POST /admin/stores/:storeId/unpublish` | Admin. `{ reason }` → the store detail. Customers stop seeing the store; open orders carry on; the owner is told why and may publish again once fixed (revoke verification to stop that). **409** if not published. |
| `GET /admin/accounts` | Admin. `?kind=all\|customer\|merchant&status=all\|active\|suspended&search=&page=&limit=` → `{ accounts: [{ id, email, name, phone, type: customer\|merchant\|admin, isSuspended, suspendedAt, suspendedReason, storeCount, orderCount, createdAt }] }`. `search` matches email, name or phone. |
| `GET /admin/accounts/:accountId` | Admin. `{ account, stores, actions }`. |
| `POST /admin/accounts/:accountId/suspend` | Admin. `{ reason }`. The account can no longer sign in anywhere and its open sessions are refused (Supabase Auth ban as well). **403** for any admin account, your own included; **409** if already suspended. |
| `POST /admin/accounts/:accountId/reinstate` | Admin. `{ reason }`. **409** if not suspended. |
| `GET /admin/log` | Admin. `?targetType=store\|account\|admin&action=&page=&limit=` → `{ actions: [{ id, at, admin: { id, email }, action, target: { type, id, label }, reason, details }] }`, newest first. |

### Merchant catalogue operations

Bearer, merchant, on the caller's own store. These save repeated work; every
write goes through the same product, variant and inventory rules a hand edit
does (roadmap §4 P1).

**Industry templates and workflow defaults.** Seven templates — `grocery`,
`pharmacy`, `clothing`, `electronics`, `bakery`, `stationery`, `general` — each
with categories, starter products (units, variants, suggested prices and the
usual GST rate) and workflow defaults. A template is a starting point: what it
creates is ordinary, editable data, and applying it again skips anything the
store already has (by name), never overwriting. New products take the store's
defaults for anything the request leaves out.

| | |
|---|---|
| `GET /merchant/templates` | Bearer, merchant. `{ templates: [{ industry, label, categoryCount, productCount, defaults }] }`. |
| `GET /merchant/templates/:industry` | Bearer, merchant. `{ template }` with every starter product and its `suggestedPricePaise`. |
| `POST /merchant/stores/:storeId/templates/apply` | Bearer, merchant. `{ industry, applyDefaults?, categories?: "all" \| [names], products?: "all" \| [{ key, name?, taxPercent?, prices?: { "<variant name>": paise }, stock?: { "<variant name>": { quantity, expiresOn? } } }] }` → **201** `{ report: { categoriesCreated, categoriesSkipped, productsCreated, productsSkipped, failed } }`. Without `stock` a product starts with none. Opening stock with an `expiresOn` (YYYY-MM-DD) goes in as a dated batch, so expiry alerts and first-expiry-first-out selling see it. A size the product does not have (`UNKNOWN_TEMPLATE_VARIANT`), or stock for a template that does not count stock (`NOT_TRACKED`), is reported in `failed` for that product only. The merchant app offers this on the first visit to Products while the shop has none. |
| `GET /merchant/stores/:storeId/defaults` | Bearer, merchant. `{ defaults: { lowStockThreshold, taxPercent, trackInventory, expiryAlertDays, templateApplied } }`. |
| `PUT /merchant/stores/:storeId/defaults` | Bearer, merchant. Any of `{ lowStockThreshold, taxPercent, trackInventory, expiryAlertDays }`. |

**Units.** `pcs` (piece), `kg`, `g`, `l` (litre), `ml`, `dozen`, `pack`
(packet), `box`, plus `m`, `cm`, `pair`, `set`, `roll`, `plate`, `serving`. A
variant's `weightGrams` lets customers see a price per kg.

**Categories.**

| | |
|---|---|
| `PUT /merchant/stores/:storeId/categories/order` | Bearer, merchant. `{ categoryIds }` — every category of the store, once each, in the new order (**422 `CATEGORY_SET_MISMATCH`** otherwise). → `{ categories }`. |
| `DELETE /merchant/stores/:storeId/categories/:categoryId` | Bearer, merchant. `{ moveToCategoryId? , uncategorise? }`. A category that still has products is **409** (with `details.productCount`) unless they are moved or explicitly left uncategorised. → `{ movedProducts, categories }`. |

**Duplicate and lookup.**

| | |
|---|---|
| `POST /merchant/stores/:storeId/products/:productId/duplicate` | Bearer, merchant. `{ name? }` → **201** `{ product }`: same details and variants, new SKUs, no barcodes, no stock, **inactive** until edited. |
| `GET /merchant/stores/:storeId/product-lookup` | Bearer, merchant. `?barcode=` or `?sku=` → `{ product, variant }`, or **404**. Barcodes are unique per store: a clash on create, new option or edit is **409 `BARCODE_TAKEN`** naming the product that has it ("Basmati Rice (1 kg) already has barcode 8901234567890.", `details: { barcode, productId, variantId, productName }`); the same code twice in one request is **422**. Send `barcode: null` to remove one. The product list's `search` also matches SKUs and barcodes. |
| `GET /merchant/stores/:storeId/barcode-library` | Bearer, merchant. `?barcode=` (4–100 letters, digits or hyphens) → `{ library: { barcode, found, shops, agreeing, suggestion: { name, optionName, unit, taxPercent, mrpPaise, weightGrams, category: { name, id } \| null } \| null, note } }` — what **other** shops entered for this barcode, for pre-filling a new product. Only what is printed on the pack is shared; never a shop's selling price, cost, stock, photos or identity. Where shops disagree, the answer most of them gave wins (once per shop); `category.id` is the caller's own category of that name, if any. Archived products and inactive stores are left out. `found: false` when no other shop has the code. |

**Suppliers and purchases.** A purchase is a draft until confirmed. Confirming
puts every line on the shelf as a `purchase` stock movement that references
the purchase and records its unit cost (the variant's cost becomes the latest
purchase cost), and opens a batch when the line has a batch number or expiry.
A confirmed purchase is never edited; return goods with a stock-out
(`returned_to_supplier`). The same supplier invoice number twice is **409**.

| | |
|---|---|
| `GET /merchant/stores/:storeId/suppliers` | Bearer, merchant. `?includeInactive=` → `{ suppliers }`. |
| `POST /merchant/stores/:storeId/suppliers` | Bearer, merchant. `{ name, phone?, email?, gstin?, address?, notes? }` → **201**. Names are unique per store. |
| `PATCH /merchant/stores/:storeId/suppliers/:supplierId` | Bearer, merchant. Any field above, or `isActive`. |
| `GET /merchant/stores/:storeId/purchases` | Bearer, merchant. `?status=&supplierId=&page=&limit=` → `{ purchases }`. |
| `POST /merchant/stores/:storeId/purchases` | Bearer, merchant. `{ supplierId? \| supplierName?, invoiceNumber?, invoiceDate?, purchaseDate?, notes?, items: [{ variantId, quantity, unitCostPaise, taxPaise?, batchNumber?, manufacturedOn?, expiresOn? }], confirm? }` → **201** `{ purchase }`. |
| `GET /merchant/stores/:storeId/purchases/:purchaseId` | Bearer, merchant. `{ purchase }` with `items`. |
| `PUT /merchant/stores/:storeId/purchases/:purchaseId` | Bearer, merchant. Same body; replaces a **draft** (**409** otherwise). |
| `POST /merchant/stores/:storeId/purchases/:purchaseId/confirm` | Bearer, merchant. No body. Idempotent. An empty purchase: **422 `PURCHASE_EMPTY`**; an untracked product: **422 `NOT_TRACKED`**. |
| `POST /merchant/stores/:storeId/purchases/:purchaseId/cancel` | Bearer, merchant. Drafts only. |

**Batches and expiry.** `POST …/inventory/stock-in` also takes `batchNumber`,
`manufacturedOn`, `expiresOn` to open a batch; `POST …/inventory/stock-out`
takes `batchId` to take from one lot (an expired one being written off). As
stock leaves the shelf, batches are drawn down first-expiring first — expired
lots last, except for an `expired` write-off, which takes them first.

| | |
|---|---|
| `GET /merchant/stores/:storeId/inventory/batches` | Bearer, merchant. `?status=active\|expiring\|expired\|all&variantId=&page=&limit=` → `{ batches, summary: { expiringCount, expiredCount, expiredQuantity } }`, soonest expiry first. Each batch has `expiresOn`, `daysToExpiry`, `expiryState` (`ok`, `expiring` — within the store's `expiryAlertDays` — `expired`, `no_expiry`), `quantityRemaining`. |

**Import / export and bulk actions.** Prices in the CSV are rupees (`120.50`).
A product whose rows contain any error is skipped whole and every failed line is
reported; the rest is applied product by product.

| | |
|---|---|
| `GET /merchant/stores/:storeId/catalogue/export` | Bearer, merchant. `text/csv`, one row per variant: `product_name, category, unit, tax_percent, track_inventory, low_stock_threshold, product_active, variant_name, sku, barcode, weight_grams, price, mrp, cost, quantity_on_hand, variant_active`. Cells a spreadsheet would run as formulas are prefixed with `'`. |
| `POST /merchant/stores/:storeId/catalogue/import` | Bearer, merchant. Body: the CSV, `Content-Type: text/csv`, ≤ 2 MB, ≤ 5,000 rows. `?mode=preview` (default) → `{ rowCount, failedRows: [{ line, productName, errors }], products, summary }` and writes nothing; `?mode=commit` → `{ results: [{ line, status: created\|updated\|skipped\|failed, errors? }], summary }`. Matching is by SKU, then by product and variant name. A changed `quantity_on_hand` is a logged stock adjustment ("Catalogue import"). Missing `product_name`/`price` columns: **422 `IMPORT_HEADERS`**; empty: **422 `IMPORT_EMPTY`**; too many rows: **422 `IMPORT_TOO_LARGE`**. |
| `POST /merchant/stores/:storeId/products/bulk` | Bearer, merchant. `{ action, productIds (≤ 200), preview (default true), … }` with `action` one of `archive`, `activate`, `deactivate`, `set_category { categoryId }`, `set_tax { taxPercent }`, `set_low_stock_threshold { threshold }`, `adjust_price_percent { percent }`, `stock_in { quantity, notes? }`. → `{ bulk: { results: [{ productId, status: ok\|applied\|failed, before, after, errors? }], summary } }`. A price change that would exceed a variant's MRP fails that product, not the batch. |

### Customer preferences, lists and repeat shopping

Bearer, customer — always the caller's own data. Nothing here bypasses the
cart: adding a list or a usual basket goes through `POST /cart/items` rules, so
price, stock and availability are checked as for any tap on "Add".

| | |
|---|---|
| `GET /me/preferences` | Bearer. `{ preferences: { birthday, activityTracking, occasionOffers, preferredFulfilment, preferredPaymentMethod, preferredSubstitution, preferredLanguage, defaultAddressId } }`. A payment preference is a method name only — no card, UPI or bank detail is stored. |
| `PATCH /me/preferences` | Bearer. Any of the above (birthday as `{ month, day }`, no year). Turning `activityTracking` off also deletes the recorded activity. |
| `GET /me/store-preferences` | Bearer. Every store's communication choices the customer has set. |
| `GET /stores/:storeId/preferences` | Bearer. This store's communication choices: `allowPromotions` (offers, announcements, occasion offers — off by default), `allowReminders`, `allowSms`, `allowWhatsapp`, `allowEmail`. Updates about an order you placed always reach you in the app. |
| `PUT /stores/:storeId/preferences` | Bearer. Any of those switches. |
| `POST /me/events` | Bearer. `{ eventType: store_view\|product_view\|search\|cart_remove\|checkout_start\|offer_view, storeId?, productId?, variantId?, query?, sessionId? }` → `{ recorded }`. Not recorded when tracking is off, or when the ids do not belong together. `cart_add` and `cart_abandon` are **refused (422)** here: the server records them itself — `cart_add` when an item is actually saved to a cart (any path: product page, buy again, lists, usual basket, reorder), with `{ quantity }` only; `cart_abandon` from the `abandoned-carts` job for an open cart with items, idle for 24 hours (and at most 30 days), not ordered since, once per cart per idle spell (unique `dedupe_key`). Neither is recorded when tracking is off, and neither carries prices. |
| `GET /me/recently-viewed` | Bearer. `?storeId=` → `{ products }` (live price and availability). |
| `GET /me/recently-purchased` | Bearer. `?storeId=` → `{ products }`, most recent first. |
| `GET /me/buy-again` | Bearer. `?storeId=` → `{ products }` with `timesBought`, `usualQuantity`, `usualVariantId`, `lastBoughtAt`. |
| `GET /me/smart-cart` | Bearer. `?storeId=` → `{ smartCart: { rule, basedOnOrders, usual, missingFromCart } }` — products in at least half of the customer's last ten completed orders at the store. |
| `POST /me/smart-cart/add` | Bearer. `{ storeId, onlyMissing? }` → `{ added, failed, isComplete }`. |
| `GET /me/insights` | Bearer. Deterministic metrics from the customer's own completed orders: frequent products and categories, favourite stores, purchase frequency, average order value, repeat rate, last purchase, common baskets, preferred fulfilment/payment/substitution, abandoned carts — each with its definition. |
| `GET /me/favourites` | Bearer. `?storeId=` → `{ products }`. |
| `POST /me/favourites/:productId` | Bearer. No body. Idempotent. |
| `DELETE /me/favourites/:productId` | Bearer. Idempotent. |
| `GET /me/lists` | Bearer. `?kind=list\|template` → `{ lists }`. |
| `POST /me/lists` | Bearer. `{ name, kind?, storeId?, repeatEveryDays?, items? }` → **201**. A template (a recurring basket) belongs to one store; `repeatEveryDays` sets a reminder rhythm. |
| `GET /me/lists/:listId` | Bearer. `{ list }` — items with the live product, or a free-text `label`. |
| `PATCH /me/lists/:listId` | Bearer. `{ name?, repeatEveryDays? }`. |
| `DELETE /me/lists/:listId` | Bearer. |
| `POST /me/lists/:listId/items` | Bearer. `{ productId? \| label?, variantId?, quantity?, note? }` → **201**. |
| `PATCH /me/lists/:listId/items/:itemId` | Bearer. `{ quantity?, note?, isChecked? }`. |
| `DELETE /me/lists/:listId/items/:itemId` | Bearer. |
| `POST /me/lists/:listId/add-to-cart` | Bearer. `{ storeId? }` → `{ added, failed, skipped, isComplete }`. Unchecked product lines of that store go into its cart. |
| `POST /checkout/quick` | Bearer. `{ storeId }` → `{ settings: { fulfilmentMode, addressId, paymentMethod, substitutionPreference }, quote }` — the normal quote for the customer's saved choices, where the store allows them. Nothing is placed; the customer confirms with `POST /orders`. |

**Coupons and points at checkout.** `POST /checkout/quote` and `POST /orders`
also take `couponCode`, `redeemPoints` and `substitutionPreference`
(`contact_me`, `allow_similar`, `no_substitutions`). The quote returns
`benefits: { coupon, loyalty: { balancePoints, maxRedeemablePoints, pointsUsed, discountPaise, pointValuePaise } }`,
`freeDelivery: { thresholdPaise, remainingPaise, isUnlocked }`, and blockers
`COUPON_INVALID` (with `reason`), `NOT_STACKABLE`, `INSUFFICIENT_POINTS`,
`BELOW_MIN_REDEEM`, `ABOVE_MAX_REDEEM`, `LOYALTY_UNAVAILABLE`. A discount is
spread over the lines in proportion to their value, and each line's tax is on
its price after its share (`lines[].discountPaise`). Order creation re-checks
the coupon's window and both usage limits, the points balance and every offer
under row locks, and refuses (**422 `COUPON_INVALID`**, **`INSUFFICIENT_POINTS`**,
**`OFFER_ENDED`**) rather than honour what has gone. Cancelling or rejecting
the order releases the coupon use and returns the points; completing it earns
points.

| | |
|---|---|
| `GET /me/loyalty` | Bearer. `{ accounts: [{ store, points, lifetimeEarned }] }`. |
| `GET /stores/:storeId/loyalty` | Bearer. `{ loyalty: { store, program, balance: { points, valuePaise, … }, rewards (with canRedeem), history } }`. |
| `POST /stores/:storeId/loyalty/rewards/:rewardId/redeem` | Bearer. No body → **201** `{ coupon, … }`: the points are taken and a personal single-use coupon is issued, in one transaction. Not enough points: **422 `INSUFFICIENT_POINTS`**. |

**Local offers (public).** An offer is shown and priced only while it is live
— inside its window, with offer units left, and short of its batch's safety
cut-off — checked on every read and again when the order is placed. A cart
line takes the offer price only if the offer can sell its whole quantity;
otherwise a notice says how many are left at that price.

| | |
|---|---|
| `GET /stores/:slug/campaigns` | **public.** CPSE coin campaigns running now that cover this shop (CPSE ones for its type and city, and its own once approved) and still have budget → `{ campaigns: [{ id, name, description, kind, multiplier, bonusCoins, minOrderPaise, endsAt, shopCategories, cities, storeId, maxPerCustomer }] }`. Empty while CPSE coins are off. Unknown shop: **404**. |
| `GET /stores/:slug/offers` | **public.** `{ offers, coupons }` — live offers, and the store's coupons (personalised with eligibility when signed in). |
| `GET /offers/nearby` | **public.** `?lat=&lng=&limit=` → `{ offers }`: live offers from published stores whose radius covers that point, nearest first, each with `store`, `distanceKm`, `offerPricePaise`, `listPricePaise`, `endsAt`, `unitsLeft`. |

### Merchant CRM, loyalty, coupons and offers

Bearer, merchant, on the caller's own store. CRM figures are computed from this
store's own transactions only; segments are deterministic: **prospect** (no
completed order), **new** (one, within 60 days), **active** (two or more, last
within 60 days), **loyal** (five or more in 180 days, last within 60),
**inactive** (none in 60 days).

| | |
|---|---|
| `GET /merchant/stores/:storeId/customers` | Bearer, merchant. `?segment=&search=&sort=last_order\|total_spend\|orders\|name&page=&limit=` → `{ customers, segments, rules }`. Each: name, phone, segment, order count, total spend, average order, first/last order, median days between orders, follower, consent, khata balance, points, tags. |
| `GET /merchant/stores/:storeId/customers/:customerId` | Bearer, merchant. `{ customer }` plus favourite products (repeat purchases and hearted), khata, purchase history at this store, notes. Someone who never dealt with the store is **404**. |
| `PATCH /merchant/stores/:storeId/customers/:customerId` | Bearer, merchant. `{ notes?, tags? }`. |
| `GET /merchant/stores/:storeId/customers/:customerId/points` | Bearer, merchant. `{ history }`. |
| `POST /merchant/stores/:storeId/customers/:customerId/points` | Bearer, merchant. `{ points (signed), reason }` → **201** `{ balance, history }`. An adjustment entry, never an edit; below zero is **422 `INSUFFICIENT_POINTS`**. |
| `GET /merchant/stores/:storeId/loyalty` | Bearer, merchant. `{ program }`. |
| `PUT /merchant/stores/:storeId/loyalty` | Bearer, merchant. `{ isActive?, earnPointsPer100?, pointValuePaise?, minOrderPaiseToEarn?, minRedeemPoints?, maxRedeemPercent?, welcomeBonusPoints?, pointsExpireDays? }`. |
| `GET /merchant/stores/:storeId/loyalty/rewards` | Bearer, merchant. `{ rewards }`. |
| `POST /merchant/stores/:storeId/loyalty/rewards` | Bearer, merchant. `{ name, description?, pointsCost, discountType: flat\|percent\|free_delivery, amountOffPaise? \| percentOff? }` → **201**. A mismatched value is **422 `REWARD_INVALID`**. |
| `PATCH /merchant/stores/:storeId/loyalty/rewards/:rewardId` | Bearer, merchant. Any of those, or `isActive`. |
| `GET /merchant/stores/:storeId/loyalty/members` | Bearer, merchant. `{ members }`, highest balance first. |
| `GET /merchant/stores/:storeId/coupons` | Bearer, merchant. `{ coupons }` with `timesUsed` and `totalDiscountPaise`. |
| `POST /merchant/stores/:storeId/coupons` | Bearer, merchant. `{ code, title, discountType: percent\|flat\|free_delivery, percentOff? \| amountOffPaise?, maxDiscountPaise?, minOrderPaise?, startsAt?, endsAt?, maxUses?, maxUsesPerCustomer?, audience: all\|new\|returning\|loyal\|followers\|birthday, stackableWithLoyalty?, description? }` → **201**. A code used before: **409**; an impossible setup: **422 `COUPON_INVALID_SETUP`**. `new` is a first order at this store; `birthday` needs the customer's birthday week and their consent. |
| `PATCH /merchant/stores/:storeId/coupons/:couponId` | Bearer, merchant. Any of those, or `isActive`. |
| `GET /merchant/stores/:storeId/coupon-campaigns` | Bearer, merchant. The shop's coupon campaigns → `{ campaigns, ready }` (shape as `GET /admin/coupons/campaigns`). The discount comes off the shop's own orders. |
| `POST /merchant/stores/:storeId/coupon-campaigns` | Bearer, merchant. As the admin create, with the shop's own coupons only (**422** otherwise). → 201 `{ campaign }`. |
| `PATCH /merchant/stores/:storeId/coupon-campaigns/:campaignId` | Bearer, merchant. As the admin change, for the shop's own campaigns only (another shop's: **404**). → `{ campaign }`. |
| `GET /merchant/stores/:storeId/offers` | Bearer, merchant. `?status=all\|live\|scheduled\|ended` → `{ offers }`, each with `endReason`. |
| `POST /merchant/stores/:storeId/offers` | Bearer, merchant. `{ kind: expiry\|promotion, variantId, batchId?, title, description?, offerPricePaise, startsAt?, endsAt, quantityLimit?, radiusKm?, expiryCutoffDays? }` → **201**. An expiry offer needs its batch (**422 `BATCH_REQUIRED`**), is capped at what is left of it, and is refused inside the safety cut-off (**422 `PAST_EXPIRY_CUTOFF`**); the price must be below the normal one (**422 `OFFER_NOT_LOWER`**); one live offer per variant (**409**). Also **422 `BATCH_EMPTY`**. |
| `POST /merchant/stores/:storeId/offers/:offerId/end` | Bearer, merchant. No body. |

### Conversations, substitutions and support

A conversation is between one customer and one store (and, for an order, that
order). Messages are never edited. `kind`: `question` (ask the shop),
`special_request` (with `requestType`: `custom_item`, `packaging`,
`delivery_time`, `bulk_order`, `other`), `order`, `support`. `status`:
`awaiting_store`, `awaiting_customer`, `resolved`, `escalated`. Every new
message notifies the other side; a customer writing again reopens a resolved
conversation.

| | |
|---|---|
| `GET /conversations` | Bearer. `?orderId=` → `{ conversations }`, most recent first, each with `isUnread`. |
| `POST /conversations` | Bearer. `{ kind, storeId? \| orderId?, productId?, requestType?, subject, message }` → **201** `{ conversation }`. `order`/`support` need an `orderId` of the caller's own order; a product must belong to the store. |
| `GET /conversations/:conversationId` | Bearer. `{ conversation }` with `messages`; marks it read. Another customer's is **404**. |
| `POST /conversations/:conversationId/messages` | Bearer. `{ body }` (1–2000 characters) → **201**. |
| `POST /conversations/:conversationId/escalate` | Bearer. `{ reason }` → the conversation moves to CPSE support (`escalated`). Only conversations about an order (**409** otherwise). |
| `POST /conversations/:conversationId/resolve` | Bearer. No body. |
| `GET /merchant/stores/:storeId/conversations` | Bearer, merchant. `?status=&kind=` → `{ conversations }`. |
| `GET /merchant/stores/:storeId/conversations/:conversationId` | Bearer, merchant. `{ conversation }` with `messages`; marks it read. |
| `POST /merchant/stores/:storeId/conversations/:conversationId/messages` | Bearer, merchant. `{ body, resolve? }` → **201**. |
| `GET /admin/support` | Admin. Escalated conversations, oldest escalation first. |
| `GET /admin/support/:conversationId` | Admin. Only an escalated conversation (**404** otherwise). |
| `POST /admin/support/:conversationId/messages` | Admin. `{ body, resolve? }` → **201**; the customer is notified. |

**Substitutions.** Only with the customer's agreement: an order's
`substitutionPreference` is `contact_me` (every proposal waits for the
customer), `allow_similar` (a replacement that costs no more is applied at
once, and the customer told), or `no_substitutions` (the store cannot propose
one — **409 `NO_SUBSTITUTIONS`**). The customer never pays more: a dearer
replacement is charged at the original line's price. Applying one moves the
stock reservation, keeps the replaced line on the order as `replacedItems`,
recomputes the totals, and — for a prepaid order that now costs less — opens an
`adjustment` refund for the difference (listed in `order.refundAdjustments`;
a khata one is credited at once).

| | |
|---|---|
| `POST /merchant/stores/:storeId/orders/:orderId/substitutions` | Bearer, merchant. `{ orderItemId, variantId, quantity?, note? }` → **201** `{ substitution }`. Only before the order is ready (**409**); one pending proposal per line (**409**); the same item is **422 `SAME_ITEM`**. |
| `POST /merchant/stores/:storeId/substitutions/:substitutionId/withdraw` | Bearer, merchant. No body. A pending proposal only. |
| `POST /substitutions/:substitutionId/respond` | Bearer, customer. `{ approve, note? }` → `{ substitution }`. A replacement that has since sold out is **422 `SUBSTITUTE_UNAVAILABLE`**; an answered one is **409**. |

**Announcements.** Reach only customers who saved the store **and** turned
promotions on for it; at most three a day (**429**).

| | |
|---|---|
| `GET /merchant/stores/:storeId/announcements` | Bearer, merchant. `{ announcements, audience: { followers, optedIn } }`. |
| `POST /merchant/stores/:storeId/announcements` | Bearer, merchant. `{ title, body? }` → **201** `{ announcement }` with `recipientCount`. |

### Analytics, alerts, suggestions and recurring tasks

Bearer, merchant, on the caller's own store.

| | |
|---|---|
| `GET /merchant/stores/:storeId/analytics` | Bearer, merchant. `?from=YYYY-MM-DD&to=YYYY-MM-DD` (default: the last 30 days, store timezone; at most a year — **422 `PERIOD_TOO_LONG`**; `from` after `to` — **422 `PERIOD_INVALID`**) → `{ analytics: { period, sales (gross, orders, counter, `counterReceived: { cashPaise, upiPaise, cardPaise, otherPaise }` or null before migration 0069, `counterDuePaise`, refunds, average ticket, daily trend), orders (by status, cancellation rate, median minutes to accept, by fulfilment), products (bestSellers, categories, slowMovers, unavailable), customers (segments, new and returning buyers), khata (outstanding, overdue, collected, charged), definitions } }`. Completed orders count once, on their completion day; cancelled and rejected orders are never sales; refunds are reported separately, not subtracted. |
| `GET /merchant/stores/:storeId/low-stock` | Bearer, merchant. `{ items }` — counted, active variants at or under their product's alert level, emptiest first. |
| `GET /merchant/stores/:storeId/purchase-suggestions` | Bearer, merchant. `?coverDays=14&lookbackDays=30` → `{ suggestions: { suggestions: [{ productName, variantName, available, onDraftPurchases, soldLastPeriod, dailyRate, suggestedQuantity, lastCostPaise, estimatedCostPaise, reason }] } }`. Deterministic: enough to cover `coverDays` at the recent selling rate and at least one above the alert level, less what is available and already on draft purchases. |
| `POST /merchant/stores/:storeId/purchase-suggestions/draft` | Bearer, merchant. `{ supplierId?, items: [{ variantId, quantity, unitCostPaise }] }` → **201** `{ purchase }` as a **draft**. Nothing reaches the shelf until it is confirmed. |
| `GET /merchant/stores/:storeId/tasks` | Bearer, merchant. `{ tasks }` — recurring operations, next run first. |
| `POST /merchant/stores/:storeId/tasks` | Bearer, merchant. `{ title, taskType: reminder\|low_stock_report\|expiry_report\|purchase_suggestions\|khata_overdue_report, frequency: daily\|weekly\|monthly, dayOfWeek? (0 = Sunday), dayOfMonth? (1–28), timeOfDay? (HH:MM, store time) }` → **201**. At each run the store's inbox gets the report. |
| `PATCH /merchant/stores/:storeId/tasks/:taskId` | Bearer, merchant. Any of those, or `isActive`. |
| `DELETE /merchant/stores/:storeId/tasks/:taskId` | Bearer, merchant. |
| `PUT /merchant/stores/:storeId/khata-settings/auto-reminders` | Bearer, merchant. `{ enabled }` — weekly automatic reminders for overdue khata accounts (customers who turned reminders off are skipped). Off by default. |

**Scheduled jobs** (`src/jobs`, run in-process when `JOBS_ENABLED=true`, or
once each by `npm run db:maintenance`): expire unpaid orders, reconcile
refunds, end offers, low-stock alerts (one per variant per day), expiry alerts
(one per batch and state), recurring tasks, reorder and template reminders,
khata reminders (opt-in), points expiry, support escalation (order conversations
unanswered by the shop for 24 hours go to CPSE support), abandoned-cart events, and
notification deliveries. Each
takes a lease so several instances never run the same job at once, and logs
every run in `job_runs`.

**Notification delivery.** Every notification is delivered in the app; SMS,
WhatsApp and email are attempted only where the customer opted in for that
store (promotional ones only with promotions consent), through
`NOTIFY_CHANNEL_PROVIDER`. With no provider configured an attempt is recorded
as `skipped` with the reason — never claimed as sent.

| | |
|---|---|
| `GET /notifications/:id/deliveries` | Bearer. `{ deliveries: [{ channel, status: delivered\|pending\|sent\|failed\|skipped, attempts, lastError, deliveredAt }] }`. |


### Intelligence (forecasts, suggestions, assistants)

Roadmap Phase D/E and §5 P6. **Every endpoint here is read-only** — the POSTs
carry text or a file to read, not changes to make. Everything except the two
photo endpoints (`recognize`, `invoice-file`) is deterministic — no model is
called, so the same data gives the same answer. Those two ask a vision model
(`AI_PROVIDER=gemini`) to read the file, then validate and match its answer
against the shop's own records like any other input.
What they suggest is applied only when a person confirms it through the
ordinary endpoint a proposal names.

Merchant — bearer, merchant, on the caller's own store:

| | |
|---|---|
| `GET /merchant/stores/:storeId/intelligence/stock` | `?horizonDays=14&leadDays=7` → `{ stock: { today, counts, items: [{ productId, variantId, name, available, soldLast30, forecast: { confidence: insufficient\|low\|medium\|high, reason, dailyAverage, nextDaysUnits }, health: { status: stockout\|at_risk\|overstock\|slow\|healthy\|unknown\|untracked, daysOfCover, note }, proposedReorderQuantity }], method } }`. No forecast with under 14 days of history or under 3 selling days — it says so instead. |
| `POST /merchant/stores/:storeId/intelligence/product-suggestions` | `{ name }` → `{ suggestion: { suggestions: { category, unit, taxPercent, weightGrams, variants }, duplicates, related, nextActions, note } }`, each suggestion with its reason; from the store's own products first, then the industry templates. |
| `POST /merchant/stores/:storeId/intelligence/invoice` | `{ text }` (pasted invoice) → `{ invoice: { invoiceNumber, invoiceDate, statedTotalPaise, computedTotalPaise, totalMatches, lines: [{ source, readAs, match, confidence, warnings, alternatives }], skipped } }`. **422 `NOTHING_READ`** when no line has a name, quantity and price. Nothing is saved; the purchase is created as usual. |
| `POST /merchant/stores/:storeId/intelligence/invoice-file` | Multipart, field `file` (JPEG/PNG/WebP photo or PDF, ≤ 5 MB) → the same `{ invoice }` as `/invoice` plus `source: "file"` and `transcript` (the lines the vision model read, which then go through the same text reader and checks). Lines without a whole quantity and a price are listed in `skipped`. **422 `NOTHING_READ`**, **422 `IMAGE_INVALID`**, **502 `AI_BAD_RESPONSE`** (unusable model answer), **503 `AI_UNAVAILABLE`** (no provider configured, or busy). Write-rate limited. Nothing is saved. |
| `POST /merchant/stores/:storeId/intelligence/recognize` | Multipart, field `file` (JPEG/PNG/WebP photo, ≤ 5 MB; PDFs → 422 `IMAGE_INVALID`) → `{ recognition: { read: { isProduct, name, brand, sizeText, category, barcode, mrpRupees, mrpPaise, weightGrams, confidence }, identified, match: { productId, variantId, name, by: barcode\|name, score, isAvailable, pricePaise } \| null, candidates: [ … up to 3 ], suggestion: { name, category, unit, taxPercent, weightGrams, mrpPaise, barcode, duplicates } \| null, note } }`. `identified` is false below confidence 0.5 or when no product is seen. A readable barcode matches exactly; otherwise names are compared with the shop's catalogue. `suggestion` (for the New product form) only when nothing in the shop matches. **502 `AI_BAD_RESPONSE`**, **503 `AI_UNAVAILABLE`**. Write-rate limited. Nothing is saved. |
| `POST /merchant/stores/:storeId/intelligence/command` | `{ text }` (typed or spoken: "add 10 basmati rice 1 kg", "set price of sugar to 45", "mark ghee out of stock") → `{ command: { understood, proposal: { summary, apply: { method, path, body }, requiresConfirmation: true } \| null, problem, options } }`. |
| `POST /merchant/stores/:storeId/intelligence/ask` | `{ question }` → `{ reply: { kind: answer\|proposal\|help, intent, answer, data, source, actions } }` — sales, best and slow sellers, what is running low, forecast, khata owed, open orders; commands are answered with a proposal. |
| `GET /merchant/stores/:storeId/intelligence/area` | `{ area: { city, minStores, otherStores, benchmarks: [{ name, basis: per_kg\|per_pack, yourPricePaise, area: { stores, p25, median, p75 }, position }], popularNearby, note } }`. Only from **at least 5 other shops** in the same city, one figure per shop, never naming a shop. |
| `GET /merchant/stores/:storeId/products/:productId/alternatives` | Similar, buyable products for a replacement — the same engine as the customer's. |

Customer:

| | |
|---|---|
| `GET /stores/:slug/smart-search` | Public. `?q=` in plain words ("2 kg basmati under 300", "cheapest atta", "milk on offer") → `{ search: { interpretation, parsed, results: [{ product, suggestion: { variantId, variantName, quantity, unitPricePaise, pricePerKgPaise }, totalPaise, reason, add }] } }`. |
| `POST /stores/assistant` | Public; the home assistant across shops. `{ message, city?, compareList? }` → `{ reply: { kind: shops\|empty\|list_comparison, answer, … } }` — recommends shops for a product or category; a list of items (or `compareList: true`) compares shops by matched/missing items and estimated total. Estimates only: checkout re-prices. It never adds to the cart. |
| `POST /stores/:slug/assistant` | Public; personal when signed in. `{ message }` → `{ reply: { kind: answer\|results\|proposal\|sign_in, intent, answer, … } }` — hours, delivery and minimum, offers, "my usual", a whole list (→ basket proposal), comparisons, search. It never adds to the cart. |
| `GET /stores/:slug/products/:productId/recommendations` | Public. `{ recommendations: { items: [{ product, reason }], rule } }` — bought together in at least two completed orders here (180 days), then popular in the same category. |
| `GET /stores/:slug/products/:productId/alternatives` | Public. `{ alternatives: { items: [{ product, reason, score }] } }` — similar name or category, buyable, within half to one-and-a-half times the price. |
| `POST /stores/:storeId/basket/propose` | Bearer, customer. `{ text }` ("2 kg rice, 1 litre oil and 6 eggs") → `{ basket: { proposals: [{ text, product, suggestion, linePaise, reason, alternatives, add }], unmatched, estimatePaise } }`. Uses the customer's usual size when none is written. Nothing is added. |
| `GET /me/replenishment` | Bearer, customer. `{ replenishment: { items: [{ product, everyDays, lastBoughtOn, dueOn, dueInDays, status: due\|soon\|later, usualQuantity, usualVariantId }], rule } }`. |
| `GET /me/discover` | Bearer, customer. `?storeId=` → `{ discover: { basedOn, items: [{ product, reason }], offers } }` — new-to-you products from the categories you buy here. |


---

## Rate limits

Four buckets, all returning **429** `RATE_LIMITED` with standard
`RateLimit-*` headers.

| Bucket | Default | Applies to |
|---|---|---|
| Global | `RATE_LIMIT_MAX` = 300 / 15 min | Everything under `/api/v1` |
| Auth | `AUTH_RATE_LIMIT_MAX` = 20 / 15 min | Every `/auth/*` route |
| Write | `WRITE_RATE_LIMIT_MAX` = 60 / 15 min | `POST /orders`, reorder, payment initiate and verify |
| Webhook | `WEBHOOK_RATE_LIMIT_MAX` = 120 / min | `POST /payments/webhook` |

The webhook limit is deliberately generous: a 429 to a real gateway makes it
retry the same event for hours, and the HMAC signature is the real gate there.

Request bodies are capped at `JSON_BODY_LIMIT` (32kb).

---

## Invariants worth knowing

These are the things a frontend can rely on without defensive code.

1. **The number shown is the number charged.** One pricing engine serves the cart, the quote and order creation. `create_order` is handed the totals and does not recompute them.
2. **Tax is added on top of the price.** Each line is taxed at its product's `taxPercent`, rounded half up to the paisa; the order's `taxPaise` is the sum of the lines'. The delivery fee is never taxed. `total = subtotal − discount + deliveryFee + tax`, always.
3. **Order creation is one transaction.** Order, items, first history entry, payment intent, stock reservation and cart checkout commit together or not at all. A request that dies halfway leaves the cart exactly as it was.
4. **404 means "not yours or not there".** Never probe for existence with status codes.
5. **Public store pages need no token**, and personalise with one.
6. **Ownership is enforced in application code**, with RLS on every table as defense in depth. The API uses the service-role key, which bypasses RLS by design.
7. **Nothing is soft-deleted silently.** A withdrawn product is still listed with `isPurchasable: false`, and an order is cancelled rather than removed.


### Delivery network (migration 0054)

One delivery request per delivery order. Every enabled option is quoted —
CPSE's own riders (an approved, online rider seen in the last 10 minutes
within `searchRadiusKm` of the shop and not on a delivery) and the partners
(Rapido, Uber Direct; `mock` until partner access) — and one is chosen by
`selection`: `own_fleet_first` (default), `cheapest` or `fastest`. Own fleet:
the nearest free rider gets an offer for `offerTimeoutSeconds`; a decline or
timeout offers the next one, and after `maxOfferAttempts` the best partner is
booked. A partner is booked with the request id as its reference, so a retry
is the same booking; an unknown outcome stays `requested` and the
`delivery-reconciliation` job (every 30 s) asks the partner — it is never sent
to another partner meanwhile. Statuses: `requested`, `searching`, `assigned`,
`picked_up`, `in_transit`, `delivered`, `cancelled`, `failed`. The delivery
moves the order: picked up → `out_for_delivery`, delivered → `completed`
(order history `changed_by: delivery`); while a request is open the shop
cannot move those itself (**409 `DELIVERY_IN_PROGRESS`**). A cancelled or
rejected order cancels its delivery (and the partner booking). The rider says
the shop's 4-digit pickup code at pickup and the customer's drop code at the
door; five wrong codes lock it (**429 `OTP_LOCKED`**). Distances are
straight-line from stored coordinates. Rider pay (`riderBasePaise +
riderPerKmPaise × km`, or `riderCancelPaise` when a delivery they accepted is
called off) is separate from the customer's delivery fee.

| | |
|---|---|
| `GET /merchant/stores/:storeId/delivery-preference` | Bearer, merchant, own store. `{ preference: ask\|cpse\|own, deliveryOn }`: who delivers this shop's orders by default. `ask` until saved (migration 0068). |
| `PUT /merchant/stores/:storeId/delivery-preference` | Bearer, merchant, own store. `{ preference }` → same shape. `cpse`: CPSE delivery is requested by itself when an order moves to `preparing` (once per order; a failure never stops the order). `own` and `ask` never request it. Before 0068: **409 `NOT_READY`**. |
| `GET /merchant/stores/:storeId/orders/:orderId/delivery` | Bearer, merchant. `{ delivery \| null, canRequest, deliveryOn, preference }`. `delivery`: `{ id, orderId, storeId, status, statusLabel, provider, providerLabel, distanceKm, failureReason, cancelReason, bookingRef, pickupOtp (until pickup), rider: { id, name, phone, vehicleType, vehicleNumber } \| null, providerCostPaise, timeline: [{ status, label, source, note, at }], createdAt, assignedAt, pickedUpAt, deliveredAt, proofPhoto: { takenAt } \| null }`. The customer and admin views share `proofPhoto`. |
| `POST /merchant/stores/:storeId/orders/:orderId/delivery` | Bearer, merchant. No body. Accepted / preparing / out-for-delivery delivery orders. Idempotent: an open request is returned as it is. `{ delivery }`. Off: **409 `DELIVERY_OFF`**; no shop location: **422 `STORE_LOCATION_MISSING`**. Nothing available ends `failed` with `failureReason`; ask again later. |
| `GET /merchant/stores/:storeId/orders/:orderId/delivery/proof-photo` | Bearer, merchant, own store's order only. `{ url, expiresInSeconds }`; **404** when there is no photo. |
| `POST /merchant/stores/:storeId/orders/:orderId/delivery/cancel` | Bearer, merchant. `{ reason }`. Before pickup only (**409** after). A partner that does not answer: **503 `PARTNER_UNREACHABLE`**, and the delivery stays open. A rider who had accepted is paid `riderCancelPaise`. |
| `GET /orders/:orderId/delivery` | Bearer, customer. `{ delivery \| null }`: the shared fields plus `dropOtp` (while a rider has it) and `rider: { name (first name), phone (masked), vehicleType }`. |
| `GET /orders/:orderId/delivery/proof-photo` | Bearer, customer, own order only (else **404**). `{ url, expiresInSeconds }`: a short-lived link to the rider's photo at the door; **404** when there is none. |
| `POST /delivery/webhooks/:provider` | Public; `rapido` or `uber_direct`. Signed by the partner (mock: `x-cpse-signature`, HMAC-SHA256 of the raw body with `DELIVERY_WEBHOOK_SECRET`). Stored once per event id (a repeat answers `{ received: true, duplicate: true }`); a bad signature is stored and refused **401**. Statuses never move backwards. |
| `POST /rider/auth/register` | Public. `{ email, password, fullName, phone, vehicleType: bicycle\|scooter\|motorbike\|car, vehicleNumber? }` → **201** `{ rider, session, emailConfirmationRequired }`. Starts `applied`. |
| `POST /rider/auth/login` | Public. `{ email, password }` → `{ rider, session, roles: ['rider'] }`. Not a rider (or a shop account): **403 `NOT_A_RIDER`**. |
| `POST /rider/auth/apply` | Bearer, customer account. `{ fullName, phone, vehicleType, vehicleNumber? }` → **201** `{ rider }`. Already applied: **409**. |
| `GET /rider/me` | Bearer, rider. `{ rider: { id, fullName, phone, vehicleType, vehicleNumber, emergencyContactName, emergencyContactPhone, zoneId, status: applied\|approved\|rejected\|suspended, statusLabel, statusReason, isOnline, lastSeenAt, documents: [{ id, type, label, uploadedAt }], missingDocuments, createdAt } }`. |
| `PATCH /rider/me` | Bearer, rider. Any of `{ fullName, phone, vehicleType, vehicleNumber, emergencyContactName, emergencyContactPhone }`. |
| `POST /rider/me/documents/:docType` | Bearer, rider. Multipart `file` (JPEG/PNG/WebP/PDF, ≤ 5 MB) for `id_proof`, `driving_licence`, `vehicle_rc` (not for bicycles), `photo`. Private storage; → **201** `{ rider }`. |
| `POST /rider/availability` | Bearer, rider. `{ online, lat?, lng? }`. Going online needs approval (**403**). Send the location every few minutes while online. |
| `GET /rider/offers` | Bearer, approved rider. `{ offers: [{ id, expiresAt, toPickupKm, tripKm, etaMinutes, payPaise, bonusPaise, pickup: { name, phone, address, mapsUrl }, dropArea, collectCashPaise }] }`. `bonusPaise`: peak bonuses that apply if it is finished while their window is open (migration 0059); the database decides at the door. |
| `POST /rider/offers/:assignmentId/accept` | Bearer, approved rider. → `{ delivery }` (rider view: `pickup`, `drop: { name, phone, address, mapsUrl }`, `orderNumber`, `collectCashPaise`, `payPaise`). Moved on: **409 `OFFER_GONE` / `OFFER_EXPIRED`**; already carrying `maxActiveDeliveries`: **409 `RIDER_BUSY`**. |
| `POST /rider/offers/:assignmentId/reject` | Bearer, rider. → `{ declined: true }`; the next rider is offered it. |
| `GET /rider/deliveries` | Bearer, rider. `?scope=active\|history`. Paged. `{ deliveries }` (rider view). |
| `GET /rider/deliveries/:requestId` | Bearer, rider. Their own only. `{ delivery }`. |
| `POST /rider/deliveries/:requestId/picked-up` | Bearer, rider. `{ otp }` (the shop's pickup code). Wrong: **422 `WRONG_OTP`**. Moves the order out for delivery. |
| `POST /rider/deliveries/:requestId/proof-photo` | Bearer, rider, own delivery. Multipart, one field `file` (JPEG, PNG or WebP, at most 5 MB; else **422 `PHOTO_INVALID`** / **413**). After pickup and before delivery only (**409** otherwise). Re-encoded without metadata into private storage; a retake replaces the earlier photo. **201** `{ delivery }` with `proofPhoto: { takenAt }`. |
| `POST /rider/deliveries/:requestId/delivered` | Bearer, rider. `{ otp }` (the customer's code). Completes the order and records the rider's pay and any bonuses (one locked database step, `post_rider_earnings`, never twice; a job fills in any that were missed). While `proofPhotoRequired` is on and there is no photo: **422 `PROOF_PHOTO_REQUIRED`**, checked before the code (no attempt used); the database refuses it too. |
| `POST /rider/deliveries/:requestId/cannot-deliver` | Bearer, rider. `{ reason }`. Before pickup: released to the next rider. After pickup: the delivery fails and the shop decides; the rider gets `riderCancelPaise`. |
| `GET /rider/statements` | Bearer, rider. The rider's own last 12 weeks with pay. `{ weeks: [{ start, endsOn, isOver, trips, tripsPaise, bonusPaise, otherPaise, totalPaise, unpaidPaise }], ready }`. |
| `GET /rider/earnings` | Bearer, rider. Paged. `{ summary: { unpaidPaise, paidPaise, todayPaise, deliveries }, earnings: [{ id, deliveryId, kind: delivery\|cancellation\|peak_bonus\|target_bonus\|adjustment, amountPaise, distanceKm, note, paid, at }], payouts: [{ id, amountPaise, earningsCount, reference, note, at }] }`. A bonus's `note` is the rule's name when it was earned; an `adjustment` (signed, `deliveryId` null) carries the admin's reason. `summary.todayPaise` is the India-time day. `summary.deliveries` counts delivery pay lines only. |
| `GET /rider/incentives` | Bearer, rider. Today's bonuses, India time: `{ date, bonuses: [{ id, name, kind: peak\|daily_target, amountPaise, daysOfWeek, startTime, endTime, targetDeliveries, zone, startsOn, endsOn, isActive, state, progress?, earnedPaise }] }`. Peak `state`: `later`, `now`, `over`; daily target `state`: `open` or `earned`, with `progress` (deliveries finished today, up to the target). Before migration 0059: no bonuses. |
| `GET /admin/delivery/settings` | Bearer, admin (`delivery.view`). `{ settings: { isActive, selection, offerTimeoutSeconds, maxOfferAttempts, searchRadiusKm, avgSpeedKmph, riderBasePaise, riderPerKmPaise, riderCancelPaise, proofPhotoRequired, maxActiveDeliveries, updatedAt } }`. Starts **off**; `proofPhotoRequired` (migration 0058) starts off; `maxActiveDeliveries` (1–5, migration 0059) starts at 1. A rider at the limit gets no offers and cannot be assigned more; a database trigger holds the limit for every writer. |
| `PUT /admin/delivery/settings` | Bearer, admin (`delivery.manage`). Any of those fields. Logged with from/to. |
| `GET /admin/delivery/incentives` | Bearer, admin (`delivery.view`). `{ rules: [rule], available }` (newest first; `available` is false before migration 0059). A rule: `{ id, name, kind, amountPaise, daysOfWeek (0 = Sunday), startTime, endTime, targetDeliveries, zone: { id, name } \| null, startsOn, endsOn, isActive, updatedAt }`. |
| `POST /admin/delivery/incentives` | Bearer, admin (`delivery.manage`). Peak: `{ kind: 'peak', name, amountPaise (1–100000), startTime 'HH:MM', endTime 'HH:MM' (after start, same day), daysOfWeek?, zoneId?, startsOn?, endsOn?, isActive? }`, a bonus for each CPSE delivery **finished** in the window (India time). Daily target: `{ kind: 'daily_target', name, amountPaise, targetDeliveries (1–100), daysOfWeek?, zoneId?, startsOn?, endsOn?, isActive? }`, paid once per rider per day when the count is reached. A zone counts deliveries picked up inside it. → **201** `{ rule }`. Logged. Before 0059: **409**. |
| `PATCH /admin/delivery/incentives/:ruleId` | Bearer, admin (`delivery.manage`). Any of `name, amountPaise, daysOfWeek, startTime, endTime, targetDeliveries, zoneId, startsOn, endsOn, isActive` (the kind cannot change). Bonuses already earned keep their amount and name; a rule counts as it stands when a delivery's pay is written (normally the moment it is finished). `startsOn` cannot be in the past. **422 `INVALID_INCENTIVE`**; unknown: **404**. Logged with from/to. Rules are paused, never deleted. |
| `POST /admin/riders/:riderId/adjustments` | Bearer, admin (`payouts.manage`). `{ amountPaise (signed, not 0), note (3–300, the reason), key (8–80, any unique string per correction) }`. Adds a correction line to the rider's earnings (migration 0059); lines are never edited. The same `key` again changes nothing. → **201** rider detail. Logged as `rider_earning_adjusted`. Before 0059: **409**. |
| `GET /admin/delivery/reports` | Bearer, admin (`delivery.view`). `?from=YYYY-MM-DD&to=YYYY-MM-DD` (India dates, inclusive, at most 92 days; **422 `INVALID_RANGE`**), optional `provider` (`own_fleet`, `rapido`, `uber_direct`) and `zoneId` (a zone, or `none` for outside every zone). Deliveries are counted by when they were asked for; a zone is the one whose circle holds the pickup point (nearest centre if several). Money (`customerFeePaise`, `partnerCostPaise`, `partnerCostAtRiskPaise`, `riderPayPaise`, and in `totals` `riderAdjustmentsPaise`) only for roles with `delivery.reports` (super admin, operations, finance); others get counts and times, with `includesMoney: false`. → `{ report: { range, filters, truncated, includesMoney, totals, byProvider: [{ provider, label, …}], byZone: [{ zoneId, name, …}], byDay: [{ date, …}], failures: { reasons: [{ status, reason, count }], stoppedBy: [{ source, label, failed, cancelled }], latest: [{ id, status, at, storeName, orderNumber, provider, providerLabel, reason, stoppedBy }] } } }`. Each figure set: `{ total, delivered, failed, cancelled, open, successRate (delivered ÷ ended, %, null if none ended), avgMinutesToDoor, avgMinutesPickupToDoor, customerFeePaise (the order's delivery fee once per order, on its delivered or latest request in the range; 0 for cancelled or rejected orders), partnerCostPaise (partners' quoted price for trips they delivered), partnerCostAtRiskPaise (quoted price of booked partner trips that failed or were cancelled; they may still be charged), riderPayPaise (CPSE riders' pay and bonuses tied to these deliveries; a daily target sits on the delivery that reached it) }`; `totals.riderAdjustmentsPaise`: pay corrections made in the range (null when filtered by zone or a partner). `byProvider` includes `provider: null` (“Not chosen yet”). Reasons are typed text; runs of 10+ digits are masked. `truncated`: more than 20,000 deliveries; narrow the range. Read-only. |
| `GET /admin/delivery/reports/export` | Bearer, admin (`delivery.reports`). Same query. `text/csv`, one row per delivery: `asked_at_india, order_number, shop, partner, zone, status, distance_km, minutes_to_door, minutes_pickup_to_door, customer_fee_rupees, partner_cost_rupees, partner_cost_at_risk_rupees, rider_pay_rupees, stopped_by, reason, delivery_id`; the money columns follow the same rules as the report, so they add up to its totals. No customer names, phones or addresses; cells that could run as spreadsheet formulas are escaped. `X-Report-Truncated: true` past 20,000 rows. Each download is written to the server log with the admin and the filters. |
| `GET /admin/finance/reconciliation` | Bearer, admin (`reconciliation.view`: super admin, finance). `?from=YYYY-MM-DD&to=YYYY-MM-DD` (India dates, inclusive, at most 92 days; **422 `INVALID_RANGE`**). Where the money went, from existing records. Read-only, and not a settlement statement (what shops owe for their own campaigns is collected through `/admin/finance/shop-campaigns`). → `{ finance: { range, truncated, discounts: { coins: { orders, coins, discountPaise, cpsePaise, shopPaise, reversedOrders }, cpseCoupons: { uses, discountPaise, shopDeliveryWaivedPaise, cpseDeliveryWaivedPaise }, campaignCoins: { cpse, shops: { grants, coins, coinsTakenBack, valuePaise } }, cpseFundedPaise, shopFundedPaise }, shops: [{ storeId, storeName, orders, coinDiscountPaise, cpseCoinPaise, shopCoinPaise, cpseCouponPaise, shopCampaignPaise, netDiscountFundingPaise }], vouchers: { issued, issuing, failed: { count, faceValuePaise, coinValuePaise }, providerCostKnown: false }, riders: { earnedPaise, byKind, paidOutPaise, payouts, unpaidNowPaise, ridersOwed, ridersBelowZero: { count, amountPaise } }, delivery: { customerFeePaise, partnerCostPaise, partnerCostAtRiskPaise, riderPayPaise, riderAdjustmentsPaise, marginPaise }, payments: { online: { count, amountPaise, byProvider }, cash, khata: { count, amountPaise }, refunded: { count, amountPaise, byMethod }, refundsFailed, refundsOpenNow: { count, amountPaise } } } }`. **Coin discounts:** by when the order was placed, at current amounts (coins given back for unpacked items are off); called-off orders and fully given-back ones are left out, so a past range can change when an order is cancelled. **CPSE coupons:** uses still applied; free delivery counts against CPSE at the shop only when no CPSE delivery carried the order (`shopDeliveryWaivedPaise`), otherwise it is a fee CPSE gave up (`cpseDeliveryWaivedPaise`, already in the delivery figures). **Campaign coins:** as granted less coins taken back since; CPSE's are a liability until spent and are not in `cpseFundedPaise`; a shop's are charged to the shop when granted. `cpseFundedPaise` = CPSE coin share + CPSE coupon discounts + free delivery at shops; `shopFundedPaise` = shop coin share + shop campaign coins. **Per shop** (`netDiscountFundingPaise`): CPSE coin share + CPSE coupons there − the shop's campaign coins; discount funding only, not a full settlement (online takings, cash and khata are not in it). **Riders:** `unpaidNowPaise` is what each rider is owed now, whatever the date; a rider left below zero by corrections is in `ridersBelowZero`, never netted against others. **Payments:** charges marked paid in the range: `online` through the payment provider (a combined checkout once, by its parent charge), `cash` taken at the counter or door, `khata` credit given; refunds by when they completed (`refunded`) or failed (`refundsFailed`, leaving out ones tried again); `refundsOpenNow` is every refund open now. `truncated`: some source had more than 20,000 rows; narrow the range. |
| `GET /admin/finance/shop-campaigns` | Bearer, admin (`reconciliation.view`). What shops owe CPSE for their own coin campaigns (migration 0064) → `{ ready, shops: [{ storeId, storeName, chargedPaise, refundedPaise, collectedPaise, waivedPaise, creditPaidPaise, correctedCollectedPaise, correctedWaivedPaise, correctedCreditPaidPaise, waiverReleasedPaise, waivedOpenPaise, owedPaise, grants, lastGrantAt, lastSettlementAt }], totals: { owedPaise, creditPaise, collectedPaise, waivedPaise } }`, most owed first. `charged` is the coins the shop's campaigns gave at the coin value then; `refunded` the value of those coins refunds took back (coins that expire unspent stay charged). `owed` is folded in time order: grants add; refunds, collections and write-offs subtract; paybacks of credit add back; corrections undo part of an earlier entry. Whenever it goes below zero it first uses up what is still written off, newest first (`waiverReleasedPaise`; `waivedOpenPaise` still stands), so only money collected becomes a credit (`owed` below zero). The columns reconcile: owed = charged − refunded − collected − waived + creditPaid + correctedCollected + correctedWaived − correctedCreditPaid + waiverReleased. `ready: false` until 0064 is applied. |
| `GET /admin/finance/shop-campaigns.csv` | Bearer, admin (`reconciliation.view`). `text/csv` of the list above: `shop, charged_rupees, refunded_rupees, collected_rupees, waived_rupees, credit_paid_rupees, corrected_collected_rupees, corrected_waived_rupees, corrected_credit_paid_rupees, waiver_released_rupees, owed_rupees, grants, last_grant_at, last_settlement_at` (the columns add up to `owed_rupees`). Logged. |
| `GET /admin/finance/shop-campaigns/:storeId` | Bearer, admin (`reconciliation.view`). One shop → `{ balance, campaigns: [{ id, name, startsAt, endsAt, isActive, approved, coinsGiven, coinsTakenBack, chargedPaise, refundedPaise }], settlements: [{ id, kind, amountPaise, correctsId, openPaise, owedBeforePaise, reference, note, recordedBy, at }] }`; `openPaise` is what still stands of a write-off (null for other kinds). No such shop → **404**; 0064 not applied → **409 `NOT_READY`**. |
| `POST /admin/finance/shop-campaigns/:storeId/settlements` | Bearer, admin (`payouts.manage`). `{ kind, amountPaise, reference?, note?, correctsId?, idempotencyKey }`. `collected`: money the shop has already paid CPSE (needs `reference`, e.g. the UTR), at most what is owed. Not linked to shop payouts (0070): taking it out of a payout with a payable adjustment as well would collect it twice. `waived`: written off (needs `note`), at most what is owed. `credit_paid`: money CPSE has already paid back to a shop in credit (needs `reference`), at most the credit. `correction`: undoes part or all of an earlier collected, waived or credit_paid row of this shop (`correctsId`, needs `note`), at most what is left of it (for a write-off, what still stands of it; none → **409**). Nothing moves money. One locked step (`record_shop_campaign_settlement`): over the limit → **422 `ABOVE_OWED`**; nothing owed or no credit → **409**; a reference already used for the shop → **409**; a bad `correctsId` → **422 `BAD_CORRECTION`**. The same `idempotencyKey` with the same details returns the result without writing; with other details, or for another shop → **409**. → **201** `{ settlementId, balance, campaigns, settlements }`. Logged as `shop_campaign_collected`, `_waived`, `_credit_paid` or `_corrected`. Rows are append-only. |
| `GET /admin/finance/reconciliation/shops.csv` | Bearer, admin (`reconciliation.view`). Same query. `text/csv`, discount funding by shop (not a full settlement): `shop, orders_with_coins, coin_discount_rupees, cpse_coin_share_rupees, shop_coin_share_rupees, cpse_coupon_rupees, shop_campaign_coins_rupees, net_discount_funding_rupees`. Shop names and amounts only; cells that could run as spreadsheet formulas are escaped. `X-Report-Truncated: true` when a source was cut short. Each download is written to the server log with the admin and the range. |
| `GET /admin/delivery/summary` | Bearer, admin (`delivery.view`). `{ summary: { lastSevenDays: { total, byStatus, byProvider: { [code]: { total, delivered, failed, cancelled } } }, open, riders: { applied, approved, online } } }`. |
| `GET /admin/delivery/providers` | Bearer, admin (`delivery.view`). `{ providers: [{ code, name, isEnabled, priority, maxCostPaise, maxEtaMinutes }] }`. |
| `PATCH /admin/delivery/providers` | Bearer, admin (`delivery.manage`). `{ code: own_fleet\|rapido\|uber_direct }` plus any of `{ isEnabled, priority, maxCostPaise, maxEtaMinutes }` → `{ provider }`. Logged. |
| `GET /admin/delivery/zones` | Bearer, admin (`delivery.view`). `{ zones: [{ id, name, city, centreLat, centreLng, radiusKm, isActive }] }`. |
| `POST /admin/delivery/zones` | Bearer, admin (`delivery.manage`). `{ name, city?, centreLat, centreLng, radiusKm, isActive? }` → **201** `{ zone }`. |
| `PUT /admin/delivery/zones/:zoneId` | Bearer, admin (`delivery.manage`). Same body → `{ zone }`. |
| `GET /admin/delivery/requests` | Bearer, admin (`delivery.view`). `?status=open\|<status>`. Paged. `{ deliveries: [{ …, storeName, orderNumber }] }` (no codes). |
| `GET /admin/delivery/requests/:requestId/proof-photo` | Bearer, admin (`delivery.view`). `{ url, expiresInSeconds }`; **404** when there is no photo. |
| `GET /admin/delivery/requests/:requestId` | Bearer, admin (`delivery.view`). `{ delivery, quotes: [{ provider, providerLabel, serviceable, pricePaise, etaMinutes, reason, chosen, at }], offers: [{ id, rider: { id, name }, status, distanceKm, offeredAt, respondedAt, by }] }`. |
| `POST /admin/delivery/requests/:requestId/assign` | Bearer, admin (`delivery.manage`). `{ riderId }`: assigns an approved, free rider directly (still `requested`/`searching`). Logged. |
| `POST /admin/delivery/requests/:requestId/cancel` | Bearer, admin (`delivery.manage`). `{ reason }`. Logged. |
| `GET /admin/riders` | Bearer, admin (`delivery.view`). `?status=&search=` (name or phone). Paged. `{ riders: [{ …rider, onDelivery }] }`. |
| `GET /admin/riders/:riderId` | Bearer, admin (`delivery.view`). `{ rider (with email), documents: [{ id, type, label, mimeType, uploadedAt }], earnings }`. |
| `GET /admin/riders/:riderId/documents/:documentId/url` | Bearer, admin (`riders.manage`). `{ url, expiresInSeconds }` — a short-lived signed URL. |
| `POST /admin/riders/:riderId/approve` | Bearer, admin (`riders.manage`). `{ reason? }`. Needs every document (**409** lists what is missing). Logged. |
| `POST /admin/riders/:riderId/reject` | Bearer, admin (`riders.manage`). `{ reason }`. Logged. |
| `POST /admin/riders/:riderId/suspend` | Bearer, admin (`riders.manage`). `{ reason }`. Not while on a delivery (**409**). Takes them offline. Logged. |
| `POST /admin/riders/:riderId/reinstate` | Bearer, admin (`riders.manage`). `{ reason }`. Logged. |
| `GET /admin/riders/statements` | Bearer, admin (`payouts.manage`). Paged. Query `week` (any date in the week; default: the last finished one). Weeks run Monday–Sunday, India time. `{ week: { start, endsOn, isOver }, statements: [{ rider: { id, name, phone }, trips, tripsPaise, bonusPaise, otherPaise, totalPaise, carriedPaise (unpaid from before the week), duePaise (all unpaid up to the week's end) }], totals: { totalPaise, duePaise }, ready }`. Totals cover every page. `ready: false` before migration 0068. |
| `GET /admin/riders/:riderId/statement` | Bearer, admin (`payouts.manage`). Query `week` as above. `{ week, statement, laterCorrectionsPaise (unpaid corrections made after the week; not in `duePaise`), lines: [{ id, deliveryId, kind, amountPaise, distanceKm, note, paid, at }], payouts: [{ id, amountPaise, reference, note, at }] }`. Before 0068: **409 `NOT_READY`**. |
| `POST /admin/riders/:riderId/statement/paid` | Bearer, admin (`payouts.manage`). `{ week, amountPaise, reference, note? }` → **201**, the statement. Records money already transferred outside CPSE. Settles every unpaid line up to the week's end, only if they still add up to `amountPaise` (else **409 `AMOUNT_CHANGED`**, nothing recorded). Later lines stay for the next statement. Week not over, nothing owed, or reference already used: **409**. Logged. |
| `POST /admin/riders/:riderId/payouts` | Bearer, admin (`payouts.manage`). `{ reference, note? }`. Records a payout made outside the app (no bank details are held) covering **every** unpaid earning; the amount is computed. Nothing owed (including when corrections leave nothing owed), or the same `reference` already recorded for this rider: **409**. One locked database step (`record_rider_payout`, migration 0059), so two admins cannot pay the same lines twice. → **201** rider detail. Logged. |


### Platform coupons and referrals (migration 0055)

**Platform coupons** (decision D2) live in the same `coupons` table with no
store (`source: platform`) and go through the same checkout rules and the
same row-locked re-check in `create_order`. A code is looked up as this
shop's coupon first, then as a CPSE-wide one. They can be limited to shop
types (`shopCategories`; else every shop; the order refuses
`COUPON_INVALID: not_here`), to `audience` `all` / `new` / `returning` judged
across all of CPSE, and kept apart from coins (`stackableWithCoins: false` →
the quote's `coins.reason` is `not_with_coupons`). Quote coupons carry
`isPlatform` and `stackableWithCoins`; the "coupons for you" list includes
active CPSE coupons. CPSE funds them.

**Referrals.** Admin settings add `referralEnabled` (off by default),
`referrerBonus` (50), `refereeBonus` (25), `referralMinOrderPaise`,
`maxReferralsPerCustomer` (50 or null). A new customer enters a friend's code
before their first order (once; not their own; not the same phone). When that
first order completes (and meets the minimum), the `reward_referral` trigger
gives both bonus coins once, with the usual pending window.

| | |
|---|---|
| `GET /me/referral` | Bearer, customer. `{ enabled, code, shareUrl, referrerBonus, refereeBonus, minOrderPaise, invited: [{ id, name (first name), status: pending\|rewarded\|rejected, joinedAt, rewardedAt }], referredBy: { status } \| null, canEnterCode }`. The code is made on first ask. |
| `POST /me/referral/apply` | Bearer, customer. `{ code }` (any case) → the same shape. Errors: **409 `REFERRALS_OFF` / `REFERRAL_SELF` / `REFERRAL_TOO_LATE` / `REFERRAL_LIMIT`**, **404 `REFERRAL_CODE_INVALID`**, **409** a second code. |
| `GET /admin/coupons` | Bearer, admin (`rewards.view`). `{ coupons: [{ id, code, title, description, discountType, percentOff, amountOffPaise, maxDiscountPaise, minOrderPaise, startsAt, endsAt, maxUses, maxUsesPerCustomer, audience, shopCategories, stackableWithCoins, isActive, uses, discountGivenPaise, createdAt }] }`. |
| `POST /admin/coupons` | Bearer, admin (`rewards.configure`). `{ code, title, discountType: percent\|flat\|free_delivery, percentOff?, amountOffPaise?, description?, minOrderPaise?, maxDiscountPaise?, startsAt?, endsAt?, maxUses?, maxUsesPerCustomer?, audience?: all\|new\|returning, shopCategories?, stackableWithCoins?, isActive? }` → **201** `{ coupon }`. Taken code: **409 `COUPON_CODE_TAKEN`**. Logged. |
| `GET /admin/coupons/campaigns` | Bearer, admin (`rewards.view`). CPSE coupon campaigns (migration 0061) → `{ campaigns: [campaign], ready }` (`ready: false` until 0061 is run). A campaign: `{ id, name, storeId, fundedBy ('cpse' | 'shop'), budgetPaise, startsAt, endsAt, isActive, state ('upcoming' | 'running' | 'paused' | 'ended'), spent: { paise, remainingPaise, uses, customers }, coupons: [{ id, code, title, isActive }], createdAt }`. A campaign puts coupons under one rupee budget: the discount plus waived delivery of every order using one of them. The database checks it as each use is recorded, under a lock on the campaign, and refuses the order (**422 `COUPON_INVALID`**, reason `budget_used`, or `campaign_over` when switched off or outside its dates) rather than give part of a discount; the quote shows the same reasons first. Spent counts uses still applied, so a cancelled order gives its amount back. Each use keeps the campaign it counted for (and its amounts), so taking a coupon out later does not change what was spent. A multi-shop checkout is quoted shop by shop: two shops' coupons from one nearly used campaign can pass the quote and be refused together at placement. A coupon is in one campaign at a time (**409**); personal coupons cannot join. |
| `POST /admin/coupons/campaigns` | Bearer, admin (`rewards.configure`). `{ name, budgetPaise (₹1–₹1 crore), startsAt, endsAt, couponIds? }`: CPSE coupons only (**422** otherwise). Start not in the past, at most a year long (**422 `INVALID_CAMPAIGN`**). Logged. → 201 `{ campaign }`. |
| `PATCH /admin/coupons/campaigns/:campaignId` | Bearer, admin (`rewards.configure`). Any of `name, budgetPaise, startsAt (before it starts), endsAt, couponIds (the full list), isActive`. The budget cannot go below what was given (**422**). An ended campaign can only let coupons go (`couponIds` a subset; anything else **409**), so they can run alone or join another. A shop's campaign: **404**. Logged. → `{ campaign }`. |
| `PATCH /admin/coupons/:couponId` | Bearer, admin (`rewards.configure`). Any of the fields after `discountType` (not the code or type). Logged with from/to. |
| `GET /admin/referrals` | Bearer, admin (`rewards.view`). `?status=pending\|rewarded\|rejected`. Paged. `{ referrals: [{ id, code, status, referrer, referee: { id, name, email, phone }, referrerCoins, refereeCoins, rejectedReason, createdAt, rewardedAt }] }`. |
| `POST /admin/referrals/:referralId/reject` | Bearer, admin (`rewards.adjust`). `{ reason }`. Pending only (a rewarded one is undone with a wallet adjustment). Logged. |

### Google Maps for shops (migration 0057)

Phase 1 is a guided flow: the merchant creates or claims their Business
Profile on Google themselves, using details prefilled from the shop, and
points its website at the shop's permanent link (`PUBLIC_APP_URL/store/<slug>`).
CPSE records how far they got. Nothing calls Google, and the status is the
merchant's own report. Every change is logged by trigger in
`google_connection_events`. Off until an admin switches it on.

`status`: `not_started` → `in_progress` → `pending_verification` →
`verified`, or `disconnected`. `path`: `new_listing` (the shop was not on
Google Maps) or `existing_listing`.

| | |
|---|---|
| `GET /merchant/stores/:storeId/google` | Bearer, merchant, own store. `{ google: { available, status, path, mapsUrl, storefrontLinked, storefrontLinkOutdated, statusChangedAt, updatedAt, storefrontUrl, isPublished, profileGaps: [address\|location\|phone\|hours], prefill: { name, category, phone, website, address, latitude, longitude, openingHours } } }`. `available: false` while the feature is off. `storefrontLinkOutdated` is true when the merchant confirmed a link and the shop's slug changed since. |
| `PUT /merchant/stores/:storeId/google` | Bearer, merchant, own store. Any of `{ path?: new_listing\|existing_listing\|null, status?, mapsUrl?: string\|null, storefrontLinked?: boolean }` → the same shape as GET. `mapsUrl` must be a Google Maps link (`https://maps.app.goo.gl/…`, `https://g.page/…`, `https://www.google.com/maps/…`, `https://maps.google.com/…`). A status past `not_started` needs a `path`; `verified` needs a `mapsUrl` (**422**). `not_started` clears everything. Feature off: **409 `GOOGLE_MAPS_OFF`**. |
| `GET /merchant/stores/:storeId/google/history` | Bearer, merchant, own store. Paged (max 50), newest first. `{ events: [{ id, at, fromStatus, toStatus, path, mapsUrl, storefrontLinked, by: merchant\|admin\|system }] }`. |
| `GET /admin/google/settings` | Bearer, admin (`google.view`). `{ settings: { isEnabled } }`. |
| `PUT /admin/google/settings` | Bearer, admin (`google.manage`). `{ isEnabled }` → `{ settings }`. Logged. |
| `GET /admin/google/connections` | Bearer, admin (`google.view`). `?status=in_progress\|pending_verification\|verified\|disconnected\|stalled`. Paged, oldest change first. Shops that have started only. `{ connections: [{ store: { id, name, slug, city, isPublished }, status, path, mapsUrl, storefrontLinked, storefrontLinkOutdated, statusChangedAt, updatedAt, stalled }], counts: { in_progress, pending_verification, verified, disconnected, stalled } }`. `stalled`: in progress or waiting for Google with no change for 14 days. |

### Monitoring alerts (migration 0065)

A background job, a delivery partner or a voucher provider that fails three
times in a row opens one alert. Partners are counted per operation (quotes,
bookings, cancellations, status checks, issuing). "Not serviceable" is an
answer, not a failure. An alert closes by itself on the next success
(`resolution: recovered`). Admins who can see alerts also get an email when
`NOTIFY_CHANNEL_PROVIDER` is set up. `ready: false` means the migration has
not been applied yet, so nothing is recorded.

| | |
|---|---|
| `GET /admin/alerts` | Bearer, admin (`alerts.view`). `?state=open\|resolved\|all` (default `open`), paged (max 50), newest first. `{ alerts: [{ id, kind: job\|delivery_partner\|voucher_provider, subject, operation, title, failures, lastError, firstFailedAt, lastFailedAt, openedAt, acknowledgedAt, acknowledgedBy, resolvedAt, resolution: recovered\|closed }], ready }`. |
| `GET /admin/alerts/summary` | Bearer, admin (`alerts.view`). `{ open, unseen, latest: { id, title } \| null, ready }`. `unseen`: open and not acknowledged. |
| `POST /admin/alerts/:alertId/acknowledge` | Bearer, admin (`alerts.manage`). `{}` → `{ alert }`. It stays open until it recovers. Already closed: **409**. Logged. |
| `POST /admin/alerts/:alertId/close` | Bearer, admin (`alerts.manage`). `{ reason }` → `{ alert }`. Starts the count again. Already closed: **409**. Logged. |

### Shop payouts (migration 0070)

Customers pay CPSE online; CPSE owes each shop its share of a completed order
and sends it to the shop's account through a payout partner (`PAYOUT_PROVIDER`:
`mock` moves no money, `razorpayx` is RazorpayX). A background job counts
finished orders, sends each shop's money at midnight (India), and follows every transfer to its
end. Payouts are **off** until an admin switches them on, and only orders
completed after the first switch-on are counted. Cash and khata orders are not
part of this.

An order's share = goods paid for by the customer (tax included) + the discounts
CPSE pays for + the delivery fee when the shop delivered − CPSE's commission − the tax on it.
It is due at the first midnight after the order was completed, plus `holdDays`.
Commission is on the goods before tax and delivery, after the shop's own
discounts. All amounts are paise. `testMode: true` means pretend money: test and
real balances never mix. `ready: false` (or **409 `NOT_READY`** on a change)
means the migration has not been applied yet.

Bank account numbers go to the payout partner and are never stored or returned.

| | |
|---|---|
| `POST /payouts/webhook/razorpayx` | **public**, signature-authenticated: `X-Razorpay-Signature` = HMAC-SHA256 of the raw body with `RAZORPAYX_WEBHOOK_SECRET`. The event only names a payout; its state is then read from RazorpayX. **404** while the secret is not set. |
| `GET /merchant/stores/:storeId/payouts/summary` | Bearer, merchant, own store. `{ ready, testMode, balance: { owedPaise, availablePaise, heldPaise, onTheWayPaise }, account, pendingAccount, rejectedAccount, terms: { isEnabled, holdDays, minPayoutPaise, commissionBps, commissionTaxBps, isPaused, pauseReason } }`. An account is `{ id, kind: bank\|upi, holderName, masked, ifsc, status, rejectReason, addedAt, decidedAt }` or null. |
| `GET /merchant/stores/:storeId/payouts` | Bearer, merchant, own store. Paged (max 50), newest first. `{ payouts: [{ id, amountPaise, status: queued\|processing\|paid\|failed\|reversed, statusLabel, account: { kind, masked }, bankReference, failureReason, createdAt, paidAt }] }`. |
| `GET /merchant/stores/:storeId/payouts/statement` | Bearer, merchant, own store. Paged (max 100), newest first. `{ lines: [{ id, kind: order_sale\|platform_discount\|delivery_fee\|commission\|commission_tax\|adjustment\|payout\|payout_returned, label, amountPaise, balanceAfterPaise, order: { id, orderNumber } \| null, payoutId, note, availableAt, at }] }`. |
| `PUT /merchant/stores/:storeId/payouts/account` | Bearer, merchant, own store. `{ kind: 'bank', holderName, accountNumber, ifsc }` or `{ kind: 'upi', holderName, vpa }` → the summary. An admin approves it before it is used; the approved one stays in use until then. **422 `ACCOUNT_REFUSED`**, **503 `PAYOUT_PARTNER_UNAVAILABLE`**. |
| `GET /admin/payouts/overview` | Bearer, admin (`payouts.manage`, as for all below). `{ ready, testMode, provider, settings: { isEnabled, startsAt, commissionBps, commissionTaxBps, holdDays, minPayoutPaise }, totals: { owedPaise, overpaidPaise, onTheWayPaise, paid30DaysPaise, commission30DaysPaise, commissionTax30DaysPaise, accountsWaiting, needsAttention, heldOrders } }`. |
| `PUT /admin/payouts/settings` | `{ isEnabled, commissionBps (0–5000, 250 = 2.5%), commissionTaxBps (0–5000), holdDays (0–30), minPayoutPaise }` → the overview. Applies to orders counted from now on. Logged. |
| `GET /admin/payouts` | `?status=`, paged (max 50). Every shop's payouts, with `store`, `source: system\|admin`, `attempts`, `partnerStatus`, `partnerReference`, `reviewNote`. |
| `GET /admin/payouts/holds` | Paged (max 50), oldest first. Finished orders whose share could not be worked out; each is tried again every 6 hours. `{ holds: [{ order: { id, orderNumber, totalPaise }, store, why, tries, lastTriedAt, since }] }`. |
| `POST /admin/payouts/holds/:orderId/settle` | `{ note }` → the overview. Dealt with by hand: never counted by the job again. What is owed for it is added as a correction. Logged. |
| `GET /admin/payouts/shops` | `?filter=all\|attention\|approve\|due\|no_account\|paused&search=`, paged (max 50). `{ shops: [{ store, owedPaise, availablePaise, onTheWayPaise, account, accountWaiting, isPaused, commissionBps, lastPayout, needsAttention }] }`. |
| `GET /admin/payouts/shops/:storeId` | One shop: balance, accounts, `verifiedNames`, `accountHistory`, `terms`, `payNowPaise`, last 10 `payouts`, last 30 `lines`. |
| `PUT /admin/payouts/shops/:storeId/terms` | `{ commissionBps: number \| null, isPaused, reason }` → the shop. `null` uses the platform's commission. Logged. |
| `POST /admin/payouts/shops/:storeId/pay` | `{ amountPaise }` → the shop. Pays now, or again after a failed payout. The amount must be the one on screen: **409 `AMOUNT_CHANGED`** otherwise, and nothing is sent. Logged. |
| `POST /admin/payouts/shops/:storeId/adjustments` | `{ amountPaise (signed), note, key }` → the shop. A correction line; the same `key` again changes nothing. Logged. |
| `POST /admin/payouts/accounts/:accountId/approve` | `{}` → the shop. Already decided or replaced: **409**. Logged. |
| `POST /admin/payouts/accounts/:accountId/reject` | `{ reason }` → the shop. Logged; the shop is told why. |
| `POST /admin/payouts/:payoutId/reviewed` | `{ wasPaid, note }` → the shop. For a payout the partner contradicted itself about. `wasPaid: true` marks it paid and takes the returned money off the balance again; `false` leaves it returned. Until then nothing more is paid to the shop. Logged. |
