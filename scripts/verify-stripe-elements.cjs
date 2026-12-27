// One opt-in sandbox run. No provider credentials, screenshots, traces or raw errors.
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { createServer } = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('@playwright/test');
const assert = require('node:assert/strict');
const paymob = process.env.HOSTED_TEST_PROVIDER === 'paymob';
const origin = 'http://127.0.0.1:3388';
const api = origin + '/api/v1/';
const state = { stage: 'starting', result: 'running' };
const stage = name => { state.stage = name; console.log(name); };

async function test(browser, variantId, run, fixture = false) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(25000);
  const req = page.request;
  stage('registration');
  // A second launch with the same run ID stops at the unique account constraint.
  const user = await req.post(api + 'auth/register', { data: {
    firstName: 'Sandbox', lastName: 'Runner', email: 'elements-' + run + '@example.test',
    password: randomBytes(32).toString('hex'),
  } });
  assert.equal(user.status(), 201);
  const headers = { Authorization: 'Bearer ' + (await user.json()).accessToken };
  stage('cart');
  assert.equal((await req.post(api + 'cart/items', { headers, data: { variantId, quantity: 1 } })).status(), 201);
  stage('checkout');
  await page.goto(origin + '/checkout');
  await page.locator('#shipping-country').selectOption('EG');
  for (const [name, text] of Object.entries({
    'First name':'Sandbox', 'Last name':'Runner', Address:'Fixture Street', City:'Cairo',
  })) await page.getByPlaceholder(name, {exact:true}).fill(text);
  await page.locator('[aria-label=Region]').selectOption({ index: 1 });
  const response = suffix => page.waitForResponse(r => r.url() === api + suffix && r.status() === 201);
  const [quoted] = await Promise.all([response('checkout/quote'), page.getByPlaceholder('Phone',{exact:true}).fill('01000000000')]);
  const q = await quoted.json();
  assert.equal(q.currency, 'EGP');
  assert.equal(q.itemCount, 1);
  assert.equal(q.totals.grandTotal, 94);
  stage('initialization');
  const [init] = await Promise.all([response('payments/initialize'),
    page.getByRole('button', { name: 'Continue to test payment' }).click()]);
  const { payment, checkout } = await init.json();
  assert.equal(payment.amount, 94);
  assert.equal(payment.currency, 'EGP');
  if (paymob) {
    assert.equal(payment.provider, 'PAYMOB');
    assert.match(checkout.publicKey, /^egy_pk_test_/i);
    assert.equal(checkout.mode, 'paymob_intention');
    assert.ok(checkout.clientSecret?.includes('test'));
    const observer = require('./paymob-challenge.cjs').checkoutObserver(page.context(), {
      environment: process.env.RAILWAY_ENVIRONMENT_NAME,
      emulator: process.env.QA_EMULATOR,
      returnOrigin: process.env.QA_RETURN_ORIGIN,
      publicKey: checkout.publicKey,
      provider: payment.provider,
      currency: payment.currency,
      amount: payment.amount,
    });
    state.authentication = observer.evidence;
    await require('./paymob-checkout.cjs').paymobCheckout(page, stage);
    stage('paymob-awaiting-confirmation');
    const deadline = Date.now() + 76000;
    let confirmedAt;
    let nextRead = 0;
    while (Date.now() < deadline) {
      await observer.poll();
      if (!confirmedAt && Date.now() >= nextRead) {
        const list = await req.get(api + 'orders', {headers, timeout: 6000});
        assert.equal(list.status(), 200);
        const { orders } = await list.json();
        assert.equal(orders.length, 1);
        const order = orders[0];
        assert.equal(order.id, payment.orderId);
        assert.equal(order.currency, payment.currency);
        assert.equal(order.totals.grandTotal, payment.amount);
        if (order.status === 'CONFIRMED' && order.paymentStatus === 'PAID') {
          assert.ok(order.inventoryCommittedAt && !order.inventoryReleasedAt);
          assert.equal(order.payments.length, 1);
          assert.equal(order.payments[0].id, payment.id);
          confirmedAt = Date.now();
        }
        nextRead = Date.now() + 3000;
      }
      if (confirmedAt && (observer.evidence.returned || Date.now() - confirmedAt >= 8000)) break;
      await delay(400);
    }
    if (confirmedAt) {
      stage('paymob-confirmed');
      return;
    }
    const { returned, submitted, emulator, gateway } = observer.evidence;
    stage(returned ? 'returned-without-confirmation' : submitted ? 'emulator-submitted-no-return'
      : emulator ? 'unsupported-emulator-form' : gateway ? 'gateway-no-emulator' : 'no-gateway-or-return');
    throw Error('Paymob order not confirmed');
  }
  assert.equal(payment.provider, 'STRIPE');
  assert.ok(checkout.publicKey.startsWith('pk_test_'));
  assert.equal(checkout.mode, 'stripe_client_secret');
  stage('widget');
  const submit = page.getByRole('button', { name: 'Confirm test payment' });
  if (!fixture) {
    await page.locator('iframe[src^="https://js.stripe.com/"]').first().waitFor({state:'attached'});
    let card;
    for (let i = 0; i < 50 && !card; i++) {
      for (const f of page.frames()) {
        if (!f.url().startsWith('https://js.stripe.com/')) continue;
        if (await f.locator('input[autocomplete="cc-number"], #payment-numberInput').first().isVisible()) { card = f; break; }
        const choose = f.getByRole('button', {name:'Card',exact:true});
        if (await choose.isVisible()) await choose.click();
      }
      if (!card) await delay(400);
    }
    assert.ok(card);
    stage('test-card');
    for (const [field, id, value] of [['cc-number','number','4242424242424242'],['cc-exp','expiry','1230'],['cc-csc','cvc','123']]) {
      assert.ok(card.url().startsWith('https://js.stripe.com/'));
      await card.locator('input[autocomplete="'+field+'"], #payment-'+id+'Input').first().fill(value);
    }
    const zip = card.locator('input[autocomplete="postal-code"], #payment-postalCodeInput').first();
    if (await zip.isVisible()) await zip.fill('10001');
  }
  stage('submit-once');
  await submit.click();
  await page.waitForURL(origin + '/account/orders', { timeout: 45000 });
  stage('order-history');
  for (let i = 0; i < 20; i++) {
    const list = await req.get(api + 'orders', {headers});
    assert.equal(list.status(), 200);
    const { orders } = await list.json();
    assert.equal(orders.length, 1);
    const o = orders[0];
    assert.equal(o.totals.grandTotal, 94);
    if (fixture && o.status === 'PENDING') return;
    if (!fixture && o.status === 'CONFIRMED' && o.paymentStatus === 'PAID') {
      await page.reload();
      await page.getByText(o.orderNumber,{exact:false}).first().waitFor();
      return;
    }
    await delay(1000);
  }
  throw Error('Order not confirmed');
}
module.exports = { test };

