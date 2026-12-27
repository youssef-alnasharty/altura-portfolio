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

test('a redirected sandbox form receives the public fixture and one submission', async () => {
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
        'https://eg.checkout.paymob.com': '<input inputmode="numeric" maxlength="19" oninput="if(this.value.length===6) this.before(document.createElement(&quot;input&quot;))"><input placeholder="MM/YY"><input placeholder="CVV"><input placeholder="Cardholder name"><button onclick="window.submissions++">Pay 94</button><script>window.submissions=0</script>',
      };
      if (!pages[origin]) return route.abort();
      return route.fulfill({contentType: 'text/html', body: pages[origin].replace('/continue', 'https://accept.paymob.com/unifiedcheckout/?publicKey=egy_pk_test_fixture')});
    });
    await page.goto('https://shop.test');
    await paymobCheckout(page, () => {});
    assert.deepEqual(await page.locator('input').evaluateAll(list => list.map(input => input.value.length)), [0,16,4,3,12]);
    assert.equal(await page.evaluate(() => window.submissions), 1);
  } finally { await browser.close(); }
});
