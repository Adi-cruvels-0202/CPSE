# CPSE Project Overview

> Product and engineering handoff for CPSE (Customer Portal & Shopping Experience).
> This document captures the product concept, decisions, implemented capabilities, interaction history, and remaining work visible in the repository as of **9 December 2026** (`main` at `4398842`, migrations through `0055`).
> The delivery network, rider app, platform coins, vouchers, platform coupons/referrals and admin roles are summarised in §9a; their detailed record is [`docs/implementation/DELIVERY_AND_REWARDS_PLAN.md`](docs/implementation/DELIVERY_AND_REWARDS_PLAN.md) §13. What the new-phase spec still needs is in [`docs/new-phase/GAP_ANALYSIS.md`](docs/new-phase/GAP_ANALYSIS.md).

## 1. Product in one sentence

CPSE is a neighbourhood commerce platform where customers discover and order from local shops, while shopkeepers run online orders and in-person counter sales through the same commerce system.

The goal is to help independent stores offer convenient online shopping without losing their direct relationship with customers. It combines storefronts, catalogues, inventory, ordering, merchant operations, customer retention and platform administration.

## 2. People and product areas

### Customers

Customers can discover shops and products, browse categories, save shops, create shopping lists, add products to carts, choose delivery or pickup, place orders, pay, follow fulfilment, message shops, and revisit their shopping history.

### Merchants / shopkeepers

Shopkeepers manage one or more shops, publish storefronts, maintain catalogues and inventory, accept and fulfil orders, record counter sales, and manage customers, payments, loyalty, offers, communications and reports.

### Platform administrators

Administrators review shop verification, manage platform-level records and accounts, and handle escalated customer support. This is distinct from a shop owner’s merchant account.

### Platform operations

The backend owns validation, pricing, stock reservations, order/payment state, tenant isolation, notifications and scheduled maintenance. Customer, merchant and admin interfaces use the same API and database.

## 3. Product principles

- **A shared commerce foundation:** customers and merchants see different workflows over the same shops, products, orders and payments.
- **Mobile-first, calm and clear:** compact navigation, readable cards, predictable actions, and progressively disclosed secondary tools.
- **Local shop identity:** each shop has its own catalogue, availability, hours, fulfilment choices, offers, customer relationship and order queue.
- **Transparent totals:** prices, taxes, discounts, delivery charges, refunds and payment states are determined by the server.
- **A human stays in control:** assistants and automation can explain or propose changes, but important actions are confirmed through normal customer or merchant flows.
- **Traceable money and stock:** financial and inventory changes are recorded and linked to their cause.
- **One origin where possible:** the deployed Node service serves the API and all frontends, which simplifies authentication and avoids cross-origin configuration.

## 4. Application map and versions

The project currently contains the original applications and a redesigned V2 experience. V1 remains available while V2 is developed and evaluated.

| URL | Experience | Source |
|---|---|---|
| `/` | Original customer application (V1) | `frontend/customer/` |
| `/merchant/` | Original merchant application (V1) | `frontend/merchant/` |
| `/admin/` | Original standalone admin build | `frontend/merchant/admin/` |
| `/v2/` | Redesigned customer experience | `frontend-redesign-v2/` |
| `/v2/merchant/...` | Redesigned merchant experience | `frontend-redesign-v2/` |
| `/v2/admin/...` | Redesigned platform admin experience | `frontend-redesign-v2/` |
| `/api/v1/...` | Versioned JSON API | `backend/` |

The main checkout and payment flow, store routes, sign-in links and admin entry points in V2 should stay inside `/v2`. The original V1 URLs intentionally remain separate. The route mounting is implemented in `backend/src/lib/frontendHost.js`.

