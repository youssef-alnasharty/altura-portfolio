// Opt-in sandbox only. Public fixtures from Paymob's Test Credentials guide.
// Never collect page contents, user input, URLs, traces or raw Playwright errors.
const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');

// The Egyptian initiation endpoint can redirect to the regional hosted checkout.
const isCheckout = url => ['https://accept.paymob.com', 'https://eg.checkout.paymob.com'].includes(url.origin);

async function paymobCheckout(page, stage) {
  stage('paymob-continue');
  const request = page.waitForRequest(r => {
    const url = new URL(r.url());
    return r.isNavigationRequest() && url.origin === 'https://accept.paymob.com' &&
      url.pathname === '/unifiedcheckout/' && /^egy_pk_test_/i.test(url.searchParams.get('publicKey'));
  });
  await Promise.all([request, page.getByRole('button', { name: 'Continue to Paymob test checkout' }).click()]);
  stage('paymob-navigation');
  await page.waitForURL(isCheckout, { waitUntil: 'domcontentloaded' });
  await submitCard(page, stage, () => true);
}

async function submitCard(page, stage, valid) {
  stage('paymob-hosted');
  const trusted = frame => URL.canParse(frame.url()) && isCheckout(new URL(frame.url()));
  const fields = [
    ['number', /cc-number|card.?number|card.?num|card.?no|pan\b|1234|0000|رقم البطاقة/i, '4111111111111111'],
    ['expiry', /cc-exp|expir|mm\s*\/|valid thru|expiry|mm.?yy/i, '0139'],
    ['cvv', /cvv|cvc|cc-csc|security.?code|\*\*\*/i, '123'],
    ['name', /cc-name|holder|card.?name|name on|full.?name|john|name.?on.?card|name.?as.?on|card.?owner|اسم حامل/i, 'Test Account'],
  ];
  const filled = new Set();
  let choseCard = false;
  for (let step = 0; step < 40; step++) {
    await wait(600);
    assert.ok(isCheckout(new URL(page.url())));
    for (const frame of page.frames().filter(trusted)) {
      // Card recognition can expand the form and reorder inputs while typing.
      // Keep a semantic locator across that render instead of following nth(0).
      const number = frame.locator('input[inputmode="numeric"][maxlength="19"]:visible, input[autocomplete="cc-number"]:visible, input[id*="cardNumber" i]:visible, input[name*="cardNumber" i]:visible');
      if (!filled.has('number') && await number.count() === 1 && await number.isEditable()) {
        stage('card-number');
        await number.click();
        // The regional checkout removes the PAN input on the last digit.
        // Check the prefix first, then require either a complete value or the new form.
        const fixture = fields[0][2];
        const digits = async () => (await number.inputValue()).replace(/\D/g, '');
        await number.pressSequentially(fixture.slice(0, -1), { delay: 90 });
        assert.ok(await digits() === fixture.slice(0, -1));
        assert.ok(trusted(frame) && valid() && await number.evaluate(e => e === document.activeElement));
        await page.keyboard.type(fixture.slice(-1));
        await wait(600);
        if (await number.isVisible()) {
          assert.ok(await digits() === fixture);
        } else {
          stage('card-details');
          await frame.locator('input[inputmode="numeric"][maxlength="5"]:visible').waitFor({timeout: 5000});
          assert.ok(await frame.locator('input[type="password"][maxlength="3"]:visible').isVisible());
        }
        filled.add('number');
        stage('number-verified');
        continue;
      }
      const inputs = await frame.locator('input:visible').all();
      for (const input of inputs) {
        const label = await input.evaluate(e => [e.id, e.name, e.autocomplete, e.placeholder,
          e.getAttribute('aria-label'), e.labels?.[0]?.innerText, e.parentElement?.querySelector('label')?.innerText].join(' '));
        const field = fields.find(([, pattern]) => pattern.test(label));
        if (!field || filled.has(field[0]) || !await input.isEditable()) continue;
        assert.ok(trusted(frame));
        await input.click();
        stage('enter-' + field[0]);
        if (['expiry', 'cvv'].includes(field[0])) {
          const prefix = field[2].slice(0, -1);
          await input.pressSequentially(prefix, { delay: 90 });
          assert.ok((await input.inputValue()).replace(/\D/g, '') === prefix);
          assert.ok(trusted(frame) && valid() && await input.evaluate(e => e === document.activeElement));
          await page.keyboard.type(field[2].slice(-1));
          await wait(450);
        } else {
          await input.pressSequentially(field[2], { delay: 60 });
          if (!(await input.inputValue()).trim()) continue;
          await input.blur();
        }
        filled.add(field[0]);
        stage('filled-' + [...filled].join('-'));
        break;
      }
      if (!choseCard && !filled.size) {
        const option = frame.getByText(/^(credit or debit cards?|credit and debit cards?|pay with card|credit \/ debit card|credit card|debit or credit card|cards?|bank cards?|credit\/debit cards?)$/i).first();
        if (await option.isVisible()) { await option.click(); choseCard = true; stage('card-selected'); }
      }
    }
    if (!['number','expiry','cvv','name'].every(key => filled.has(key))) continue;
    assert.ok(isCheckout(new URL(page.url())));
    for (const frame of page.frames().filter(trusted)) {
      const pay = frame.locator('button:visible,[role=button]:visible').filter({hasText:/^\s*(pay\b|pay now|confirm payment|ادفع)/i}).first();
      if (!await pay.isVisible() || !await pay.isEnabled()) continue;
      assert.ok(trusted(frame));
      assert.ok(valid() && isCheckout(new URL(page.url())));
      stage('paymob-submit-once');
      await pay.click();
      return;
    }
  }
  if (!filled.size) {
    const count = await page.locator('input:visible').count();
    stage('no-matched-fields-' + count + '-frames-' + page.frames().length);
  }
  throw Error('No supported sandbox form');
}

module.exports = { isCheckout, paymobCheckout, submitCard };
