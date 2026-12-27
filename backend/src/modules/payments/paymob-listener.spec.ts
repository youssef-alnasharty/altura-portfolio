import { AddressInfo } from 'node:net';
import { paymobListener } from './paymob-listener';

const route = '/api/v1/payments/webhooks/paymob?hmac=' + 'a'.repeat(128);
const headers = { 'content-type': 'application/json' };
const body = '{ "amount": 9400,  "currency": "egp" }\n';

async function check(enabled: boolean, run: (base: string, received: string[]) => Promise<void>) {
  const received: string[] = [];
  const server = paymobListener(async (req, res) => {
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
      '/api/v1/admin/dashboard', '/api/v1/payments/webhooks/stripe', '/payment-return']) {
      expect((await fetch(base + other, { method, headers, body })).status).toBe(404);
    }
    expect((await fetch(base + route)).status).toBe(404);
    for (const bad of [route.split('?')[0], route + '&hmac=x', route + '?x', route.slice(0,-1)]) {
      expect((await fetch(base + bad, { method, headers, body })).status).toBe(401);
    }
    expect((await fetch(base + route, { method, body, headers: { ...headers, 'content-type': 'text/plain' } })).status).toBe(415);
    expect(received).toHaveLength(0);
    expect((await fetch(base + route, { method, headers, body })).status).toBe(201);
    expect(received).toEqual([body]);
  });
});

it('ignores the browser return parameters even when they claim success', async () => {
  await check(true, async (base, received) => {
    const result = await fetch(base + '/payment-return?success=true&order=private');
    expect(result.status).toBe(200);
    expect(result.headers.get('referrer-policy')).toBe('no-referrer');
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(await result.text()).toMatch(/^ALTURA sandbox\. This page does not confirm payment\. Check your order history\.$/);
    expect(received).toHaveLength(0);
  });
});
