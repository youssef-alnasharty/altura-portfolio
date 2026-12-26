# Checkout and orders API

Base URL: `/api/v1`

Checkout endpoints use optional authentication. A valid JWT uses the customer's active cart; no JWT uses the persistent `altura_guest` session cookie.

## 1. Shipping methods

`POST /checkout/shipping-methods`

```json
{
  "countryCode": "EG"
}
```

The server reads the real cart subtotal and returns active shipping methods for the matching database shipping zone. Client-supplied prices are never accepted.

## 2. Checkout quote

`POST /checkout/quote`

```json
{
  "email": "customer@example.com",
  "shippingAddress": {
    "recipientName": "Customer Name",
    "line1": "1 Example Street",
    "city": "Cairo",
    "region": "Cairo",
    "postalCode": "11511",
    "countryCode": "EG"
  },
  "shippingMethodId": "<database shipping method id>",
  "discountCode": "OPTIONAL"
}
```

For authenticated customers `email` may be omitted; the account email is used. Guest checkout requires an email.

The backend re-reads product status, variant status, SKU price, currency and available inventory from PostgreSQL and calculates:

- subtotal
- discount
- shipping
- tax
- grand total

`DEFAULT_TAX_RATE` is currently a server-side environment setting. It defaults to `0` until a real market-specific tax engine/rule set is configured.

## 3. Place order

`POST /checkout/place-order`

Required header:

`Idempotency-Key: <8-128 safe characters>`

Use one new key for one checkout submission and reuse the same key for retries caused by network/time-out uncertainty.

For a new order, copy `quoteVersion` from the quote response into the request along with the quote inputs. Validity lasts 10 minutes. This is an optimistic concurrency check. The database remains authoritative for pricing. The version covers the cart, owner, SKU quantities and prices, shipping method, country, currency, discount allocation and totals. The API additionally accepts an optional note and `paymentMethod` (default `CARD` or `CASH_ON_DELIVERY`).

Example additional fields

```json
{
  "quoteVersion": "<exact quoteVersion from checkout/quote>",
  "paymentMethod": "CASH_ON_DELIVERY",
  "customerNote": "Leave at reception"
}
```

| Result | Client action |
| --- | --- |
| 201 with `idempotentReplay: true` | Continue with the returned order. The API checks ownership and request fingerprint before replaying an order, including a legacy request. |
| 409 with `QUOTE_CHANGED` | Obtain a fresh quote. Present the change and get approval before generating a new key. |
| 409 with `INSUFFICIENT_STOCK` | Review availability and quantity. |
| Other 409 | Check for a reused key with different inputs or another business conflict. |
| Network uncertainty or retryable contention (503) | Retry the same payload, quote version and idempotency key. |

Order placement executes in a PostgreSQL serializable transaction. After checking for a replay in the same snapshot, it

1. reloads the active cart
2. validates products and variants
3. recalculates prices and totals
4. validates shipping and discount rules
5. checks the quote version and atomically reserves each SKU in stable variant order
6. creates immutable order-item snapshots
7. snapshots shipping/billing addresses
8. creates the pending shipment record
9. records discount usage when applicable
10. marks the source cart `CONVERTED`

If any SKU cannot be reserved, the entire transaction rolls back.

A card order is `PENDING` until settlement or cancellation. A failed attempt can be retried while its reservation is active. COD immediately confirms the order and commits stock with payment pending. Reserved stock has an expiry timestamp controlled by `CHECKOUT_RESERVATION_TTL` (default `30m`).

## 4. Authenticated order history

Requires JWT.

`GET /orders?page=1&limit=20`

`GET /orders/:orderNumber`

A customer can only read orders linked to their own user id.

## 5. Public order lookup / tracking foundation

`POST /orders/guest/lookup`

```json
{
  "orderNumber": "ALT-260915-ABC1234567",
  "email": "customer@example.com"
}
```

Only guest orders are eligible. Both the order number and email must match. The route is rate limited and disabled in the public portfolio profile.

## 6. Release expired pending reservations

ADMIN only:

`GET /orders/maintenance/reservations` (admin only)

Returns `openReservations` (pending orders with outstanding holds, including overdue ones) and `oldestOverdueMs` (zero when no release is overdue). This read-only check does not trigger cleanup.

`POST /orders/maintenance/release-expired`

This safely cancels expired unpaid pending orders and returns their reserved SKU quantities to availability. The portfolio profile calls the same service from its maintenance task. An insufficient-stock response can trigger one bounded sweep of up to 20 expired orders for that variant. A successful payment processed after expiry goes to review without a sale.

## Development shipping seed

`npm run db:seed` ensures a local `ALTURA Default Market` for `DEFAULT_COUNTRY` with:

- Standard Shipping
- Express Shipping

Prices and free-shipping threshold come from `.env`.

## Security/integrity guarantees added in this phase

- client totals are rejected
- client inventory claims are rejected
- serializable order transaction
- conditional database-side SKU reservation
- idempotency-key protection against duplicate order creation
- request fingerprint prevents reusing the same idempotency key with different checkout data
- order item/address snapshots remain stable after later catalog/profile edits
- discount usage limits are checked on the server
- converted cart remains separate from future active carts
