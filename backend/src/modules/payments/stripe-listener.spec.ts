import { AddressInfo } from 'node:net';
import { stripeListener } from './stripe-listener';

const route = '/api/v1/payments/webhooks/stripe';
const headers = { 'stripe-signature': 'fixture', 'content-type': 'application/json' };
const body = '{ "amount": 9400,  "currency": "egp" }\n';

async function check(enabled: boolean, run: (base: string, received: string[]) => Promise<void>) {
  const received: string[] = [];
  const server = stripeListener(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    received.push(text);
    res.writeHead(201).end();
  }, enabled);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await run('http://127.0.0.1:' + (server.address() as AddressInfo).port, received);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

it('does not acknowledge deliveries while the sandbox uses mock payments', async () => {
  await check(false, async (base, received) => {
    expect((await fetch(base + route, { method: 'POST', headers, body })).status).toBe(503);
    expect(received).toHaveLength(0);
  });
});

it('dispatches only the exact callback and preserves its bytes for Nest signature verification', async () => {
  await check(true, async (base, received) => {
    const method = 'POST';
    for (const other of ['/api/v1/health', '/api/v1/payments/initialize', '/api/v1/auth/login',
      '/api/v1/admin/dashboard', route + '/', route + '?x=1', route + '%2f']) {
      expect((await fetch(base + other, { method, headers, body })).status).toBe(404);
    }
    expect((await fetch(base + route)).status).toBe(404);
    expect((await fetch(base + route, { method, body })).status).toBe(401);
    expect((await fetch(base + route, { method, body, headers: { ...headers, 'content-type': 'text/plain' } })).status).toBe(415);
    expect(received).toHaveLength(0);
    expect((await fetch(base + route, { method, headers, body })).status).toBe(201);
    expect(received).toEqual([body]);
  });
});
