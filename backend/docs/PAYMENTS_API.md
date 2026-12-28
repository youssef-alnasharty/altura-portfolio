# ALTURA Payments API — Phase 6

Phase 6 turns the Phase 5 pending-order reservation into a payment-aware order lifecycle.

## Design principles

- The order total stored by ALTURA is the amount source of truth.
- The browser never decides the charged amount.
- A payment attempt has its own idempotency key.
- Only one active payment attempt per order may exist at a time.
- Stripe retries use a stable provider key. An ambiguous Paymob creation blocks new sessions until inquiry.
- Provider callbacks are the source of truth for final payment state.
- Every provider callback is authenticated before it can mutate an order.
- Webhook events are stored with a provider/external-event unique key before processing.
- Inventory is committed only after a verified successful payment.
- Inventory commit and order confirmation happen in one serializable PostgreSQL transaction.
- Duplicate successful payments do not decrement inventory twice; the order is moved to `PAYMENT_REVIEW`.
- Amount/currency mismatches do not fulfill an order; the payment is recorded and the order is moved to `PAYMENT_REVIEW`.

## Configured provider

`PAYMENT_MODE` selects the local provider adapter:

- `mock`
- `stripe`
- `paymob`

The API intentionally does not let the browser choose an arbitrary provider that differs from server configuration.

## Initialize payment

`POST /api/v1/payments/initialize`

Header:

```text
Idempotency-Key: unique-payment-attempt-key
```

Authenticated order body:

```json
{
  "orderNumber": "ALT-260915-ABCDEF1234"
}
```

Guest order body:

```json
{
  "orderNumber": "ALT-260915-ABCDEF1234",
  "email": "customer@example.com"
}
```

The endpoint validates order ownership, order state, reservation expiry, amount and currency. A repeated idempotency key returns the same payment attempt instead of creating another provider payment. A unique active-attempt key plus a short provider-initialization lease also protects against concurrent requests using different idempotency keys.

If the order reservation has expired or already been released, even an old idempotency key cannot reopen checkout and expose a stale checkout secret.

Example shape:

```json
{
  "idempotentReplay": false,
  "payment": {
    "id": "...",
    "orderId": "...",
    "provider": "STRIPE",
    "status": "REQUIRES_ACTION",
    "amount": 144,
    "currency": "CAD"
  },
  "checkout": {
    "mode": "stripe_client_secret",
    "clientSecret": "...",
    "publicKey": "..."
  }
}
```

Provider-specific modes:

- Mock: `mock`
- Stripe: `stripe_client_secret`
- Paymob: `paymob_intention`

## Mock payment flow

Mock completion is available locally and in the isolated public portfolio profile.

Initialize the payment, then:

`POST /api/v1/payments/mock/:paymentId/complete`

```json
{ "outcome": "paid" }
```

Allowed values:

- `paid`
- `failed`
- `cancelled`

A mock `paid` event uses the exact same settlement code path as a verified real-provider webhook.

## Stripe

Required when `PAYMENT_MODE=stripe`:

```env
STRIPE_SECRET_KEY=
STRIPE_PUBLISHABLE_KEY=
STRIPE_WEBHOOK_SECRET=
```

Initialization creates a Stripe PaymentIntent on the server using the ALTURA grand total in the currency's smallest unit. The request includes a provider idempotency key derived from the ALTURA Payment row.

Webhook:

`POST /api/v1/payments/webhooks/stripe`

The endpoint requires the `Stripe-Signature` header and the exact raw request body. The signature uses the Stripe timestamped HMAC-SHA256 format and a 5-minute timestamp tolerance.

Handled lifecycle events include:

- `payment_intent.succeeded`
- `payment_intent.payment_failed`
- `payment_intent.canceled`
- `charge.refunded`

## Paymob

Phase 6 uses Paymob's current Intention API flow rather than the older auth-token/order/payment-key sequence.

