// Only used by the opt-in browser tests. The storefront never handles a bank challenge.
// An emulator response is not a payment receipt. No OTP input, screenshots or URL logs.
const gateway = 'https://ap.gateway.mastercard.com';
const emulatorHeading = /\bACS\s+(?:emulator|simulator)\b/i;
const success = /^\s*\(?Y\)?\s*[-:]?\s*Authentication(?:\s*(?:\/|or)\s*Account Verification)?\s+Successful\s*$/i;

function checkoutObserver(context, settings) {
  const enabled = settings.environment === 'sandbox' && settings.emulator === 'success' &&
    /^egy_pk_test_/i.test(settings.publicKey || '') && settings.provider === 'PAYMOB' &&
    settings.amount === 94 && settings.currency === 'EGP';
  const evidence = { gateway: false, emulator: false, submitted: false, returned: false };
  const origin = URL.parse(settings.returnOrigin || '');
  const atGateway = frame => URL.parse(frame.url())?.origin === gateway;

  async function inspect(frame) {
    const url = URL.parse(frame.url());
    if (!url) return;
    if (frame === frame.page().mainFrame() && origin?.protocol === 'https:' && url.origin === origin.origin && url.pathname === '/payment-return') {
      evidence.returned = true;
    }
    if (!atGateway(frame)) return;
    evidence.gateway = true;
    if (!enabled || evidence.submitted || evidence.returned) return;
    const visible = await frame.locator('body').innerText({ timeout: 800 }).catch(() => '');
    if (!emulatorHeading.test(visible) && !emulatorHeading.test(await frame.title())) return;
    if (!/authentication\s+result/i.test(visible)) return;
    evidence.emulator = true;
    if (await frame.locator('input:visible:not([type=submit]):not([type=button]), textarea:visible').count()) return;
    const select = frame.locator('select:visible');
    const button = frame.getByRole('button', { name: /^submit$/i });
    if (await select.count() !== 1 || await button.count() !== 1) return;
    const labels = await select.locator('option').allTextContents();
    const matches = labels.filter(label => success.test(label));
    if (matches.length !== 1 || !atGateway(frame)) return;
    const index = labels.indexOf(matches[0]);
    if (await select.evaluate(el => el.selectedIndex) !== index) {
      await select.selectOption({ index }, { timeout: 1500 });
    }
    if (!atGateway(frame) || !success.test(await select.locator('option:checked').innerText()) ||
        !await button.isVisible() || !await button.isEnabled() || evidence.submitted) return;
    // Latch before dispatch. A lost response must never cause a second click.
    evidence.submitted = true;
    await button.click({ timeout: 4000 });
  }

  async function poll() {
    for (const page of context.pages()) {
      for (const frame of page.frames()) {
        try {
          await inspect(frame);
        } catch (error) {
          // The hosted checkout can remove its challenge iframe during an async read.
          if (!frame.isDetached() && !page.isClosed() && atGateway(frame)) throw error;
        }
      }
    }
  }

  return { evidence, poll };
}

module.exports = { checkoutObserver };
