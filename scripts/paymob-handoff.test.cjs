const assert = require('node:assert/strict');
const { test } = require('node:test');
const { isCheckout } = require('./paymob-checkout.cjs');

test('Egyptian checkout accepts the initiation and regional origins only', () => {
  for (const host of ['accept.paymob.com', 'eg.checkout.paymob.com']) {
    assert.ok(isCheckout(new URL('https://' + host + '/')));
    assert.ok(!isCheckout(new URL('http://' + host + '/')));
    assert.ok(!isCheckout(new URL('https://' + host + '.example.org/')));
    assert.ok(!isCheckout(new URL('https://' + host + ':444/')));
    assert.ok(!isCheckout(new URL('https://' + host + '@example.org/')));
  }
  assert.ok(!isCheckout(new URL('https://example.paymob.com/')));
});

for (const stepwise of [true, false]) test('one submission with ' + (stepwise ? 'stepwise' : 'reordered') + ' fields', async () => {
  const { chromium } = require('@playwright/test');
  const { paymobCheckout } = require('./paymob-checkout.cjs');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(7000);
    await page.route('**/*', route => {
      const origin = new URL(route.request().url()).origin;
      const pages = {
        'https://shop.test': '<button onclick="location.href=\'/continue\'">Continue to Paymob test checkout</button>',
        'https://accept.paymob.com': '<script>location.replace("https://eg.checkout.paymob.com/")</script>',
        'https://eg.checkout.paymob.com': stepwise ? `<input id="pan" inputmode="numeric" maxlength="19">
          <section hidden><input inputmode="numeric" maxlength="5" placeholder="MM/YY"><input type="password" inputmode="numeric" maxlength="3" placeholder="CVV"><input placeholder="Cardholder name"><button onclick="window.submissions++">Pay 94</button></section>
          <script>window.submissions=0;
            document.querySelector('#pan').oninput=function(){
              if(this.value.length===16){window.lengthEntered=this.value.length;this.remove();document.querySelector('section').hidden=false;}
            }</script>` : '<input inputmode="numeric" maxlength="19" oninput="if(this.value.length===6) this.before(document.createElement(&quot;input&quot;))"><input placeholder="MM/YY"><input placeholder="CVV"><input placeholder="Cardholder name"><button onclick="window.submissions++">Pay 94</button><script>window.submissions=0</script>',
      };
      if (!pages[origin]) return route.abort();
      return route.fulfill({contentType: 'text/html', body: pages[origin].replace('/continue', 'https://accept.paymob.com/unifiedcheckout/?publicKey=egy_pk_test_fixture')});
    });
    await page.goto('https://shop.test');
    await paymobCheckout(page, () => {});
    assert.deepEqual(await page.locator('input').evaluateAll(list => list.map(input => input.value.length)), stepwise ? [4,3,12] : [0,16,4,3,12]);
    if (stepwise) assert.equal(await page.evaluate(() => window.lengthEntered), 16);
    assert.equal(await page.evaluate(() => window.submissions), 1);
  } finally { await browser.close(); }
});
