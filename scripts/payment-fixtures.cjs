// Loaded only in isolated child processes. No provider request can leave this process.
const { randomUUID } = require('node:crypto');
const store = new Map();
let next = 401;
let loseFirst = true;
global.fetch = async (url, options) => {
  const stripe = process.env.PAYMENT_MODE === 'stripe';
  const endpoint = new URL(url);
  if (endpoint.origin !== (stripe ? 'https://api.stripe.com' : 'https://accept.paymob.com'))
    throw Error('Unexpected provider');
  const path = endpoint.pathname;
  if (path === '/api/auth/tokens') return Response.json({ token: randomUUID() });
  const sale = path.match(/^\/api\/acceptance\/transactions\/(\d+)$/);
  if (sale || path === '/api/ecommerce/orders/transaction_inquiry') {
    if (sale && (options.method !== 'GET' || !options.headers.Authorization.startsWith('Bearer '))) {
      throw Error('Expected authenticated sale lookup');
    }
    const query = sale ? { order_id: String(Number(sale[1]) - 500) } : JSON.parse(options.body);
    const item = store.get(query.order_id ?? query.merchant_order_id);
    if (!item) return new Response(null, { status: 404 });
    const fs = require('node:fs');
    const fixture = 'refund-' + item.order;
    const refunded = fs.existsSync(fixture) ? Number(fs.readFileSync(fixture, 'utf8')) : 0;
    return Response.json({
      is_refund: !sale && refunded > 0,
      id: Number(item.order) + (!sale && refunded > 0 ? 600 : 500),
      order: { id: Number(item.order), merchant_order_id: item.ref },
      success: true,
      error_occured: false,
      pending: false,
      is_live: false,
      is_voided: false,
      is_refunded: refunded > 0,
      refunded_amount_cents: refunded,
      is_standalone_payment: true,
      is_auth: false,
      integration_id: 17,
      amount_cents: item.amount,
      currency: 'EGP',
    });
  }
  if (path.startsWith('/v1/payment_intents/')) {
    const id = path.split('/').pop();
    return Response.json({
      id,
      status: 'succeeded',
      livemode: false,
      amount_received: store.get(id).amount,
      currency: 'egp',
      latest_charge: 'ch_' + id,
    });
  }
  if (path !== (stripe ? '/v1/payment_intents' : '/v1/intention/')) throw Error('Unknown endpoint');
  const input = stripe ? Object.fromEntries(options.body) : JSON.parse(options.body);
  const ref = stripe ? options.headers['Idempotency-Key'] : input.special_reference;
  const item = store.get(ref) ?? {
    ref,
    amount: Number(input.amount),
    order: String(++next),
    id: (stripe ? 'pi_' : 'int_') + next,
  };
  if (!stripe && store.has(ref)) return new Response(null, { status: 409 });
  for (const key of [item.order, item.id, ref]) store.set(key, item);
  if (loseFirst) {
    loseFirst = false;
    throw Error('Simulated lost creation response');
  }
  return Response.json({
    id: item.id,
    intention_order_id: item.order,
    client_secret: randomUUID(),
    confirmed: true,
    status: 'requires_payment_method',
  });
};
