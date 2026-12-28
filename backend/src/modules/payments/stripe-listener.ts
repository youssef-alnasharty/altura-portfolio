import { createServer, RequestListener } from 'node:http';

// Only the sandbox's secondary port may be mapped to a public domain.
// Pass the original request through so Nest verifies exactly the bytes Stripe signed.
export function stripeListener(dispatch: RequestListener, enabled: boolean) {
  return createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST' || req.url !== '/api/v1/payments/webhooks/stripe') {
      res.writeHead(404).end();
      return;
    }
    if (!enabled) {
      res.writeHead(503).end();
      return;
    }
    if (!req.headers['stripe-signature']) {
      res.writeHead(401).end();
      return;
    }
    if (req.headers['content-encoding'] ||
        req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      res.writeHead(415).end();
      return;
    }
    dispatch(req, res);
  });
}
