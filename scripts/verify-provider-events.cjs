const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes, randomUUID, createHmac } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const path = require('node:path');
const key = () => randomBytes(24).toString('hex');

module.exports = async function verifyProviders({
  db,
  env,
  tmp,
  admin,
  buyer,
  makeOrder,
  stock,
  expire,
  release,
}) {
  for (const mode of ['stripe', 'paymob']) {
    const stripe = mode === 'stripe',
      port = stripe ? '4611' : '4612',
      base = 'http://127.0.0.1:' + port + '/api/v1/';
    const secret = key();
    const cfg = stripe
      ? {
          STRIPE_CALLBACK_LISTENER: 'true',
          STRIPE_SECRET_KEY: 'sk_test_' + key(),
          STRIPE_PUBLISHABLE_KEY: 'pk_test_' + key(),
          STRIPE_WEBHOOK_SECRET: secret,
        }
      : {
          PAYMOB_CALLBACK_LISTENER: 'true',
          PAYMOB_SECRET_KEY: 'egy_sk_test_' + key(),
          PAYMOB_PUBLIC_KEY: 'egy_pk_test_' + key(),
          PAYMOB_HMAC_SECRET: secret,
          PAYMOB_API_KEY: key(),
          PAYMOB_PAYMENT_METHOD_IDS: '17',
          PAYMOB_NOTIFICATION_URL: 'https://example.org/callback',
          PAYMOB_REDIRECTION_URL: 'https://example.org/return',
        };
    const child = spawn(
      process.execPath,
      [
        '--require',
        path.join(__dirname, 'payment-fixtures.cjs'),
        path.join(__dirname, '../backend/dist/src/main.js'),
      ],
      { cwd: tmp, env: { ...env, ...cfg, TZ: 'UTC', PORT: port, PAYMENT_MODE: mode }, stdio: 'ignore' },
    );
    const send = async (route, data, headers = {}) => {
      const target = route.startsWith('payments/webhooks/')
        ? 'http://127.0.0.1:4100/api/v1/'
        : base;
      const r = await fetch(target + route, {
        method: data ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(data),
        redirect: 'error',
        signal: AbortSignal.timeout(16000),
      });
      return { code: r.status, body: await r.json() };
    };
    try {
      for (let i = 0; i < 100; i++) {
        assert.equal(child.exitCode, null, mode + ' fixture server exited');
        if (
          await fetch(base + 'health')
            .then((r) => r.ok)
            .catch(() => false)
        )
          break;
        await wait(150);
      }
      const health = () => send('payments/maintenance/attention', undefined, admin);
      assert.equal((await send('payments/maintenance/attention')).code, 401);
      assert.equal((await health()).code, 200);
      assert.equal((await send('payments/maintenance/attention', undefined, buyer)).code, 403);
      const reconcile = (p) => send('payments/maintenance/' + p.id + '/reconcile', {}, admin);
      const scenario = async (lost = false, signedIn = false) => {
        const f = await makeOrder(signedIn);
        const token = randomUUID();
        const init = (auth = signedIn ? buyer : {}) =>
          send(
            'payments/initialize',
            { orderNumber: f.order.orderNumber, email: f.email },
            { ...auth, 'Idempotency-Key': token },
          );
        if (signedIn) {
          assert.equal((await init({})).code, 404);
          assert.equal((await init(admin)).code, 404);
          assert.equal(await db.payment.count({ where: { orderId: f.order.id } }), 0);
        }
        if (lost) assert.equal((await init()).code, 502);
        const reply = await init();
        assert.equal(reply.code, lost && !stripe ? 409 : 201);
        const p = await db.payment.findFirstOrThrow({ where: { orderId: f.order.id } });
        assert.equal(await db.payment.count({ where: { orderId: f.order.id } }), 1);
        if (signedIn) {
          assert.equal(reply.body.payment.amount, 94);
          assert.equal(reply.body.payment.currency, 'EGP');
          const checkout = reply.body.checkout;
          assert.equal(checkout.mode, stripe ? 'stripe_client_secret' : 'paymob_intention');
          assert.ok(checkout.clientSecret && checkout.publicKey);
          assert.ok((await init()).body.checkout.clientSecret === checkout.clientSecret);
        }
        const notify = (kind = 'success', eventId = randomUUID(), valid = true) => {
          const minor =
            kind === 'missing'
              ? undefined
              : Math.round(Number(p.amount) * 100) + (kind === 'wrong' ? 1 : 0);
          const currency = kind === 'noCurrency' ? undefined : kind === 'currency' ? 'USD' : 'EGP';
          const sign = (alg, value) =>
            createHmac(alg, valid ? secret : key())
              .update(value)
              .digest('hex');
          if (stripe) {
            const body = {
              id: eventId,
              livemode: false,
              type:
                kind === 'failed' ? 'payment_intent.payment_failed' : 'payment_intent.succeeded',
              data: {
                object: {
                  id: p.providerPaymentId,
                  latest_charge: 'ch_' + p.providerPaymentId,
                  amount_received: minor,
                  currency,
                  client_secret: 'omit-fixture',
                },
              },
            };
            const t = Math.floor(Date.now() / 1000);
            return send('payments/webhooks/stripe', body, {
              'stripe-signature':
                't=' + t + ',v1=' + sign('sha256', t + '.' + JSON.stringify(body)),
            });
          }
          const obj = {
            amount_cents: minor,
            // A provider creation time can look hours ahead of the server clock.
            created_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString().replace(/Z$/, ''),
            currency,
            error_occured: kind === 'failed',
            has_parent_transaction: false,
            id: Number(p.providerOrderId) + 500,
            integration_id: 17,
            is_3d_secure: true,
            is_auth: false,
            is_capture: false,
            is_refunded: kind === 'refund',
            refunded_amount_cents: 1, // Not covered by HMAC. Never use this as the total.
            is_standalone_payment: true,
            is_voided: false,
            order: { id: Number(p.providerOrderId) },
            owner: 1,
            pending: kind === 'pending',
            source_data: { pan: '1234', sub_type: 'Visa', type: 'card' },
            success: kind !== 'failed' && kind !== 'pending',
          };
          const raw = [
            minor,
            obj.created_at,
            currency,
            obj.error_occured,
            false,
            obj.id,
            17,
            true,
            false,
            false,
            obj.is_refunded,
            true,
            false,
            obj.order.id,
            1,
            obj.pending,
            '1234',
            'Visa',
            'card',
            obj.success,
          ].join('');
          return send('payments/webhooks/paymob?hmac=' + sign('sha512', raw), {
            type: 'TRANSACTION',
            obj,
          });
        };
        const verify = async (review = false) => {
          const order = await db.order.findUniqueOrThrow({ where: { id: f.order.id } });
          assert.equal(order.status, review ? 'PAYMENT_REVIEW' : 'CONFIRMED');
          assert.deepEqual(await stock(f.id), review ? [1, 0] : [0, 0]);
          assert.equal(
            await db.inventoryMovement.count({ where: { referenceId: order.id, quantity: -1 } }),
            review ? 0 : 1,
          );
          if (review) assert.ok(order.inventoryReleasedAt);
        };
        return { p, notify, verify, init, ...f };
      };
      console.log(mode, 'lost creation response');
      const lost = await scenario(true);
      assert.equal((await reconcile(lost.p)).body.resolved, true);
      assert.equal((await reconcile(lost.p)).body.duplicate, true);
      await lost.verify();
      const customer = await scenario(false, true);
      let deliver = customer.notify;
      if (stripe) {
        // Public event shape only. IDs, timestamps and signatures belong to the local test.
        const event = {
          id: 'evt_' + randomUUID(), type: 'payment_intent.succeeded', object: 'event',
          livemode: false, data: { object: {
            object: 'payment_intent', status: 'succeeded', id: customer.p.providerPaymentId,
            latest_charge: 'ch_' + customer.p.providerPaymentId,
            amount: 9400, amount_received: 9400, currency: 'egp',
          } },
        };
        const submit = (body = event, offset = 0) => {
          const t = Math.floor(Date.now() / 1000) + offset;
          const signature = createHmac('sha256', secret).update(t + '.' + JSON.stringify(body)).digest('hex');
          return send('payments/webhooks/stripe', body, { 'stripe-signature': 't=' + t + ',v1=' + signature });
        };
        for (const livemode of [true, undefined, null, 'false']) {
          assert.equal((await submit({ ...event, livemode })).code, 401);
        }
        for (const offset of [-600, 600]) assert.equal((await submit(event, offset)).code, 401);
        assert.equal(await db.paymentWebhookEvent.count({ where: { paymentId: customer.p.id } }), 0);
        assert.deepEqual(await stock(customer.id), [1, 1]);
        deliver = submit;
      }
      const results = await Promise.all([deliver(), reconcile(customer.p)]);
      assert.deepEqual(results.map(r => r.code), [201, 201]);
      await customer.verify();
      const paid = (await customer.init()).body;
      assert.equal(paid.payment.status, 'PAID');
      assert.ok(!paid.checkout.clientSecret);
      console.log('PASS', mode, 'signed-in order, ownership, simultaneous inquiry and callback, paid replay');
      if (!stripe) {
        const challenge = await scenario();
        const paymentId = challenge.p.id;
        const orderId = challenge.order.id;
        const beforePending = Date.now();
        const pending = await challenge.notify('pending');
        assert.equal(pending.code, 201);
        const active = await db.payment.findUniqueOrThrow({ where: { id: paymentId } });
        assert.ok(active.lastWebhookAt >= beforePending && active.lastWebhookAt <= Date.now(),
          'Pending must be recorded on the server clock');
        assert.equal((await challenge.notify('pending')).body.duplicate, true);
        assert.equal((await db.payment.findUniqueOrThrow({ where: { id: paymentId } })).status, 'REQUIRES_ACTION');
        assert.equal((await db.order.findUniqueOrThrow({ where: { id: orderId } })).status, 'PENDING');
        assert.deepEqual(await stock(challenge.id), [1, 1]);
        assert.equal(await db.inventoryMovement.count({ where: { referenceId: orderId } }), 0);
        const beforeSuccess = Date.now();
        assert.equal((await challenge.notify()).code, 201);
        const afterSuccess = Date.now();
        assert.equal((await challenge.notify('pending')).body.duplicate, true);
        assert.equal(await db.paymentWebhookEvent.count({ where: { paymentId } }), 2);
        const settled = await db.payment.findUniqueOrThrow({ where: { id: paymentId }, include: { order: true } });
        assert.equal(settled.status, 'PAID');
        for (const time of [settled.paidAt, settled.lastWebhookAt, settled.order.inventoryCommittedAt]) {
          assert.ok(time >= beforeSuccess && time <= afterSuccess, 'Local confirmation timestamp outside processing window');
        }
        await challenge.verify();
        console.log('PASS paymob server-clock timestamps despite offset-free provider time');
        console.log('PASS paymob signed pending replay, final success and stale pending delivery');
      }
      if (!stripe) {
        const sale = await scenario();
        assert.equal((await sale.notify()).code, 201);
        await sale.verify();
        assert.equal((await sale.notify('refund')).code, 503);
        const fixture = path.join(tmp, 'refund-' + sale.p.providerOrderId);
        const total = Math.round(Number(sale.p.amount) * 100);
        for (const cents of [100, total]) {
          require('node:fs').writeFileSync(fixture, String(cents));
          assert.equal((await sale.notify('refund')).code, 201);
          assert.equal((await sale.notify('refund')).body.duplicate, true);
          assert.equal((await reconcile(sale.p)).body.duplicate, true);
          const payment = await db.payment.findUniqueOrThrow({ where: { id: sale.p.id }, include: { order: true } });
          const status = cents === total ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
          assert.equal(payment.status, status);
          assert.equal(payment.order.status, status);
          assert.equal(Number(payment.refundedAmount), cents / 100);
          assert.deepEqual(await stock(sale.id), [0, 0]);
          assert.equal(await db.inventoryMovement.count({ where: { referenceId: sale.order.id } }), 1);
        }
        console.log('PASS Paymob refund inquiry, partial then full, duplicate callbacks and no restock');
      }
      const race = await scenario();
      const route = 'payments/maintenance/' + race.p.id + '/reconcile';
      assert.equal((await send(route, {})).code, 401);
      assert.equal((await send(route, {}, buyer)).code, 403);
      const before = await db.paymentWebhookEvent.count();
      assert.equal((await race.notify('success', randomUUID(), false)).code, 401);
      assert.equal(await db.paymentWebhookEvent.count(), before);
      await db.$executeRawUnsafe(
        `CREATE FUNCTION fail_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'QA storage outage'; END $$`,
      );
      await db.$executeRawUnsafe(
        'CREATE TRIGGER fail_receipt BEFORE INSERT ON "PaymentWebhookEvent" FOR EACH ROW EXECUTE FUNCTION fail_receipt()',
      );
      assert.equal((await race.notify()).code, 500);
      await db.$executeRawUnsafe('DROP TRIGGER fail_receipt ON "PaymentWebhookEvent"');
      await db.$executeRawUnsafe('DROP FUNCTION fail_receipt()');
      assert.equal(await db.paymentWebhookEvent.count(), before);
      assert.deepEqual(await stock(race.id), [1, 1]);
      const id = randomUUID();
      const replies = await Promise.all(
        Array.from({ length: 12 }, () => race.notify('success', id)),
      );
      assert.ok(
        replies.every((r) => r.code === 201),
        mode + ' concurrent callbacks ' + replies.map((r) => r.code),
      );
      assert.equal(await db.paymentWebhookEvent.count({ where: { paymentId: race.p.id } }), 1);
      const stored = await db.paymentWebhookEvent.findFirstOrThrow({
        where: { paymentId: race.p.id },
      });
      assert.doesNotMatch(JSON.stringify(stored.payload), /client_secret|source_data|omit-fixture/);
      assert.equal((await reconcile(race.p)).code, 201);
      await race.notify('failed');
      await race.verify();
      assert.equal(
        (await db.payment.findUniqueOrThrow({ where: { id: race.p.id } })).status,
        'PAID',
      );
      console.log(mode, 'duplicate delivery and stale failure passed');
      for (const kind of ['missing', 'noCurrency', 'wrong', 'currency', 'late', 'released']) {
        const f = await scenario();
        if (kind === 'late' || kind === 'released') await expire(f.order);
        if (kind === 'released') await release();
        assert.equal((await f.notify(kind)).code, 201);
        await f.verify(true);
      }
      const failed = await scenario();
      assert.equal((await failed.notify('failed')).code, 201);
      assert.equal(
        (await db.payment.findUniqueOrThrow({ where: { id: failed.p.id } })).status,
        'FAILED',
      );
      assert.deepEqual(await stock(failed.id), [1, 1]);
      assert.equal((await failed.notify()).code, 201);
      await failed.verify();
      const interrupted = await scenario();
      await db.$executeRawUnsafe(
        `CREATE FUNCTION fail_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'QA interruption'; END $$`,
      );
      await db.$executeRawUnsafe(
        `CREATE TRIGGER fail_event BEFORE UPDATE OF "processedAt" ON "PaymentWebhookEvent" FOR EACH ROW EXECUTE FUNCTION fail_event()`,
      );
      assert.equal((await interrupted.notify()).code, 500);
      await db.$executeRawUnsafe('DROP TRIGGER fail_event ON "PaymentWebhookEvent"');
      await db.$executeRawUnsafe('DROP FUNCTION fail_event()');
      assert.deepEqual(await stock(interrupted.id), [1, 1]);
      const stats = (await health()).body;
      assert.equal(stats.unprocessed, 1);
      assert.equal(stats.reviews, 6);
      if (!stripe) {
        // Simulate a receipt normalized by an older deployment before a crash.
        const where = { id: stats.events[0].id };
        const { payload } = await db.paymentWebhookEvent.findUniqueOrThrow({ where });
        payload.event.occurredAt = new Date(Date.now() + 7200000).toISOString();
        await db.paymentWebhookEvent.update({ where, data: { payload } });
      }
      const replay = 'payments/maintenance/events/' + stats.events[0].id + '/replay';
      const replayStarted = Date.now();
      assert.equal((await send(replay, {}, admin)).code, 201);
      const replayEnded = Date.now();
      assert.equal((await send(replay, {}, admin)).body.duplicate, true);
      await interrupted.verify();
      if (!stripe) {
        const { paidAt } = await db.payment.findUniqueOrThrow({ where: { id: interrupted.p.id } });
        assert.ok(paidAt >= replayStarted && paidAt <= replayEnded, 'Replay must use the processing clock');
        console.log('PASS Paymob replay ignores an old receipt with a future timestamp');
      }
      assert.equal((await health()).body.unprocessed, 0);
      console.log(
        'PASS',
        mode,
        'local signed fixtures, 12 concurrent deliveries, 6 reviews, inquiry, rollback and replay',
      );
    } finally {
      if (child.exitCode === null)
        await new Promise((resolve) => {
          child.once('exit', resolve);
          child.kill();
        });
    }
  }
};
