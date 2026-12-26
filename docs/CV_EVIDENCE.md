# Checkout integrity evidence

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
| Unit and in-memory checks | `npm --prefix backend test -- --runInBand` | 319 passing Jest tests in 40 suites. Real database checks are counted separately. |

## Method and limits

Linux x64, Node 24.24.0, npm 11.21.3, Prisma 6.19.3, PostgreSQL 17.12 over loopback, Playwright 1.63 and Chromium 158 for local verification. CI installs its own browser. All customers, prices and inventory were fixtures. No traffic was generated against a deployed checkout.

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

The API checks generate local secrets and use a private empty cluster. The browser checks use a separate production-profile fixture with the mock provider. The phase does not certify all historical Playwright specs, payment providers, reconciliation or production capacity. No official Stripe or Paymob sandbox transaction has been verified.

## Decisions worth explaining

- PostgreSQL may abort a serializable transaction. Retry the entire transaction with bounded jitter on Prisma P2034 or a confirmed serialization failure or deadlock inside P2010. Surface exhausted retries as temporary failures. Keep payment provider calls outside the retry loop.
- The idempotency check inside the transaction sees the same snapshot as the cart. A converted cart cannot hide a committed result for the same key.
- Client totals are rejected. A quote version represents the agreed terms and expires after ten minutes. The server recalculates prices and checks inventory before any order write.
- A hold is not a sale. A capture processed after expiry goes to review, even if the maintenance task has not run. Cleanup is bounded and does not promise instant release at the exact deadline.
- The SQL constraint rejects negative reservations and holds above the physical quantity. Before applying the migration to any existing database, check for rows violating these conditions. Resolve discrepancies from order history rather than clamping balances.