async function main() {
  if (process.env.HOSTED_TEST_PROVIDER) assert.ok(paymob);
  const run = paymob ? process.env.PAYMOB_TEST_RUN : process.env.ELEMENTS_TEST_RUN;
  assert.ok(/^[a-f0-9]{16}$/.test(run || '') && process.env.RAILWAY_ENVIRONMENT_NAME === 'sandbox');
  const server = createServer((req,res) => {
    if (req.url !== '/result' || req.method !== 'GET') return res.writeHead(404).end();
    res.writeHead(200, {'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(state));
  });
  server.listen(Number(process.env.PORT || 3000), '0.0.0.0');
  setTimeout(() => process.exit(0), 600000).unref();
  const front = spawn(process.execPath, ['node_modules/next/dist/bin/next','start','-H','127.0.0.1','-p','3388'], {
    env: {PATH: process.env.PATH, NODE_ENV:'production', NEXT_PUBLIC_PORTFOLIO_DEMO:'false',
      COMMERCE_INTERNAL_API_URL:paymob ? 'http://altura-paymob-sandbox.railway.internal:4000/api/v1' : 'http://altura-sandbox-api.railway.internal:4000/api/v1'}, stdio:'ignore',
  });
  let browser;
  try {
    stage('api-ready');
    for (let i=0; i<30; i++) {
      if (await fetch(api+'health').then(r=>r.ok).catch(()=>false)) break;
      await delay(1000);
    }
    assert.ok((await fetch(api+'health')).ok);
    stage('chromium');
    browser = await chromium.launch({executablePath:'/usr/bin/chromium',args:['--disable-dev-shm-usage']});
    await test(browser, 'sandbox-tee-m', run);
    state.result='passed';
  } catch { state.result='failed'; }
  finally { console.log(JSON.stringify(state)); await browser?.close(); front.kill(); }
}
if (require.main === module) main().catch(()=>{ process.exitCode=1; });
