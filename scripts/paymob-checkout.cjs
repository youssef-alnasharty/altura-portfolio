// Opt-in sandbox only. Public fixtures from Paymob's Test Credentials guide.
// Never collect page contents, user input, URLs, traces or raw Playwright errors.
const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');

async function paymobCheckout(page, stage) {
  await page.getByRole('button', { name: 'Continue to Paymob test checkout' }).click();
  await page.waitForURL(url => url.origin === 'https://accept.paymob.com' &&
    url.pathname.startsWith('/unifiedcheckout/') && /^egy_pk_test_/i.test(url.searchParams.get('publicKey')));
  stage('paymob-hosted');
  const trusted = frame => /^https:\/\/([a-z0-9-]+\.)*paymob\.com\//i.test(frame.url());
  const fields = [
    ['number', /cc-number|card.?number|pan\b|1234|0000|رقم البطاقة/i, '4111111111111111'],
    ['expiry', /cc-exp|expir|mm\s*\/|valid thru/i, '0139'],
    ['cvv', /cvv|cvc|cc-csc|security.?code|\*\*\*/i, '123'],
    ['name', /cc-name|holder|card.?name|name on|full.?name|john|اسم حامل/i, 'Test Account'],
  ];
  const filled = new Set();
  let choseCard = false;
  for (let step = 0; step < 40; step++) {
    await wait(600);
    for (const frame of page.frames().filter(trusted)) {
      const inputs = await frame.locator('input:visible').all();
      for (const input of inputs) {
        const label = await input.evaluate(e => [e.id, e.name, e.autocomplete, e.placeholder,
          e.getAttribute('aria-label'), e.labels?.[0]?.innerText, e.parentElement?.querySelector('label')?.innerText].join(' '));
        const field = fields.find(([, pattern]) => pattern.test(label));
        if (!field || filled.has(field[0]) || !await input.isEditable()) continue;
        assert.ok(trusted(frame));
        await input.click();
        await input.pressSequentially(field[2], { delay: 50 });
        filled.add(field[0]);
        stage('filled-' + [...filled].join('-'));
      }
      if (!choseCard && !filled.size) {
        const option = frame.getByText(/^(credit or debit card|credit \/ debit card|credit card|debit or credit card|cards?|bank cards?|credit\/debit card)$/i).first();
        if (await option.isVisible()) { await option.click(); choseCard = true; stage('card-selected'); }
      }
    }
    if (!['number','expiry','cvv'].every(key => filled.has(key))) continue;
    for (const frame of page.frames().filter(trusted)) {
      const pay = frame.locator('button:visible,[role=button]:visible').filter({hasText:/^\s*(pay\b|pay now|confirm payment|ادفع)/i}).first();
      if (!await pay.isVisible() || !await pay.isEnabled()) continue;
      assert.ok(trusted(frame));
      stage('paymob-submit-once');
      await pay.click();
      return;
    }
  }
  throw Error('No supported sandbox form');
}

module.exports = { paymobCheckout };
