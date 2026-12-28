import { createServer, RequestListener } from 'node:http';

// Expose only this port. The return URL is untrusted and never dispatches to Nest.
export function paymobListener(dispatch: RequestListener, enabled: boolean) {
  return createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const [path, query] = (req.url ?? '').split(/\?(.*)/s);
    if (req.method === 'GET' && path === '/payment-return') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=UTF-8' });
      res.end('ALTURA sandbox. This page does not confirm payment. Check your order history.');
      return;
    }
    if (req.method !== 'POST' || path !== '/api/v1/payments/webhooks/paymob') {
      res.writeHead(404).end();
      return;
    }
    if (!enabled) {
      res.writeHead(503).end();
      return;
    }
    if (!query || !/^hmac=[a-fA-F0-9]{128}$/.test(query)) {
      res.writeHead(401).end();
      return;
    }
    if (req.headers['content-encoding'] ||
        req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      res.writeHead(415).end();
      return;
    }
    // Only check the envelope here. The provider verifies the signature and order binding.
    dispatch(req, res);
  });
}
