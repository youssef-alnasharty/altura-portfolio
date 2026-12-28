# ALTURA · Full-stack e-commerce

[**Open the storefront**](https://altura-portfolio-joujou.vercel.app/) · [Try customer or admin mode](https://altura-portfolio-joujou.vercel.app/account/login) · [Test evidence](docs/CV_EVIDENCE.md) · [GitHub Actions](https://github.com/youssef-alnasharty/altura-portfolio/actions/workflows/checkout.yml)

A running apparel store built with **Next.js, TypeScript, NestJS, Prisma and PostgreSQL**. The public demo uses synthetic data and simulated checkout. No password, personal details or real payment required.

## What happens when checkout goes wrong?

| Scenario | Verified outcome |
| --- | --- |
| [100 concurrent requests for 10 units](docs/CV_EVIDENCE.md#what-the-evidence-supports) | Each of six isolated PostgreSQL runs produced 10 orders and 90 stock conflicts. Zero oversold units. |
| [A payment notification arrives 12 times](docs/CV_EVIDENCE.md#payment-recovery-under-test) | Concurrent signed fixtures produced one receipt and one stock deduction per provider. |
| [A refund lookup returns the wrong transaction](docs/CV_EVIDENCE.md#paymob-refund-reconciliation) | Reconciled a full EGP 94 Paymob test refund against the original sale. A repeat inquiry left inventory unchanged. |

[Stripe Elements and Paymob 3-D Secure sandbox runs](docs/CV_EVIDENCE.md#stripe-and-paymob-sandbox-results) were separate from the public demo and CI. The payment tests used no real funds.

## Try the shopping flow

1. Choose **Customer demo** on the [sign-in page](https://altura-portfolio-joujou.vercel.app/account/login). The temporary session uses sample details.
2. Open the [Meridian T-shirt](https://altura-portfolio-joujou.vercel.app/products/meridian-tee?color=Bone), pick an available size and add it to the cart. Change the quantity and refresh to check persistence.
3. Switch between standard and express shipping. Check the total, select **Simulate payment** and find the confirmation number in [Orders](https://altura-portfolio-joujou.vercel.app/account/orders).
4. In a separate private window, select **Admin demo** to explore the read-only operations dashboard.

[![Meridian T-shirt gallery with color options, sizes and cart controls](altura-product-preview.jpg)](https://altura-portfolio-joujou.vercel.app/products/meridian-tee?color=Bone)

[Cart state](components/CartProvider.tsx) · [Checkout transaction](backend/src/modules/checkout/checkout.service.ts) · [Payment reconciliation](backend/src/modules/payments/payments.service.ts) · [PostgreSQL tests](scripts/verify-checkout-integrity.cjs)

## How does ALTURA know a size is available?

Stock must belong to the selected colour and size. A fully reserved Bone/M stays unavailable even when Bone/S is on the shelf. The catalog query now filters stock before loading product details. On a local fixture of 1,000 active products, median p95 for the first five in-stock products fell from 129 ms to 21 ms. The benchmark used sequential requests and synthetic data.

[Raw samples and reproduction](docs/CV_EVIDENCE.md#local-catalog-benchmark) · [Stock comparisons](scripts/verify-catalog.cjs) · [Eight-width checkout test](scripts/verify-storefront.cjs)

## How it works

React components in [components](components/) handle product options, gallery controls and the cart. The [NestJS service](backend/) uses Prisma and PostgreSQL for commerce data. The project uses Balmoral Running as a design reference.

## Development

Use Node.js 24 and npm. Run `npm ci` followed by `npm run lint` to check TypeScript. For the local commerce stack, review [the Compose configuration](compose.yaml) and [environment example](.env.example). Configure only synthetic accounts and private development credentials.

The Windows launchers are grouped by function here for convenience. Run setup with `SETUP_ALTURA.ps1`, start with `START_ALTURA.ps1` and stop with `STOP_ALTURA.ps1`.

<details>
<summary>Local testing, storefront features and deployment notes</summary>

## Checkout regression checks

The [verification guide](docs/CV_EVIDENCE.md) covers disposable databases, builds and the production-profile browser test. The [API guide](backend/docs/CHECKOUT_ORDERS_API.md) describes quote versions and retries. For Compose, Node 24 runs both builds. Keep PostgreSQL 16 for existing default volumes. CI selects PostgreSQL 17 with `ALTURA_POSTGRES_MAJOR=17` in a fresh Compose project. Never switch database majors on an existing data directory.

## Additional local QA

These historical UI suites require the local commerce profile, synthetic accounts and, for visual diffs, private image references. They are separate from the checkout CI checks. Some selectors and fixtures need updating.

```bash
npm run check:local
npm run portfolio:build
npm run qa:functional
npx --no-install playwright test tests/phase2b-market.spec.ts
npx --no-install playwright test tests/phase2e.spec.ts
npx --no-install playwright test tests/phase2f-cart-currency.spec.ts
npx --no-install playwright test tests/phase2g.spec.ts
npm run qa:visual
```

The Playwright commands use Chromium and the local production frontend build on port 3100. Set `ALTURA_BASE_URL=http://127.0.0.1:3100` to reuse the running stack. Database checks and private synthetic credentials are required for the integration suites. Tests consume local fixture stock; missing prerequisites are BLOCKED. The QA workflow never deploys or pushes anything. Visual diffs are informational, with no ratio acceptance threshold; unexpected browser errors and overflow fail the harness.

## Storefront

- Home, Shop All, category, PDP, info, checkout, API health/products, and custom 404 routes.
- Canonical `/collections/t-shirts`, retained `/collections/t-shirts-longsleeves` alias, and `/collections/fall-26`.
- Nine active products expanded into 21 visible colorway cards.
- 196 verified local product JPGs across 20 product definitions; 11 draft products remain excluded from the storefront.
- Full-screen menu and search, 482px desktop cart drawer, collection filters/sorting, image-swap cards, sticky PDP purchase panel, lightbox, recently viewed, recommendations, and mobile sticky add-to-cart. A measurement-based size guide is future scope.
- Backend-backed guest/customer cart with quantity controls, removal, inventory validation, HttpOnly guest-session persistence, and account-cart merge after sign-in.
- Commerce API checkout with server-calculated shipping methods, quote, discounts, idempotent order placement, and local Mock payment completion.

## Design and responsive behavior

Customer order details (`/account/orders/[orderNumber]`) and order confirmations (`/order-confirmation/[orderNumber]`) share the account Profile typography, cards, and navigation. Open a saved order from Account → Orders, then choose **View order confirmation**; checkout also opens confirmation automatically. Guest confirmations require the checkout email and expose only the public guest order summary. Account orders require their owner. **Track this order** carries the order number and supplied email into the lookup form. Shipments with a valid carrier URL open that URL; local shipments without one expand their recorded status and shipment dates.

The unified token layer in `app/globals.css` defines the ALTURA palette, EB Garamond editorial type, Inter functional type, disciplined layout rhythm, responsive header heights, quiet hairline borders, square controls, and restrained UI motion. Home and collection headers overlay hero media before resolving to a solid off-white state on scroll. Layouts are explicitly tested at 390, 768, 1024, and 1440px.

Exact measured targets and intentional deviations are documented in:

- `REFERENCE_AUDIT.md`
- `DESIGN_AUDIT.md`
- `tests/`
- `ART_DIRECTION_REPORT.md`

## Visual artifacts

- `qa/reference/`: raw current Balmoral screenshots, ignored and local-only.
- `qa/current/`: raw ALTURA screenshots.
- `qa/diff/`: masked/image-neutral layout diffs, ignored and local-only.
- `reference/balmoral/`: a small private analysis archive of publicly delivered reference files, ignored and never imported into production.

The visual comparison evaluates geometry, gutters, spacing, card scale, type hierarchy, borders, drawer dimensions, and responsive rhythm. Different photography and branding do not cause failure.

## Local commerce backend and Studio

The `backend/` directory contains the Phase 1–7 NestJS commerce API: auth, database-backed catalog/inventory, cart/wishlist, checkout/orders, payment-provider architecture, and the protected admin operations API. The new `/admin` routes consume those local APIs while preserving the approved storefront chrome for customer routes. See `backend/README.md` and `backend/docs/PHASE7_REPORT.md`.

The storefront reads the backend catalog and uses database-backed carts, wishlists and checkout. Static presentation assets and explicit fallback previews remain. `/api/health` checks commerce readiness; `?probe=liveness` checks the frontend process alone.

## Boundaries

Egypt/EGP is the current local market. Historical CAD records are preserved and excluded from the EGP dashboard revenue. Local fulfillment records tracking and delivered status without contacting a carrier. Customer returns use the existing development-only mock refund workflow. Checkout supports local mock payments; Shop Pay, PayPal and gift cards are not implemented. Marketing preferences are explicitly unavailable. No real provider transactions or emails are sent. This is a local portfolio demo, not production certification; deployment, production queues, backups, least-privilege credentials and real provider integration remain separate work.

### Stable local preview and development

After `npm run build`, use `npm run local:preview` for the detached production preview at **http://127.0.0.1:3100**. This avoids on-demand development compilation while browsing. It refuses an unrelated occupied port and reuses a healthy running ALTURA server; it never silently stops another process. Logs and PID are stored under `.hero-build/production.*`.

Use `npm run local:start` for detached development with automatic updates, or `npm run dev:local` for foreground development. A healthy server already on 3100 is reused, so stop that known process before deliberately changing modes. Development uses `.next-dev`; production uses `.next`. Stop a running production preview before rebuilding its files, then relaunch it. A development server may stay up during a production build.

See [the test suite](tests/) for end-to-end scenarios and verification steps.

### One-click demo accounts

Outside the public portfolio profile, the login page offers **Customer demo** and **Admin demo** when the local API enables `DEMO_LOGIN_ENABLED=true`. These use the existing shared demo accounts through ordinary authentication and HttpOnly refresh cookies; passwords remain server-side. Customer entry opens the account area; Admin entry opens Studio or a requested admin route. Changes are shared with other demo visitors.

Local mode restricts this feature to the explicit `altura_friend` database on port 5434 and non-production backend mode. Hosted mode (`DEMO_LOGIN_MODE=hosted`) supports production builds on a dedicated database named `altura_demo`. Both modes require explicit activation, mock payment configuration and the two configured demo identities. It is disabled by default. See `backend/docs/HOSTED_DEMO.md` for deployment settings. Availability exposes roles only. Existing normal sign-in and registration remain available.

### Automatic cloud demo package

For Google Cloud, use the automated [Compute Engine deployment](deploy/google-cloud/README.md) from Cloud Shell. It provisions the VM, transfers only build inputs, adds HTTPS and verifies the storefront/demo readiness.

Use the root `compose.yaml` on a Docker Compose capable host with HTTPS and persistent volumes. The deployment automatically initializes the isolated database/catalog and both demo accounts, persists private credentials, and proxies API requests through the site's own URL. No post-start account creation or demo activation is required. See `deploy/README.md` for the deployment command, requirements and tested limits. Static hosting cannot run this full stack. Docker container execution has not been verified on this machine because Docker is unavailable.

</details>