`main` includes the multi-shop checkout (PRs #43/#44), WhatsApp store manager, partial packing, and the delivery network and rewards work (PR #45). This is source code state; whether a deployment has these commits depends on which branch was merged and deployed.

The rider app is served at `/rider` (V1 build) and `/v2/rider`.

## 5. Technical architecture

### Backend and data

- Node.js with Express, ECMAScript modules and JavaScript.
- Supabase Auth and PostgreSQL, accessed from the server using the service-role key.
- SQL migrations are numbered and applied in order by the project owner in Supabase. The repository currently has migrations through `0055_platform_coupons_and_referrals.sql`. Two files share the number `0048` (`0048_multi_store_checkout.sql`, `0048_whatsapp_store_manager.sql`); `tests/schema.test.js` flags this.
- Zod schemas validate route parameters, query values and request bodies. Merchant records are scoped to owned stores; customer data is scoped to the signed-in customer.
- Money is integer paise. The server recalculates prices and totals instead of trusting client values.
- Orders preserve product, price, variant and address snapshots so later edits do not rewrite order history.
- Inventory, khata, loyalty, refund and other important histories use linked ledger/event records so corrections remain auditable.

### Frontends

- V1 customer: React, React Router and Vite (`frontend/customer/`).
- V1 merchant: React, TypeScript, Vite and TanStack Query (`frontend/merchant/`).
- V2: React, TypeScript, TanStack Start/Router, Tailwind and the existing V2 component system (`frontend-redesign-v2/`).
- The Express frontend host mounts the V2 app at `/v2`, V1 merchant at `/merchant`, admin at `/admin`, and V1 customer at `/`.
- In development, Vite runs in middleware mode inside the backend process. In production, the backend serves built frontend assets and routes.

### Useful source documents

- [README](README.md): setup, commands, deployment shape and core technical rules.
- [Project context](PROJECT_CONTEXT.md): original decisions and historical work log. Some early sections describe the earlier customer-only scope and predate later merchant/admin/V2 work; use the current source and this overview for present state.
- [Project checklist](PROJECT_CHECKLIST.md): original customer portal milestones.
- [Implementation matrix](docs/implementation/ROADMAP_REQUIREMENTS_MATRIX.md): detailed requirement/evidence matrix for the broad commerce roadmap; its summary is a dated audit snapshot and predates the latest V2 and multi-shop changes.
- [Implementation audit](docs/implementation/IMPLEMENTATION_AUDIT.md): architecture rules, capability summary and external integrations still needed.
- [V2 roadmap](frontend-redesign-v2/roadmap.md): original V2 redesign handoff. Some entries may be stale as pages were subsequently added or revised.
- [API reference](backend/docs/API.md): backend routes and payloads.

## 6. Customer experience concept

### Discovery and home

- Present nearby shops grouped into a manageable set of major categories, with subcategories available after entering a category.
- Support a location picker that searches and selects cities/locations; opening the picker is a deliberate icon/button action.
- Search shops and products with a live suggestion dropdown. Product matches should identify shops that sell the queried item; choosing a result navigates to the relevant shop/product.
- Show favourite shops with a heart in the shop card and provide a saved/favourites destination.
- Make shop cards compact and responsive. On mobile, cards should use a balanced two-column layout where space permits, rather than stretching awkwardly across the whole screen.
- Keep category navigation horizontal and usable on phones, with clear start/end controls instead of an always-visible browser-like scrollbar where appropriate.
- Provide a general home assistant that can interpret a product/category query and recommend matching shops. A multi-item list can trigger a shop/price comparison flow.

### Shop page

- Show the shop identity, location, open/closed state, hours, delivery/pickup availability and directions clearly.
- Keep shop actions compact: hours/ordering, location/directions, sharing and related shop actions are grouped into named controls that open a contained detail panel.
- Keep the shop assistant as a floating round launcher in the lower corner. The open panel supports an ongoing conversation, preserves current session turns, and has an explicit close control.
- Browse shop-specific categories and products, with availability, variants, price and add-to-cart controls.
- Keep the customer’s navigation and cart access available without making secondary actions dominate the shop page.

### Cart, checkout and orders

- The cart badge reflects the item count. Cart contents should remain available when a customer moves between shops.
- Checkout reviews the order and relevant fulfilment/payment options, explains blockers, and displays transparent totals.
- Customers can use addresses, coupons, loyalty points and delivery/pickup preferences where eligible.
- Customers can track order progress, reorder, review a receipt, cancel when permitted, follow refunds and approve/decline substitutions.
- Orders remain attributable to their actual shop even when the cart contains multiple shops (see §10).

### Account and retention

- Account pages expose order history, saved shops, addresses, notifications, preferences, khata, lists, points/rewards, recent products and buy-again tools.
- Organize these options into a clear account/navigation hierarchy rather than displaying every action at once.
- Communication choices are explicit and consent-aware.

### Customer visual and interaction direction

The user’s repeated direction is to keep the existing CPSE identity and palette while making the interface cleaner, more polished and less confusing. On mobile, minimize visible navigation choices, use expandable menus or separate detail panels for secondary destinations, and make shop/product cards fit naturally. Avoid changing business rules just to improve appearance. Use restrained motion, reduced-motion support, and accessible keyboard/touch behavior.

## 7. Merchant experience concept

The merchant side should support the whole daily shop workflow, not only a dashboard:

1. Sign in, choose a shop and see its current state.
2. Set up the shop, hours, fulfilment and publication details; submit verification where required.
3. Create and organize categories and products, add variants/prices/photos/barcodes, and use starter templates.
4. Receive stock through suppliers/purchases; track batches and expiry; review current stock and alerts.
5. Accept, prepare, partially fulfil where applicable, complete, cancel or refund online orders.
6. Create counter sales for walk-in customers, with barcode/camera scanner support where available.
7. Review customers, messages, preferences, khata, loyalty, coupons, offers and announcements.
8. Share a shop link or QR code and view sales, products, demand and operational reports.

The mobile merchant home is intended to be concise: a small set of essential summary cards, order progress, and recent orders. Secondary tools live in a “More” area and open when selected. The merchant assistant is available from a round floating launcher and retains conversation context. Merchant WhatsApp work has also been explored: let shopkeepers handle selected shop operations and customer order communication through WhatsApp, with “item missing” and partial-packing flows. Live outbound channel delivery still depends on a configured provider.

## 8. Platform admin concept

The admin is a separate role and route, with its own sign-in and session boundaries. Since migration `0051`, each admin has a role (super admin, operations, finance, support) and every admin route checks one permission on the server; menus show only what the role may use. The desired design follows the merchant visual language while remaining focused on platform tasks.

Admin capabilities include:

- Overview of platform health and items needing attention.
- Shop verification review: inspect submitted details/documents, approve, reject or request corrections.
- Store and account administration.
- Escalated conversations/support.
- Admin navigation that remains usable on mobile, with secondary pages grouped in a “More” menu instead of a cramped horizontal strip.

V2 admin sign-in and route are intended to be `/v2/admin` and its nested pages. User feedback explicitly asked to avoid admin links accidentally landing on V1 `/admin` after navigating from the V2 customer or merchant login.

## 9a. Delivery network, rewards and admin roles (on `main`)

- **Delivery network:** a shop requests CPSE delivery on an accepted delivery order; an orchestrator quotes CPSE's own riders and partners and chooses by the admin's rule. Riders get timed offers with reassignment; pickup and drop OTPs; the delivery moves the order through `transitionOrder()`. Customers see tracking on the order page. Rapido and Uber Direct adapters run on mock partners until partner access. Migration `0054`, `backend/src/modules/delivery/`.
- **Riders:** sign-up, KYC documents in private storage, admin approval, online status, offers, deliveries, earnings and manually recorded payouts, in the `/rider` app.
- **CPSE coins:** one platform wallet per customer, separate from each shop's own loyalty points. Earned on completed orders, held in a return window, expired oldest-first, reversed on refunds, spent at single and multi-shop checkout with a recorded platform/merchant funding split. Shops can opt out. Migrations `0050`, `0052`.
- **Brand vouchers:** bought with coins, issued through a voucher provider (mock today, Hubble adapter waiting for partner access), with reconciliation of unknown outcomes. Migration `0053`.
- **Platform coupons and referrals:** CPSE-wide coupons on the existing coupon engine, stacking rules with coins, and referral codes that reward both customers once. Migration `0055`.
- **Admin roles and permissions:** migration `0051`, `src/lib/adminPermissions.js`.

## 9. Commerce and platform capabilities already represented in the project

The broad roadmap and code cover these areas. Detailed status and evidence live in the implementation matrix; “implemented” does not mean a live vendor is configured.

### Store and catalogue operations

- Public store pages and sharing links/QR codes.
- Store verification/KYC and publish gating.
- Store categories, templates, starter catalogues, product variants and units.
- Product search/lookup, duplicate and bulk operations, import/export and barcode support.
- Suppliers, purchase records, batch/expiry handling, FEFO stock handling, inventory movements and stock alerts.

### Orders and finance

- Store-scoped carts, validation, quote, order creation and idempotency protection.
- Delivery/pickup, addresses, cash and online-payment options.
- Order lifecycle, customer/merchant notifications, cancellations, refunds and substitutions.
- Digital khata with statements, linked corrections and reminders.
- Loyalty points, rewards, coupons and local offers.
- Sales, order, customer, inventory and khata analytics.

### Customer relationships and communication

- Customer profiles/segments and store-scoped relationship history.
- Customer lists/templates, favourites, recently viewed, buy-again and replenishment reminders.
- Ask-the-shop conversations, special requests, order messages and support escalation.
- Customer preferences and per-shop consent.
- In-app notifications and delivery attempt records.

### Assisted intelligence

- Deterministic customer and merchant assistants grounded in shop/catalogue data.
- Search that handles plain language such as size, budget, cheapest or offers.
- Shopping-list interpretation, basket proposals, shop/product recommendations, substitutions and replenishment suggestions.
- Voice input where the browser supports it.
- Photo recognition and invoice reading can use the configured Gemini vision provider; outputs are proposals to review, not automatic catalogue/stock writes.
- Assistant suggestions must still use the ordinary add-to-cart, checkout, inventory or merchant confirmation flows.

## 10. Multi-shop cart — latest feature direction and implementation

### Intended behavior

Customers should be able to add products from multiple shops into one cart, review grouped shop sections, and place one combined payment when the participating shops support online payment. CPSE then creates separate shop orders so each merchant receives only its own products and can fulfil/track its own order. Customers see the group payment/checkout and shop-specific order status.

### Current implementation

- Migration `0048_multi_store_checkout.sql` adds the group checkout/order structure and related data operations.
- Cart API supports reading a customer’s carts across shops.
- Group quote and grouped order creation are wired through backend checkout/order routes.
- V2 cart shows the multi-shop cart; V2 has a grouped checkout route at `/v2/checkout/group`.
- A group checkout creates shop-specific child orders under a combined checkout/order relationship and allocates the shared payment amount across the shops.
- Order detail pages expose related shop orders/tracking.
- Payment initiation now stores the provider reference once on the shared payment record. Child allocation rows keep their own amount/status and read the shared reference through their parent.
- The grouped checkout names shops that prevent online combined payment, so a disabled payment action has an explanation.
- Merged to `main` through PRs #43 and #44.

### Rules and limits to preserve

- A combined payment is one payment for the customer, with separately attributable allocations/orders for each merchant.
- A shop that does not accept online payment blocks this online combined-payment route; the interface should identify that shop.
- A mock provider is the only currently implemented payment provider. The flow exercises the integration boundary but does not move real money.
- Do not merge shop product lines into a merchant’s order for another shop. Each shop’s order, fulfilment and merchant visibility remain isolated.
- Coupon/discount and fee behavior must be explicit and server-quoted; do not make a client-side “cheapest total” guess authoritative.

## 11. Search and shopping-list comparison

The customer home search has been extended to match products as well as shops, so a product query can return shops carrying it. Search normalization should tolerate common spacing variants (for example, “toordal” and “toor dal”).

A separate list-comparison capability was added for a customer who provides a basket/list and wants to compare likely shop totals. The general assistant can remain the entry point, but the experience should make it clear when it has interpreted multiple products as a comparison request. It should show the compared shop, matched/missing items and estimated total, and keep the result an estimate until current availability and checkout pricing are confirmed by the server.

## 12. Design decisions captured through user feedback

These choices came from repeated reviews of the actual customer, merchant and admin pages:

- Preserve CPSE branding, theme and palette while improving hierarchy and spacing.
- Keep the main header’s brand, location, search, sign-in/account and cart logically aligned; constrain the location trigger to its actual control instead of making a large invisible click target.
- Keep the secondary navigation fixed where useful, while rendering search suggestions above it so results are not hidden.
- Keep the offers shortcut on the customer home, not on cart/account/orders pages.
- Make the home/shop category hierarchy navigable: top-level category first, then its subcategories; provide a clear back action when entering a category.
- Use horizontal shop-card rows with wrap into further rows when space runs out, rather than turning the chosen shop list into an oversized vertical list.
- Show a favourite heart in the top-right of the shop card; remove redundant “Your shops” sections when they duplicate the favourites destination.
- Group shop information/actions into compact controls; open their detail in a contained panel/window; remove confusing closed-shop warning blocks where they dominate the layout.
- Empty cart should have a purposeful empty state, not a phantom shop name.
- Keep shop and general assistants persistent across turns, with a clear X close state and useful loading skeletons.
- Keep loading states consistent with the actual visual theme and remove obsolete loading elements when layout components move.
- On mobile, avoid full-width shop cards when a two-column grid reads better; fix order-card density, category-scroller clipping, dashboard/store picker overflow, and secondary-navigation layout.
- In merchant mobile navigation, keep only key destinations in the bottom bar and put secondary screens under “More”. Keep admin mobile navigation similarly organized.
- Merchant login and admin login use CPSE branding and the appropriate V2 route. The request for a CPSE tab icon was specifically about the browser favicon, not only an in-page logo.
- Avoid intrusive continuous decorative animation; animation should aid state changes and respect reduced-motion preferences.

## 13. Completed work visible in Git history

This is a thematic summary, not a substitute for `git log` or the requirements matrix.

- Built and hardened the initial customer commerce journey: account, public shops, categories/products, search, cart, address, checkout, payment, orders and reorder.
- Added store favourites, notifications, khata, and customer retention and communication features.
- Added the broad merchant operations suite: shop verification, catalogue/inventory workflows, purchases/batches, CRM, loyalty, offers, analytics, messaging, refunds, automation and insights.
- Added admin portal support and later mounted an admin console in V2.
- Built V2 alongside V1 and routed V2 customer, merchant and admin under `/v2`.
- Iterated customer, merchant and admin desktop/mobile UI from screenshots and live local reviews.
- Added customer and merchant assistants, conversation retention, loading skeletons and theming fixes.
- Added customer-home product/shop matching and multi-item shopping-list comparison.
- Added merchant partial-packing and WhatsApp-related workflows in recent feature history.
- Added multi-shop cart, grouped checkout/order/payment allocation and fixed the provider-reference collision found during payment initiation.
- Added platform coins (wallet, checkout redemption, vouchers), admin roles, the delivery network with riders and partner adapters, platform coupons and referrals (PR #45).

Useful recent Git history:

| Commit | Summary |
|---|---|
| `deec7c9` | Fix grouped checkout payment initiation (includes a detailed commit body) |
| `c7bebcc` | Add multi-shop cart checkout |
| `6a5bd29` | Show matching shop products in home search |
| `c5fea1a` | Add customer shopping list comparison |
| `fac6428` | Add an Item missing button to orders on WhatsApp |
| `b36db66` | Let the shop go ahead with what it can pack |
| `414e153` | Let shop owners run their shop from WhatsApp |
| `b371b82` | Improve V2 admin mobile navigation |
| `4f1f102` | Refine merchant mobile dashboard and navigation |
| `48d16c3` | Polish V2 customer mobile layouts |
| `cbffb11` | Add merchant assistant and loading skeletons |
| `70aca8b` | Add the admin console to V2 at `/v2/admin` |
| `39b3ccb` | Add V2 frontend served under `/v2` |

## 14. Planned ideas versus executed work

### Implemented in source (check deployment before assuming users have it)

- V1 and V2 frontend routes on the same backend service.
- Customer, merchant and admin V2 route families.
- Local shop discovery, product-aware search, favourites, assistants and customer commerce flow.
- Merchant operations and platform admin areas described in the implementation matrix.
- Multi-shop cart and combined grouped checkout/payment allocation.
- Delivery network and rider app, CPSE coins and vouchers, platform coupons and referrals, admin roles (partners on mock providers).

### Still dependent on external setup or real-world validation

- **Real payment gateway:** configure and integrate a provider; current checkout uses `mock` only.
- **SMS/WhatsApp/email delivery:** configure a delivery provider/webhook and credentials. In-app notifications exist; external notifications must not be represented as sent until the provider confirms them.
- **Live database verification:** confirm the target Supabase project exists, apply migrations through `0055` in order (note the two `0048` files), and verify seeded users/stores and policies against it.
- **Real customer end-to-end testing:** exercise login, multi-shop cart, all payment outcomes and independent merchant fulfilment against the deployed database.
- **Real device checks:** confirm mobile layout, camera barcode scanning, location/browser behavior, keyboard and assistive technology on physical devices. Automated tests cannot prove all browser/device behaviors.
- **Vision accuracy:** test Gemini product/invoice reading with real shop photos and handwritten bills; current code validates proposed fields but real-world accuracy needs evaluation.
- **Seed data ownership/access:** verify each demo shop is attached to the intended merchant account and is visible in merchant shop switching after seeding the actual database.

### Product ideas that remain optional until explicitly prioritized

- Rotating search placeholder examples (“search for …”) while keeping the input stable and accessible.
- More advanced cross-shop price comparison policies, such as handling missing items, delivery/pickup costs, stock confidence and substitutions.
- Broader location coverage and distance-aware delivery availability.
- Formal deployment/merge process for graduating V2 from parallel preview to the primary customer/merchant/admin experience.

## 15. Important limitations and cautions

- Do not assume a Git push means the Render deployment is already updated. Render builds whichever branch/commit its service is configured to deploy.
- Do not assume live SQL has every migration simply because a migration file exists. Confirm the deployment database has migrations `0001` through `0055` in order before exercising the multi-shop, delivery or rewards flows.
- The payment-provider reference fix prevents the same provider reference from being written into multiple child payment rows where a unique constraint exists. Parent payment owns the shared reference; allocations retain child amounts/statuses.
- A mock payment success is not a real payment settlement and should not be used as evidence of production payment readiness.
- Some repository planning notes describe an earlier customer-only phase or an older V2 completion state. Treat them as historical unless their statements agree with current code and route setup.
- The detailed requirements matrix reports a historical 153/154 audit result; its count predates the current V2 and multi-shop work and does not certify this branch/deployment. Use its individual evidence rows as a guide, then rerun verification for the current branch.

## 16. Local development and release shape

The usual integrated development entry point is the backend, which serves the API and frontend apps:

```bash
cd backend
npm install
npm run dev
```

The exact database connection, seed commands, build commands and deployment values are documented in [README.md](README.md), [backend/README.md](backend/README.md), and [DEPLOYMENT.md](DEPLOYMENT.md). Never put Supabase service keys or payment secrets in frontend code or committed documents.

For the multi-shop feature, the release sequence should be: review the feature branch diff and migration; apply migration `0048` to the target database; verify shop payment capabilities and seed ownership; build/deploy the intended branch; then test a customer cart with products from at least two shops and check that both merchants receive only their own child order.

## 17. Source-of-truth map

| Question | Look here |
|---|---|
| What is built and how is it evidenced? | `docs/implementation/ROADMAP_REQUIREMENTS_MATRIX.md` plus current code |
| How do I install/run/deploy? | `README.md`, `DEPLOYMENT.md`, `docs/implementation/ENVIRONMENT_AND_SETUP.md` |
| Which API routes exist? | `backend/docs/API.md` |
| What does V2 route where? | `backend/src/lib/frontendHost.js`, `frontend-redesign-v2/src/router.tsx`, `frontend-redesign-v2/src/merchant/router.tsx` |
| Delivery network and rewards: what was built and how? | `docs/implementation/DELIVERY_AND_REWARDS_PLAN.md` §13 |
| What does the new-phase spec still need? | `docs/new-phase/GAP_ANALYSIS.md` |
| How does grouped checkout work? | `backend/migrations/0048_multi_store_checkout.sql`, backend cart/checkout/order/payment modules, V2 cart and `/checkout/group` route |
| What did recent changes do? | `git log --oneline --decorate` and commit bodies |

---

This overview is intentionally explicit about the difference between **product direction**, **code present in this branch**, **external setup still required**, and **work verified on a live deployment**. Those are separate states in CPSE and should remain separate in future planning.
