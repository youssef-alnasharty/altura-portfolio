// Private, single-use QA worker for an already initialized sandbox intention.
// No order creation, database connection, merchant secret, traces or URL logs.
const { createServer } = require('node:http');
const { chromium } = require('@playwright/test');
const { setTimeout: wait } = require('node:timers/promises');
const { submitCard, isCheckout } = require('./paymob-checkout.cjs');

const state = { stage: 'starting', result: 'running' };
const stage = value => { state.stage = value; };
const expiry = Number(process.env.QA_EXPIRES_MS);
const valid = () => process.env.RAILWAY_ENVIRONMENT_NAME === 'sandbox' &&
  process.env.HOSTED_TEST_PROVIDER === 'paymob' && expiry > Date.now() + 60000 &&
  expiry < Date.now() + 1800000;

async function main() {
  const { QA_PUBLIC_KEY: publicKey, QA_SESSION: clientSecret } = process.env;
  delete process.env.QA_SESSION;
  if (!valid() || !/^egy_pk_test_/i.test(publicKey || '') || !clientSecret?.includes('test')) {
    stage('invalid-or-expired'); state.result = 'failed'; return;
  }
  const target = new URL('https://accept.paymob.com/unifiedcheckout/');
  target.search = new URLSearchParams({ publicKey, clientSecret }).toString();
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium',
    args: ['--disable-dev-shm-usage'], env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(15000);
    stage('navigation');
    const response = await page.goto(target.href, { waitUntil: 'commit', timeout: 30000 });
    stage('http-' + response.status());
    if (!response.ok()) throw Error();
    await page.waitForLoadState('domcontentloaded');
    if (!isCheckout(new URL(page.url()))) { stage('unexpected-destination'); throw Error(); }
    stage('hosted-document');
    if (process.env.QA_INSPECT_ONLY === 'true') {
      // Structural hints only. Never emit labels, identifiers or field values.
      const first = page.locator('input[inputmode="numeric"][maxlength="19"]:visible');
      await first.waitFor({state: 'visible'});
      assertCheckout();
      function assertCheckout() {
        if (!valid() || !isCheckout(new URL(page.url()))) throw Error();
      }
      const shapes = [];
      const sample = async () => {
        await wait(450);
        assertCheckout();
        const sizes = await page.locator('input:visible').evaluateAll(list => list.map(e =>
          (e === document.activeElement ? 'f' : '') + e.value.length + '/' + e.value.replace(/\D/g, '').length));
        shapes.push(sizes.join(','));
      };
      await first.click();
      await sample();
      for (const group of ['4111','1111','11111111']) {
        if (!await page.locator('input:focus').count()) break;
        await page.keyboard.type(group, {delay:90});
        await sample();
      }
      for (const frame of page.frames()) {
        const url = URL.parse(frame.url());
        if (!url || !isCheckout(url)) { shapes.push('outside'); continue; }
        const shape = await frame.locator('input:visible').evaluateAll(inputs => inputs.map(e => {
          const hint = [e.id, e.name, e.autocomplete, e.placeholder, e.getAttribute('aria-label')].join(' ');
          const hints = [/number/i, /card/i, /pan/i, /xxxx/i, /cvv|cvc/i, /exp|mm/i, /name/i, /\d{4}/, /phone/i];
          return [e.type, e.maxLength, e.inputMode, e.placeholder.length, hints.map(r => +r.test(hint)).join('')].join(':');
        }));
        shapes.push(shape.join(','));
      }
      stage('shape-' + shapes.join('|'));
      state.result = 'inspected';
      return;
    }
    await submitCard(page, stage, valid);
    for (let n = 0; n < 80; n++) {
      await wait(1000);
      const url = new URL(page.url());
      if (url.origin === process.env.QA_RETURN_ORIGIN && url.pathname === '/payment-return') {
        stage('returned'); state.result = 'returned'; return;
      }
      if (!isCheckout(url)) stage('external-confirmation');
    }
    stage('no-return');
  } finally { await browser.close(); }
}
createServer((req,res) => {
  if (req.url !== '/result' || req.method !== 'GET') return res.writeHead(404).end();
  res.writeHead(200, {'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(state));
}).listen(Number(process.env.PORT || 3000),'0.0.0.0');
setTimeout(() => process.exit(0), 480000).unref();
main().catch(() => {}).finally(() => { if (state.result === 'running') state.result = 'failed'; });
