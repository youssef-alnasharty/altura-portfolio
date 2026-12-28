# Checkout and storefront evidence

[Stripe and Paymob sandbox results](#stripe-and-paymob-sandbox-results) · [PostgreSQL concurrency tests](#what-the-evidence-supports) · [Payment recovery tests](#payment-recovery-under-test)

**Initial checkout implementation** [c3139b3](https://github.com/youssef-alnasharty/altura-portfolio/commit/c3139b38914324fc6900421e7f1fa1a774887373) on 26 December 2026. [Pull request and checks](https://github.com/youssef-alnasharty/altura-portfolio/pull/2). The workflow was added in [6d4522a](https://github.com/youssef-alnasharty/altura-portfolio/commit/6d4522a68664a0f9997e0dd796377b5c231b60c8).

## What the evidence supports

| Claim | Reproduction | Observed result |
| --- | --- | --- |
| Stock held or sold only within inventory | `npm run qa:checkout`, six independent batches | For each 100 requests on 10 units, 10 orders and 90 HTTP 409 responses with code `INSUFFICIENT_STOCK`. No 5xx responses in the load rounds. |
| Retries return one result | Same command, 15 simultaneous calls with one key and unchanged body per method | One new order, 14 replay responses, one inventory effect per method. Changed payload and cross-session reuse rejected. |
| Multi-item inventory rolls back | Temporary database trigger in the same suite | The trigger saw two reserved SKUs before raising a deliberate error. HTTP 500, zero saved orders, original balances, three units still in the cart. |
| Cart additions are preserved | Same suite, one existing unit plus five concurrent additions | Six units. Two further requests competing for one remaining unit yielded one success and one conflict. |
| New totals require new consent | Same suite and `npm run qa:portfolio` | An EGP 5 increase between quote and placement returned 409 without a new order. The updated total required a separate submission. Playwright checked the changed total and a fresh key. |
| Expired stock is released once | `npm run qa:checkout` | Two concurrent maintenance calls released one hold in total. Late mock success before, after and racing release went to review with no stock movement. |
| Customer and admin access are separated | Both suites | Non-owners could not read account orders. Guest tracking rejected an account order. Portfolio admin writes were denied. |
| Browser checkout completes against PostgreSQL | `npm run qa:portfolio` | Customer sign-in, checkout, confirmation, history, admin browsing, restart and cleanup passed with simulated payment. |
| Unit and in-memory checks | `npm --prefix backend test -- --runInBand` | Initially 319 passing Jest tests in 40 suites. With the payment timestamp regression tests, 328 passed locally in 42 suites. The refund follow-up passed 337 in 42 suites in CI. Real database checks are counted separately. |

## Method and limits

Linux x64, Node 24.24.0, npm 11.21.3, Prisma 6.19.3, PostgreSQL 17.12 over loopback, Playwright 1.63 and Chromium 158 for local verification. CI installs its own browser. All customers, prices and inventory were fixtures. All contention, fault injection and performance tests used private local clusters. The separate public smoke checks below used ordinary demo sessions.

Each load batch uses a separate active SKU, 100 prefilled guest carts, unique cookies, 100 independent keys and one unit per request. Requests start together through HTTP, with a connection limit of 12 and no client retries. The test compares returned order numbers with stored orders, line quantities, balances and purchase movements. Three batches reserve card orders (10 on hand, 10 held). Three commit cash-on-delivery orders (0 on hand, 0 held, 10 purchase movements). No overselling was observed under that workload. It does not measure sustained throughput or production traffic.

At baseline [57eead2](https://github.com/youssef-alnasharty/altura-portfolio/commit/57eead2b836773b1dc5b7a187e2649d3f060c994), a separate local harness using the same workload recorded 9 orders, 91 server errors and one spare unit per card round. One of 15 concurrent submissions using one key succeeded. The old API did not require a quote version. These are historical baseline observations, not timings from the new CI job.

## Instrumented follow-up

The table records a local rerun with the test instrumentation introduced alongside this section. See the [PR commits](https://github.com/youssef-alnasharty/altura-portfolio/pull/2/commits) and the corresponding verify job for an independent run. Run `npm run qa:checkout` after rebuilding the API. All six batches again met the same 10 orders / 90 stock conflicts / 0 server errors criterion.

| Method | Batch | Units ordered | Units held after | Transaction retries | HTTP p50 (ms) | HTTP p95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Card | 1 | 10 | 10 | 109 | 745 | 776 |
| Card | 2 | 10 | 10 | 110 | 537 | 544 |
| Card | 3 | 10 | 10 | 105 | 558 | 562 |
| COD | 1 | 10 | 0 | 109 | 459 | 464 |
| COD | 2 | 10 | 0 | 110 | 1181 | 1189 |
| COD | 3 | 10 | 0 | 110 | 541 | 552 |

Nearest-rank latency covers all 100 HTTP requests in each burst, including stock conflicts, from submission through response parsing. The isolated server publishes a diagnostic event before each additional transaction attempt. A test-only subscriber counts events in a private file. A single request can cause several retries. The measurements include observer overhead and shared runner load. Contention remains expensive. No throughput or speedup claim follows from these samples.

The admin reservation check reported 34 open orders with holds, including one intentionally overdue by 60,005 ms. After two concurrent cleanups there were 33 open orders and zero overdue time. Anonymous and customer reads returned 401 and 403 respectively.

## Run on a clean checkout

Use Node 24, an unprivileged shell and PostgreSQL 17 binaries. On Linux x64, CI installs a pinned PostgreSQL build with `npm --prefix .github/qa ci` and points `ALTURA_QA_PG_BIN` at `$PWD/.github/qa/node_modules/@embedded-postgres/linux-x64/native/bin` instead of the system installation. The commands below use disposable clusters on ports 5458 and 5447. They start their own processes. Leave API ports 4598 and 4507 and storefront port 3307 free. Use an isolated checkout without private environment files.

```bash
npm ci
npm --prefix backend ci
npm --prefix backend run prisma:generate
npm --prefix backend run typecheck
npm --prefix backend test -- --runInBand
npm --prefix backend run build
npm run check:local
npm run lint
export ALTURA_QA_PG_BIN="$(pg_config --bindir)"
npm run qa:checkout
NEXT_PUBLIC_PORTFOLIO_DEMO=true NEXT_PUBLIC_API_URL=/api/v1 \
  NEXT_PUBLIC_SITE_URL=https://altura-portfolio.example npm run build
npx --no-install playwright install chromium
npm run qa:portfolio
```

The API checks generate local secrets and use a private empty cluster. The browser checks use a separate production-profile fixture with the mock provider. These local checks cover the listed scenarios only. External provider results are recorded separately below.

## Decisions worth explaining

- PostgreSQL may abort a serializable transaction. Retry the entire transaction with bounded jitter on Prisma P2034 or a confirmed serialization failure or deadlock inside P2010. Surface exhausted retries as temporary failures. Keep payment provider calls outside the retry loop.
- The idempotency check inside the transaction sees the same snapshot as the cart. A converted cart cannot hide a committed result for the same key.
- Client totals are rejected. A quote version represents the agreed terms and expires after ten minutes. The server recalculates prices and checks inventory before any order write.
- A hold is not a sale. A capture processed after expiry goes to review, even if the maintenance task has not run. Cleanup is bounded and does not promise instant release at the exact deadline.
- The SQL constraint rejects negative reservations and holds above the physical quantity. Before applying the migration to any existing database, check for rows violating these conditions. Resolve discrepancies from order history rather than clamping balances.

## Phase 1 deployment check

[Main commit 125ba6e](https://github.com/youssef-alnasharty/altura-portfolio/commit/125ba6e342d0e6ef3b12963dd3d5689fb0c45fdd) passed [GitHub Actions](https://github.com/youssef-alnasharty/altura-portfolio/actions/runs/52023072986) and both Vercel builds. On 27 December 2026, the inventory constraint from the committed [migration](../backend/prisma/migrations/20261226183000_inventory_bounds/migration.sql) was rehearsed on a temporary Neon branch and applied to the demo database through Neon. The migration record was inserted in the same transaction with the file checksum. Verification found one validated constraint, one matching migration record, nine completed migrations, no failed migrations and no invalid rows among 192 inventory records.

The [public demo](https://altura-portfolio-joujou.vercel.app/) smoke check after the migration used Meridian T-Shirt, Bone, M, one unit. Health returned 200. The versioned quote succeeded after an early 400 during sign-in. Order creation, mock initialization and mock completion returned 201. The confirmation number was visible in order history. The early request prompted the session and merge checks in the subsequent storefront change. No real payment was made.

## Size, stock and the purchase journey

Measured 27 December 2026. The [baseline](https://github.com/youssef-alnasharty/altura-portfolio/commit/125ba6e342d0e6ef3b12963dd3d5689fb0c45fdd) includes checkout integrity. The [catalog change](https://github.com/youssef-alnasharty/altura-portfolio/commit/149c50846bd4b23fd409f2a3e51264e65106d918) narrows stock queries to matching variants. The [storefront and test change](https://github.com/youssef-alnasharty/altura-portfolio/commit/d1f8b121c4afddbf04ebce51dddf089dac8cad6e) adds the customer flow and a repeatable benchmark.

### What failed

A shopper selecting Bone in M could see a result because another size or colour had stock. With implicit conversion, a nonempty query string such as `false` could become true. The previous list endpoint also read all matching products and their relations into Node before filtering stock and slicing the page.

The [catalog service](../backend/src/modules/catalog/catalog.service.ts) applies colour, size, active status and the comparison between physical and reserved stock to the **same variant**. For `inStock=false`, a matching variant must exist and none of the matches may be sellable. Missing inventory cannot be sold. The API rejects ambiguous boolean input. The page and count share a repeatable-read snapshot and the final sort key is a unique ID. Separate page requests can still see intervening commits.

On the collection page, the first size choice defaults to **In stock**. A shopper can switch to **All** or **Sold out**. The page requests availability for up to 50 unique product slugs per batch, only when filtering. It ignores superseded responses, carries the selected size and colour into the product URL and disables unavailable sizes on the detail page. The server rechecks stock during checkout. A filter result never reserves a unit.

### Verification

| Command | Checks and outcomes |
| --- | --- |
| `npm run qa:checkout` | [72 public and admin comparisons](../scripts/verify-catalog.cjs) against an independent fixture calculation. Three colour options × four size options × three stock modes × two endpoints. Includes fully reserved, zero, inactive and missing balances. Five sort modes with tied values, empty final pages, malformed filters, duplicate slugs and a batch over 50 also checked. |
| `npm run qa:storefront` | [Eight Playwright journeys](../scripts/verify-storefront.cjs) from the product selection through demo sign-in and order history. Each produced one order line for one unit, one paid mock payment and one matching minus-one movement in PostgreSQL. Every observed quote in these runs returned 201. |
| Same command | Product, collection, sign-in, cart and checkout at 320, 360, 390, 430, 768, 1024, 1280 and 1440 CSS pixels wide, all 844 high. Zero horizontal overflow in 40 layout checks and six additional collection resizes around 768 in both directions. Add and checkout controls were clicked without force. |
| Same command | Keyboard entry, Tab, Escape, focus return, stale availability responses and retries after unavailable product, filter, cart or merge requests. A fully reserved Bone/M stayed out of available results while another size remained available. No customer quote was requested during the simulated failed merge. |
| Same command | axe-core 4.14.1 reported zero violations in 10 scans across the five views at 390 and 1440, using the WCAG 2.0 and 2.1 A/AA tags. This sample excludes manual screen reader review, other engines, physical phones and other page states. |
| `npm run qa:portfolio` | Separate browser and API regression run with the default demo limits, including cart merge, updated totals, ownership, restart, restricted admin access and cleanup. |

Use the clean setup above. On Linux x64 run `npm --prefix .github/qa ci` to install the pinned QA dependencies, including axe-core. Run the browser commands **one at a time** on the production frontend build. Only the isolated eight-browser suite sets login and refresh limits to 8 and 48 for the shared local IP. Public limits are unchanged. Browser runs use synthetic data. There is no completion-time claim for first-time visitors.

The ten-scan result above was first obtained locally. The [first GitHub run](https://github.com/youssef-alnasharty/altura-portfolio/actions/runs/52025092163) completed all eight purchases but flagged the sign-in page’s Back to shop link at 390 pixels. The follow-up uses the primary text colour for that link and waits for the route entrance animation to finish before measuring. It retains the same pages, widths, axe rules and zero-violation assertion. See [the latest PR checks](https://github.com/youssef-alnasharty/altura-portfolio/pull/3/checks) for the independent result.

### Local catalog benchmark

Both versions served `GET /api/v1/catalog/products?limit=5&inStock=true` on loopback. Each used the same PostgreSQL 17.12 cluster and a 12-connection pool, Node 24.24.0, Prisma 6.19.3 and statement logging. We ran the original nine active products first. The larger fixture added 991 products with one available Bone/M variant each. Each response had to return HTTP 200, the expected total and the first five slugs in order. The separate matrix above exercises unavailable variants.

| Active products | Median p50 before → after (ms) | Median p95 before → after (ms) | Average SELECTs per request |
| ---: | ---: | ---: | ---: |
| 9 | 12.241 → 10.905 | 17.845 → 14.455 | 9 → 10 |
| 1,000 | 99.360 → 14.935 | 129.174 → 20.994 | 9 → 10 |

[Initial samples](benchmarks/catalog-initial.json) cover 1,200 measured requests with zero failed assertions. The versions alternated A/B, B/A, A/B. Each block used ten warmups and 100 timed sequential requests. Times include parsing JSON. Sort each block's `raw` array and take positions 50 and 95, counting from one. The table gives the median of the three round results for each version and size. These measurements describe a single reader and a warm local database.

In a separate `EXPLAIN (ANALYZE, BUFFERS)` pass over the captured Prisma SELECTs at 1,000 products, product rows returned fell from 1,000 to five. Variant and inventory rows each fell from 1,078 to 49. The explicit count added a SELECT and the sum of root-node shared block hits rose from 55 to 106. Less data passed to Prisma and Node. These figures do not establish lower database I/O, production latency, concurrent throughput or a need for Redis or a new index.

[Repeat samples](benchmarks/catalog-repeat.json) come from the checked-in runner using the test environment while browser QA also ran on the host. All 1,200 measured requests passed again. Median p95 changed from 31.062 to 20.321 ms at nine products and from 213.541 to 25.878 ms at 1,000. The first run used development mode and separate local instrumentation for the plans. Keep the runs separate because host load and instrumentation affect the absolute timings.

### Reproduce the comparison

Start with the clean setup above and a full Git checkout. Stop other local QA processes. Ports 5458, 4598 and 4599 must be free. The [runner](../scripts/benchmark-catalog.cjs) starts both API builds against a new disposable database, applies the migrations and seeds the fixture through its parent harness. The baseline path must refer to a trusted build. No external database or API target is accepted.

```bash
git worktree add --detach ../altura-baseline 125ba6e342d0e6ef3b12963dd3d5689fb0c45fdd
npm --prefix ../altura-baseline/backend ci
npm --prefix ../altura-baseline/backend run prisma:generate
npm --prefix ../altura-baseline/backend run build
npm --prefix backend run build
ALTURA_QA_BASELINE_DIST="$PWD/../altura-baseline/backend/dist" \
  npm run --silent qa:catalog:bench > ../catalog-results.json
```

Read the block summaries on stderr and the JSON sample arrays from stdout. Compare the direction and correctness of results. Timings vary between machines. The regular CI jobs enforce correctness and leave wall-clock benchmarking opt-in.

### Suggested résumé lines

**Full stack**

- Built a Next.js and NestJS checkout with server-priced orders and transactional PostgreSQL stock reservations.
- Verified checkout across eight viewport widths, matching each order to its history entry and a single inventory deduction.

**Frontend**

- Built size and colour filters that discard stale stock responses and keep sold-out variants out of the cart.
- Tested five shopping views at eight widths with Playwright and found no violations in ten targeted axe scans.

**Backend**

- Verified 10 orders and zero oversold units per 100 concurrent requests for 10 units across six PostgreSQL test runs.
- Reduced local catalog API p95 from 129 ms to 21 ms on 1,000 synthetic products by filtering stock before loading page details.

## Payment recovery under test

[Implementation and fixture tests](https://github.com/youssef-alnasharty/altura-portfolio/commit/a9a8466499f7e253fef42421ccb59468be46cd4c) · [Operator guide](../backend/docs/PAYMENTS_API.md#operator-procedure)

Run the clean backend setup above, build the API and run `npm run qa:checkout` with ports 4611 and 4612 free. The [provider suite](../scripts/verify-provider-events.cjs) starts two extra loopback NestJS processes against disposable PostgreSQL 17.12. A test-only preload replaces outbound fetch with generated responses. No sandbox API keys are needed. These tests exercise the application, including signature handling and database transactions. They cannot prove that either external provider accepts the integration.

Two consecutive local runs on Node 24.24.0 after aligning the expiry and event lock order passed the following checks for each adapter.

- Twelve concurrent signed deliveries of the same successful callback produced one stored event and one stock deduction. Reconciliation and a subsequent failure did not repeat or reverse the sale.
- Six orders entered review with released reservations and zero purchase movements. Cases covered missing amount, missing currency, wrong amount, wrong currency, expiry before cleanup and expiry after cleanup.
- Invalid signatures returned 401 without storing a receipt. A failed insert returned 500. A separate failure during processing left one unprocessed receipt and the stock reserved. Admin replay restored the sale once and reduced the unprocessed count from one to zero. Repeating replay had no further effect.
- A lost creation response recovered through the same Stripe idempotency key or a Paymob reference inquiry. A second inquiry was idempotent. Anonymous and customer access to reconciliation returned 401 and 403.
- Separate frontend check with the sandbox flag enabled returned HTTP 303 to order history for a fabricated successful return. It did not treat the return as proof of payment.

Suggested wording for local evidence only

> Tested Stripe and Paymob webhook handling against PostgreSQL with signed fixtures, verifying one inventory deduction per 12 concurrent duplicate deliveries.

Keep any standalone provider account test separate from ALTURA checkout. A complete external claim needs an order, provider transaction, verified callback or inquiry, matching amount and currency, and a checked inventory movement in the isolated deployment.

### Signed-in checkout and simultaneous recovery

The provider suite also creates a customer order for EGP 94 (82 plus 12 shipping) per adapter. Anonymous access and an unrelated administrator identity both receive 404 at payment initialization. The customer can retry with the same key. A callback and an admin inquiry run concurrently. Both must return 201, and the database must show a confirmed order, one purchase movement and no remaining reservation. A paid retry must omit the checkout secret.

The Stripe success fixture uses the amount, currency and status observed in an independent sandbox test. Identifiers and signing material are local. Six negative checks cover a live flag, absent flag, null flag, string flag and timestamps ten minutes behind or ahead. All must return 401 without recording a receipt or consuming the reservation. This is a local contract test. No Stripe endpoint delivers events to this suite.

## Stripe and Paymob sandbox results

On 27 December 2026, three ALTURA orders completed through official test environments. Each order contained one EGP 82 item and EGP 12 shipping. The public demo kept its mock payment flow. All customers and inventory in these checks were synthetic.

| Test | External evidence | PostgreSQL after processing |
| --- | --- | --- |
| Stripe guest checkout via NestJS | The test PaymentIntent succeeded for EGP 94. Its metadata matched the order and payment. | One processed `payment_intent.succeeded` receipt. Stock went from 3 to 2. |
| [Stripe Elements in Chromium](https://github.com/youssef-alnasharty/altura-portfolio/blob/900771dafb4daf789684fd4dba6484d11a56a531/scripts/verify-stripe-elements.cjs) at 390 × 844 | The hosted card field accepted the test payment. The browser found the order in account history. | One processed `payment_intent.succeeded` receipt. Stock went from 2 to 1. |
| [Egyptian Paymob checkout](https://github.com/youssef-alnasharty/altura-portfolio/blob/308a13a19dc2139297ec9a39c66ad5d94e8fa6bf/scripts/verify-stripe-elements.cjs) at 390 × 844 | The browser completed the Mastercard 3-D Secure emulator once. Paymob showed Success. The provider order and transaction IDs matched the stored payment. | One processed `TRANSACTION` receipt for 9,400 minor units in EGP. Stock went from 1 to 0. |

Each successful payment was `PAID` with a `CONFIRMED` order, one verified receipt without a processing error and one purchase movement of −1. The final reserved quantity was zero. Two earlier Paymob attempts expired locally and had no sales. The first stopped before submission. The second still showed Pending in Paymob at review time. Expiring a local reservation does not cancel a provider transaction.

### What the Paymob test caught

The original test clicked Pay and waited for a redirect. It could miss the issuer's challenge in a frame or a separate window. The [test observer](../scripts/paymob-challenge.cjs) handles the recognized sandbox emulator once and checks the browser return separately from the server result. The payment callback returned HTTP 201 at 20:54:17 UTC. The browser returned at 20:54:24 UTC. The application had already processed the verified callback before that redirect.

For a negative control, a local browser test combined a success-looking redirect with an invalid signature. The API returned 401, stored no receipt and left the order pending. The [automated checks](https://github.com/youssef-alnasharty/altura-portfolio/actions/runs/52168978493) also cover repeated and out-of-order signed Paymob events. CI uses fixtures. External tests require an [isolated sandbox](../backend/docs/PAYMENTS_API.md#egyptian-paymob-sandbox-and-3-d-secure), available test inventory and a separately approved purchase.

The external run also exposed a clock error. The stored Paymob payment and inventory timestamps were 7,179 seconds ahead of receipt processing. A local test reproduced the error by sending a signed timestamp without a time zone to a UTC server. The fix uses server time for local changes and preserves only unambiguous provider instants as event metadata. PostgreSQL checks passed for pending, success and replay of an older receipt with a future timestamp. The original sandbox records were left intact. The clock fix was tested with local fixtures, without another external purchase.

These observations cover test payments only. See the subsequent Paymob refund check below for the final state of the third order. Three completed orders do not establish a success rate.

Suggested CV wording

> Integrated Stripe and Paymob sandbox checkouts and verified signed webhooks and a single inventory deduction for each of three paid orders.

### Paymob refund reconciliation

On 28 December 2026 the merchant dashboard issued one full test refund against the previous EGP 94 Paymob sale. No new order or charge was created. The authenticated lookup before the refund returned HTTP 200 with a successful test sale and zero refunded.

| Observation | Evidence |
| --- | --- |
| Initial notification | HTTP 503. The order lookup returned the latest transaction, a refund child with a different ID. ALTURA left the sale paid pending independent confirmation. |
| Original sale lookup | HTTP 200. Test mode, same transaction, order and integration. The sale reported a cumulative refund of 9,400 minor units in EGP. |
| Recovery | The [private sandbox check](../backend/scripts/reconcile-paymob-sandbox.cjs) ran the application reconciliation twice. PostgreSQL recorded one processed `paymob.inquiry` refund receipt. The second inquiry was a duplicate. |
| Final state | Both payment and order were `REFUNDED`. Refunded amount EGP 94. The purchase movement count stayed at one, with zero on hand and zero reserved. No physical return was recorded. |

The external test exercised recovery after an unsuccessful callback. The [automated suite](https://github.com/youssef-alnasharty/altura-portfolio/actions/runs/52196580501) used fixtures to test partial then full refunds, repeated callbacks and rejection of a mismatched transaction. The temporary API key was removed from the active sandbox service. Future inquiries need authorized credentials. Production settlement and live refunds were outside the test.

> Reconciled a Paymob sandbox refund against the original sale after an order lookup returned a refund transaction, verifying idempotent recovery without restocking sold inventory.