Required when `PAYMENT_MODE=paymob`:

```env
PAYMOB_BASE_URL=https://accept.paymob.com
PAYMOB_SECRET_KEY=
PAYMOB_PUBLIC_KEY=
PAYMOB_HMAC_SECRET=
PAYMOB_PAYMENT_METHOD_IDS=123456
PAYMOB_NOTIFICATION_URL=https://your-public-host/api/v1/payments/webhooks/paymob
PAYMOB_REDIRECTION_URL=https://your-frontend/payment-return
```

Initialization calls:

`POST /v1/intention/`

ALTURA sends the server-calculated amount, currency, billing data, configured payment method IDs, a stable special reference, callback URL and redirect URL. Product-line details remain in ALTURA's signed order snapshot; the provider charge total always comes from `Order.grandTotal`.

Webhook:

`POST /api/v1/payments/webhooks/paymob?hmac=...`

The callback HMAC is recomputed with SHA-512 using the documented Paymob transaction callback field order. A callback with an invalid HMAC is rejected before database mutation.

Paymob's intention order ID is stored separately from its transaction ID so transaction callbacks can be correlated safely.

## Successful payment transaction

A verified success attempts the following in a serializable transaction:

1. Reload payment and order.
2. Validate provider currency and amount against the Payment row.
3. Detect a different already-paid attempt for the same order.
4. Atomically reduce physical `quantity` and `reservedQuantity` for every order SKU.
5. Add `PURCHASE` inventory movements.
6. Mark Payment `PAID`.
7. Mark Order `CONFIRMED`.
8. Set `inventoryCommittedAt`.
9. Clear `reservationExpiresAt`.
10. Mark the webhook event processed.

Any inventory commit failure rolls the transaction back. The payment is then recorded as paid but the order is placed in `PAYMENT_REVIEW`; this avoids pretending a paid-but-unfulfillable order is safely confirmed.

## Failed and cancelled payments

`FAILED` does not immediately destroy the order reservation. The customer may make another payment attempt while the Phase 5 reservation TTL remains active.

A definitive `CANCELLED` attempt releases inventory and cancels the order only when no other active payment attempt exists. Expired checkout reservations also mark local pending/action-required payment attempts cancelled and clear their active-attempt locks.

A stale cancellation event is not allowed to downgrade a payment that is already paid/refunded.

## Refund callbacks

Provider refund state updates Payment and Order state:

- `PARTIALLY_REFUNDED`
- `REFUNDED`

If a **full refund arrives before inventory commit**, ALTURA releases the checkout reservation and marks the order refunded. A partial pre-commit refund is routed to `PAYMENT_REVIEW`.

If inventory was already committed, a financial refund does **not** automatically restock physical merchandise. Physical returns/restocking belongs to the Returns workflow so refunded goods are not assumed to be sellable again.

`inventoryReleasedAt` makes the release operation idempotent across expiry, cancellation and refund paths.

## Webhook idempotency

`PaymentWebhookEvent` uses:

```text
(provider, externalEventId)
```

as a unique key. Re-delivery of the same provider event is safe and returns `already_processed` after the first successful processing.

## Payment review state

`OrderStatus.PAYMENT_REVIEW` is a safety state for cases that require administrator intervention, including:

- provider amount mismatch
- provider currency mismatch
- duplicate successful payments
- successful payment after an order has already been cancelled or moved out of pending state
- successful payment whose reserved inventory cannot be atomically committed

The system intentionally prefers a visible review state over silently losing money or overselling stock.

## Isolated sandbox profile

Keep the public portfolio on mock. Use a separate database, separate HTTPS host and synthetic customers. Build with `NEXT_PUBLIC_PAYMENT_SANDBOX=true` and `NEXT_PUBLIC_PORTFOLIO_DEMO=false`. Sign in as a customer. Select one payment mode on the API. The sandbox component loads Stripe Elements only after initialization or opens Egyptian Paymob Unified Checkout. Keep all credentials in private environment settings. Never log request bodies, redirect query strings, client secrets or callback signatures.

