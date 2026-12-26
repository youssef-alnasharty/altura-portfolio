// Invoked only inside the disposable portfolio harness with test customers and mock payments.
const assert = require('node:assert/strict');
const { chromium, expect } = require('@playwright/test');
const widths = [320, 360, 390, 430, 768, 1024, 1280, 1440];
const baseURL = 'http://127.0.0.1:3307';
const detail = '/products/meridian-tee?color=Bone';
const collection = '/collections/shopall';
const byButton = (p, name) => p.getByRole('button', { name, exact: true });
const isRoute = (r, route) => new URL(r.url()).pathname.endsWith(route);
const assertWidth = async (p, where) => {
  const extra = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.equal(extra, 0, where + ' overflow by ' + extra + 'px');
};

async function assertReachable(locator, label) {
  await locator.scrollIntoViewIfNeeded();
  assert.ok(
    await locator.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return el.contains(
        document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
      );
    }),
    label + ' is obstructed',
  );
}

async function verifyFilters(page, db) {
  const sku = await db.productVariant.findFirstOrThrow({
    where: { product: { slug: 'meridian-tee' }, colorName: 'Bone', size: 'M' },
    include: { inventory: true },
  });
  const hold = (reservedQuantity) =>
    db.inventory.update({ where: { variantId: sku.id }, data: { reservedQuantity } });
  await hold(sku.inventory.quantity);
  try {
    const toggle = byButton(page, 'Filter by');
    const dialog = page.getByRole('dialog', { name: 'Filter and sort' });
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(byButton(dialog, 'Close')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('radio', { name: 'All', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(toggle).toBeFocused();
    await toggle.click();
    const size = dialog.getByRole('checkbox', { name: 'M', exact: true });
    const request = '**/catalog/availability?*';
    await page.route(request, (r) => r.abort(), { times: 1 });
    await assertReachable(dialog.locator('.stock-apply'), 'View results');
    await size.check();
    await expect(page.getByText(/Availability could not be confirmed/)).toBeVisible();
    await byButton(dialog, 'Close').click();
    const success = page.waitForResponse((r) => isRoute(r, '/catalog/availability') && r.ok());
    await byButton(page, 'Try again').click();
    await success;
    const bone = page.locator('.product-archives__products a[href*="meridian-tee?color=Bone"]');
    await expect(page.locator('.product-archives__products>li').first()).toBeVisible();
    await expect(bone).toHaveCount(0);
    await toggle.click();
    let unblock, started;
    const gate = new Promise((resolve) => {
      unblock = resolve;
    });
    const incoming = new Promise((resolve) => {
      started = resolve;
    });
    await page.route(
      request,
      async (route) => {
        started();
        await gate;
        await route.fulfill({ json: [] }).catch(() => {});
      },
      { times: 1 },
    );
    await expect(dialog.getByRole('radio', { name: 'In stock' })).toBeChecked();
    await dialog.getByRole('radio', { name: 'All', exact: true }).check();
    await Promise.race([
      incoming,
      page.waitForTimeout(5000).then(() => {
        throw Error('Filter request missing');
      }),
    ]);
    await expect(page.getByText('Checking availability…')).toBeVisible();
    await dialog.getByRole('radio', { name: 'Sold out' }).check();
    await expect(bone).toHaveCount(1);
    unblock();
    await page.waitForTimeout(250);
    await expect(bone).toHaveAttribute('href', /size=M/);
    await dialog.locator('.stock-apply').click();
    await expect(toggle).toBeFocused();
    await bone.click();
    await expect(page.getByRole('radio', { name: 'M, sold out' })).toBeDisabled();
    await expect(page.locator('.product-form__btn.--checkout')).toBeDisabled();
    console.log(
      'PASS keyboard focus, failed batch and retry, stale response, fully reserved colour/size',
    );
  } finally {
    await hold(sku.inventory.reservedQuantity);
  }
}

module.exports = async function verifyStorefront(db) {
  const browser = await chromium.launch({ headless: true });
  let captures = 0,
    audits = 0;
  const findings = [];
  try {
    for (const width of widths) {
      const page = await browser.newPage({ baseURL, viewport: { width, height: 844 } });
      page.setDefaultTimeout(15000);
      const errors = [],
        quotes = [],
        cartAdds = [];
      page.on('pageerror', (e) => errors.push(e.name));
      page.on('response', (r) => {
        if (r.status() === 429) errors.push('Rate limit on ' + new URL(r.url()).pathname);
        if (isRoute(r, '/checkout/quote')) quotes.push(r.status());
        if (isRoute(r, '/cart/items') && r.request().method() === 'POST') cartAdds.push(r.status());
      });
      async function check(screen) {
        // The route fades in from zero opacity. Measure the final rendered colours.
        await page.evaluate(async () => {
          await document.fonts.ready;
          const route = document.querySelector('.route-stage');
          if (route) await Promise.all(route.getAnimations().map((motion) => motion.finished));
        });
        await assertWidth(page, screen + ' at ' + width);
        captures++;
        if (![390, 1440].includes(width)) return;
        await page.addScriptTag({
          path: require.resolve('../.github/qa/node_modules/axe-core/axe.min.js'),
        });
        const violations = await page.evaluate(async () => {
          const result = await window.axe.run({
            runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
          });
          return result.violations.map((v) => [
            v.id,
            v.nodes.slice(0, 3).map((n) => n.target.join(' ')),
          ]);
        });
        audits++;
        if (violations.length) {
          findings.push({ width, screen, violations });
          console.log('Accessibility finding', JSON.stringify(findings.at(-1)));
        }
      }
      console.log('Starting width', width);
      await page.goto(collection);
      await expect(page.locator('.product-archives__products>li')).toHaveCount(21);
      await expect(page.locator('.product-archives__products img').first()).toBeVisible();
      await check('shop');
      if (width === 390 || width === 1440) {
        for (const target of width === 390 ? [767, 768, 769] : [769, 768, 767]) {
          await page.setViewportSize({ width: target, height: 844 });
          await page.waitForTimeout(400);
          await assertWidth(page, 'resize ' + width + ' to ' + target);
        }
        await page.setViewportSize({ width, height: 844 });
      }
      if (width === 390) await verifyFilters(page, db);
      await page.goto('/account/login');
      await expect(byButton(page, 'Customer demo')).toBeVisible();
      await check('login');
      if (width === 360) {
        await page.route('**/catalog/products/meridian-tee', (route) => route.abort(), {
          times: 1,
        });
      }
      await page.goto(detail);
      if (width === 360) {
        await expect(page.locator('.product-form__btn.--checkout')).toBeDisabled();
        await byButton(page, 'Try again').click();
      }
      const medium = page.getByRole('radio', { name: 'M', exact: true });
      await expect(medium).toBeEnabled();
      await page.locator('label[for="option-2-3"]').click();
      await expect(medium).toBeChecked();
      await expect(page.locator('label[for="option-2-3"]')).not.toHaveCSS('box-shadow', 'none');
      await check('product');
      const add = page.locator(
        width <= 768 ? '.mobile-purchase-bar button' : '.product-form__btn.--checkout',
      );
      await expect(add).toBeEnabled();
      if (width <= 768) {
        const bounds = await add.boundingBox();
        assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= 845, 'Mobile CTA clipped');
      }
      await assertReachable(add, 'Add at ' + width);
      await add.click();
      await expect(page.getByRole('dialog', { name: 'Shopping cart' })).toBeVisible();
      assert.deepEqual(cartAdds, [201]);
      if (width === 430) {
        await page.route('**/api/v1/cart', (r) => r.abort(), { times: 1 });
      }
      await page.goto('/cart');
      if (width === 430) await byButton(page, 'Try again').click();
      const checkout = page.getByRole('link', { name: 'Checkout (1)', exact: true });
      await expect(checkout).toBeVisible();
      await check('cart');
      await assertReachable(checkout, 'Checkout at ' + width);
      if (width === 768) {
        await page.route('**/commerce-session/merge', (route) => route.abort(), { times: 1 });
      }
      await checkout.click();
      if (width === 768) {
        await expect(page.getByText(/couldn't combine/)).toBeVisible();
        assert.equal(quotes.length, 0);
        await byButton(page, 'Try again').click();
      }
      const submit = byButton(page, 'Simulate payment');
      await expect(submit).toBeEnabled({ timeout: 20000 });
      await expect(page.getByLabel('Country/Region')).toHaveValue('EG');
      await check('checkout');
      await submit.click();
      await page.waitForURL(/order-confirmation/);
      assert.ok(quotes.length && quotes.every((code) => code === 201), 'Quote failures ' + quotes);
      const orderNumber = new URL(page.url()).pathname.split('/').pop();
      const order = await db.order.findUniqueOrThrow({
        where: { orderNumber },
        include: { items: true, payments: true },
      });
      assert.equal(order.items.length, 1);
      assert.equal(order.items[0].quantity, 1);
      assert.equal(order.payments.length, 1);
      assert.equal(order.payments[0].provider, 'MOCK');
      assert.equal(order.payments[0].status, 'PAID');
      assert.equal(
        await db.inventoryMovement.count({ where: { referenceId: order.id, quantity: -1 } }),
        1,
      );
      await page.goto('/account/orders');
      await expect(page.getByText(orderNumber, { exact: true }).first()).toBeVisible({
        timeout: 15000,
      });
      assert.deepEqual(errors, []);
      console.log('PASS checkout, one movement, order history', width);
      await page.close();
    }
    assert.equal(captures, 40);
    assert.equal(audits, 10);
    assert.equal(findings.length, 0, 'Review accessibility findings');
    console.log('PASS 40 layouts, 6 resizes, 10 axe scans, 8 browser purchase journeys');
  } finally {
    await browser.close();
  }
};