- Stripe requires test publishable and secret keys and the signing secret of the dedicated endpoint. Register only the four events above. Configure [PaymentIntent retrieval](https://docs.stripe.com/api/payment_intents/retrieve) access for missing callbacks. [Webhook delivery](https://docs.stripe.com/webhooks) uses the exact raw body.
- Paymob requires Egyptian test keys and test integration IDs. Supply a private `PAYMOB_API_KEY` for [order inquiry](https://developers.paymob.com/paymob-docs/developers/transaction-inquiry-apis/transaction-inquiry/by-order-id-or-reference). The server authenticates separately for inquiry. Verify the order identifier and integration against the account. The [transaction callback](https://developers.paymob.com/paymob-docs/developers/webhook-callbacks-and-hmac/transaction-callbacks) uses the signed transaction and order identifiers. A merchant reference alone never authenticates a callback.
- Set the redirect to `/payment-return`. The Next.js route discards query parameters and redirects to order history. The isolated Paymob listener serves a neutral page without accessing any order. Only server events can confirm an order. Redact queries at the hosting layer too. Avoid saving real customer data.

## Operator procedure

Use an administrator bearer token on an isolated provider API. The mock profile blocks these operations.

1. GET `/api/v1/payments/maintenance/attention` returns counts and up to 25 oldest rows per list. Inspect pending attempts, unprocessed events and orders in review. These lists can overlap. Review age uses the earliest recorded processing issue or the last order update when unavailable.
2. POST `/api/v1/payments/maintenance/{paymentId}/reconcile` for one identified payment. Stripe reads the stored intent. Paymob looks up the stored order or, after a lost response, the exact merchant reference. If no trustworthy result is available, leave the attempt pending and inspect the provider dashboard. Do not start a second payment blindly.
3. POST `/api/v1/payments/maintenance/events/{eventId}/replay` for an interrupted verified receipt. Legacy raw payloads cannot be replayed through this command. Use inquiry instead. Verify the counts again and compare the order, payment and inventory movement. A processed event with a review reason needs investigation, not automatic fulfillment.

The receipt stores a versioned normalized event without card data or checkout secrets. Event creation and business processing commit separately. A storage or processing failure returns a non-success response. The transaction locks the event, checks completion, then locks the order and payment before changing inventory. Expiry also claims the order first. A captured payment may coexist with an order in review. Fulfillment must check order state and inventory commitment. No automatic refund or background polling runs here.

Local payment and inventory timestamps record when ALTURA applied the change under lock. This also holds for inquiries and replay. Use the receipt's `createdAt` and `processedAt` to trace delivery and processing. A provider's `occurredAt` describes its own event. Paymob's signed `created_at` can lack a time zone, so the adapter verifies the original value and omits ambiguous timestamps from normalized metadata. A customer's return or a provider clock cannot extend a reservation.

Rollback by disabling the isolated sandbox profile and reverting the PR together. Preserve outstanding payment records, stop new attempts and reconcile in-flight sessions before retiring callbacks. This change needs no schema migration.

## Private API with a dedicated Stripe callback port

For an isolated deployment only, set STRIPE_CALLBACK_LISTENER=true with database altura_sandbox and the default API prefix. Keep the application port (4000) private, including its health check. Map the public HTTPS callback domain exclusively to port 4100. Never route that domain to the application port.

Only POST /api/v1/payments/webhooks/stripe is dispatched. While the payment mode is mock this path returns 503. Register the endpoint only when the provider can be configured. With Stripe enabled, unsigned requests return 401. The listener rejects compressed or non-JSON requests and forwards the original bytes to Nest for signature verification. The listener does not provide storefront access. Remove the domain before retiring the listener.

Run npm run qa:checkout with 4100, 4611 and 4612 free. Signed Stripe fixtures go through the secondary port. The tests use a disposable cluster even though the database name matches the sandbox.

## Optional Stripe Elements browser check

The isolated Railway sandbox can run deploy/Dockerfile.elements as a private one-shot service with no domain or automatic restarts. This is an external test that creates a synthetic customer, order and Stripe test payment. Run only with explicit approval for one purchase and the sandbox fixture (sandbox-tee-m at EGP 82 plus EGP 12 shipping). Do not attach API keys to the runner. Set ELEMENTS_TEST_RUN to a unique 16-character lowercase hex run identifier. Reusing the identifier stops at registration.

Next.js listens on loopback. Playwright registers and prepares the cart through the API, fills checkout at 390 × 844, verifies the quote and test key, and submits a Stripe test Visa inside the hosted field. Only stage and outcome are available on the private /result path for ten minutes. If a run stops after initialization, inspect the order and the Stripe intent before considering further action. Never retry a payment automatically. Confirm the webhook and inventory movement independently in the isolated database.


## Egyptian Paymob sandbox and 3-D Secure

Use a separate Paymob API with `PAYMOB_CALLBACK_LISTENER=true` and the same port isolation as Stripe. Never enable both listeners in the same process. On the public port, only the signed transaction POST is dispatched to Nest. The GET return page does not write to the database. Keep the full API, the browser runner and its status endpoint private.

The optional browser test uses the same private image as the Stripe check. Set `HOSTED_TEST_PROVIDER=paymob`, `PAYMOB_TEST_RUN` to a new 16-character lowercase hex identifier, and `QA_RETURN_ORIGIN` to the isolated HTTPS origin. A new identifier creates a customer and an order, so run only for an approved sandbox purchase. Do not configure automatic restarts. The runner opens the [Paymob test checkout](https://developers.paymob.com/paymob-docs/need-help/setup-guides/test-credentials) from ALTURA and submits the card once.

With explicit approval, `QA_EMULATOR=success` enables a single successful response in the Mastercard ACS emulator for the EGP 94 fixture. This option belongs only on the sandbox test runner. It never enters an OTP, changes the storefront or writes a payment result. A challenge may be presented inside a frame or a new window. The test checks the gateway origin and emulator controls before interacting. CI intercepts all browser requests in the emulator tests and uses in-memory pages.

### Investigating a pending payment

1. Match the provider order ID, amount and currency in both systems. An intention ID alone does not prove a submitted transaction.
2. Check the runner's gateway, emulator, submit and return flags separately. An issuer challenge can be pending even after the shopper clicks Pay. A return alone cannot authorize fulfillment.
3. Check HTTP status codes on the callback service without reading query strings. If no POST arrived, check the provider's transaction status and delivery history before changing the signature verifier. If a POST arrived, inspect the response code and the normalized event receipt.
4. Confirm the matching payment, order, inventory commitment and purchase movement together. Leave ambiguous attempts pending and use the operator inquiry procedure above when available. Never repeat a card submission to recover a missing callback.

### Confirming Egyptian Paymob refunds

An order lookup can return a refund child instead of the original sale. For paid orders, use the stored transaction ID and the [authenticated sale endpoint](https://developers.paymob.com/paymob-docs/developers/transaction-inquiry-apis/transaction-inquiry/by-transaction-id). Confirm the test flag, integration, order, transaction, EGP amount and cumulative refund. A signed parent notification triggers an inquiry because its refund total is outside the HMAC. A refund alone never returns a sold item to inventory.

The isolated operator check in `backend/scripts/reconcile-paymob-sandbox.cjs` takes the provider order and original sale identifiers as arguments. It only reconciles an existing EGP 94 sandbox fixture and checks repeat delivery. It cannot issue a refund. Keep identifiers and credentials out of the repository. The separate API key used for inquiry is shared with live mode. Remove temporary access after the check. Without that credential, a new refund must wait for authorized reconciliation.
