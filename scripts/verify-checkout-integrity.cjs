// Test against a private cluster. Never accept a target API or database URL.
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { PrismaClient } = require('../backend/node_modules/@prisma/client');

const backend = path.resolve(__dirname, '../backend');
const secret = () => randomBytes(32).toString('hex');
const pgBin = process.env.ALTURA_QA_PG_BIN || path.resolve(backend, '../tools/postgresql/bin');
const benchmark = process.argv.includes('--catalog-benchmark');
const pgPort = 5458;
const apiPort = 4598;
const base = 'http://127.0.0.1:' + apiPort + '/api/v1/';

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'altura-checkout-'));
  const data = path.join(tmp, 'db');
  const pw = path.join(tmp, 'pw');
  const password = secret();
  fs.writeFileSync(pw, password, { mode: 0o600 });
  const url = 'postgresql://qa:' + password + '@127.0.0.1:' + pgPort + '/altura_sandbox?connection_limit=12';
  const env = {
    PATH: process.env.PATH,
    HOME: tmp,
    NODE_ENV: 'test',
    PORT: String(apiPort),
    DATABASE_URL: url,
    HOST: '127.0.0.1',
    API_PREFIX: 'api/v1',
    DEFAULT_COUNTRY: 'EG',
    DEFAULT_CURRENCY: 'EGP',
    PAYMENT_MODE: 'mock',
    JWT_ACCESS_SECRET: secret(),
    JWT_REFRESH_SECRET: secret(),
    ADMIN_SEED_EMAIL: 'admin@example.test',
    ADMIN_SEED_PASSWORD: secret(),
    CUSTOMER_SEED_EMAIL: 'buyer@example.test',
    CUSTOMER_SEED_PASSWORD: secret(),
    SUPPORT_EMAIL_WORKER_ENABLED: 'false',
    PORTFOLIO_DEMO_ENABLED: 'false',
    PRISMA_HIDE_UPDATE_MESSAGE: '1',
  };
  function run(exe, args) {
    const res = cp.spawnSync(exe, args, { cwd: backend, env, stdio: 'ignore' });
    if (res.status !== 0) throw Error('Failed: ' + path.basename(exe) + ' ' + args[0]);
  }
  const pg = (name, ...args) =>
    run(path.join(pgBin, name + (process.platform === 'win32' ? '.exe' : '')), args);
  let started = false,
    api;
  const db = new PrismaClient({ datasources: { db: { url } } });
  try {
    pg(
      'initdb',
      '-D',
      data,
      '--locale=C',
      '--encoding=UTF8',
      '-U',
      'qa',
      '--auth=scram-sha-256',
      '--pwfile=' + pw,
    );
    pg(
      'pg_ctl',
      'start',
      '-w',
      '-D',
      data,
      '-l',
      path.join(tmp, 'pg.log'),
      '-o',
      '-h 127.0.0.1 -p ' + pgPort + " -c unix_socket_directories='' -c log_parameter_max_length=0" +
        (benchmark ? ' -c log_min_duration_statement=0' : ''),
    );
    started = true;
    const cluster = new PrismaClient({ datasources: { db: { url: url.replace('/altura_sandbox?', '/postgres?') } } });
    try {
      await cluster.$executeRawUnsafe('CREATE DATABASE altura_sandbox');
    } finally {
      await cluster.$disconnect();
    }
    run(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy']);
    run(process.execPath, ['dist/prisma/seed.js']);
    // No project .env loading by the API.
    const counter = path.join(tmp, 'retries');
    fs.writeFileSync(counter, '');
    const retryCount = () => fs.statSync(counter).size;
    const observer = path.join(__dirname, 'observe-checkout-retries.cjs');
    api = cp.spawn(process.execPath, ['--require', observer, path.join(backend, 'dist/src/main.js')], {
      cwd: tmp,
      env,
      stdio: 'ignore',
    });
    for (let i = 0; i < 100; i++) {
      if (api.exitCode !== null) throw Error('API failed to start');
      if (
        await fetch(base + 'health')
          .then((r) => r.ok)
          .catch(() => false)
      )
        break;
      await wait(200);
    }
    // Prove this listener uses the private credentials before sending any writes.
    const login = await request('auth/login', {
      email: env.ADMIN_SEED_EMAIL,
      password: env.ADMIN_SEED_PASSWORD,
    });
    assert.equal(login.status, 200);
    assert.equal(api.exitCode, null);
    if (benchmark) {
      await require('./benchmark-catalog.cjs')({ db, env, tmp, base });
      return;
    }
    await verify(db, { Authorization: 'Bearer ' + login.body.accessToken }, env, retryCount, tmp);
  } finally {
    if (api && api.exitCode === null)
      await new Promise((resolve) => {
        api.once('exit', resolve);
        api.kill();
      });
    await db.$disconnect();
    if (started) pg('pg_ctl', 'stop', '-D', data, '-m', 'fast', '-w');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function request(route, body, headers = {}, key) {
  const res = await fetch(base + route, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(45000),
    headers: {
      'Content-Type': 'application/json',
      ...headers,
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    body: await res.json(),
    cookie: res.headers.get('set-cookie')?.split(';')[0],
  };
}

async function verify(db, admin, env, retryCount, tmp) {
  const healthRoute = 'orders/maintenance/reservations';
  const health = async () => {
    const r = await request(healthRoute, undefined, admin);
    assert.equal(r.status, 200);
    return r.body;
  };
  assert.equal((await request(healthRoute)).status, 401);
  assert.deepEqual(await health(), { openReservations: 0, oldestOverdueMs: 0 });
  const variants = await db.productVariant.findMany({
    where: { active: true, product: { status: 'ACTIVE' } },
    orderBy: { sku: 'asc' },
  });
  const shippingMethodId = (await db.shippingMethod.findFirstOrThrow({ where: { code: 'standard' } }))
    .id;
  const stock = async (variantId) => {
    const { quantity, reservedQuantity } = await db.inventory.findUniqueOrThrow({
      where: { variantId },
    });
    return [quantity, reservedQuantity];
  };
  const setStock = (variantId, quantity) =>
    db.inventory.update({ where: { variantId }, data: { quantity } });
  async function guest(id, quantity = 1) {
    const r = await request('cart/items', { variantId: id, quantity });
    assert.equal(r.status, 201);
    assert.ok(r.cookie);
    return {
      headers: { Cookie: r.cookie },
      key: randomUUID(),
      payload: {
        email: randomUUID() + '@example.test',
        shippingAddress: { recipientName: 'QA', line1: 'Fixture', city: 'Cairo', countryCode: 'EG' },
        shippingMethodId,
      },
    };
  }
  async function quote(g) {
    const r = await request('checkout/quote', g.payload, g.headers);
    assert.equal(r.status, 201);
    assert.ok(r.body.quoteVersion);
    g.version = r.body.quoteVersion;
    return r.body;
  }
  const place = (g, extra = {}, key = g.key) =>
    request(
      'checkout/place-order',
      {
        ...g.payload,
        quoteVersion: g.version,
        paymentMethod: g.method,
        ...extra,
      },
      g.headers,
      key,
    );
  const count = (g) => db.order.count({ where: { idempotencyKey: g.key } });

  for (const method of ['CARD', 'CASH_ON_DELIVERY']) {
    for (let round = 1; round <= 3; round++) {
      const { id } = variants.shift();
      await setStock(id, 10);
      const clients = [];
      for (let i = 0; i < 10; i++)
        clients.push(
          ...(await Promise.all(
            Array.from({ length: 10 }, async () => {
              const g = await guest(id);
              await quote(g);
              return { ...g, method };
            }),
          )),
        );
      assert.equal(new Set(clients.map((g) => g.headers.Cookie)).size, 100);
      const keys = clients.map((g) => g.key);
      assert.equal(new Set(keys).size, 100);
      const previousRetries = retryCount();
      const results = await Promise.all(clients.map(async (g) => {
        const start = performance.now();
        const result = await place(g);
        return { ...result, ms: performance.now() - start };
      }));
      const retries = retryCount() - previousRetries;
      const times = results.map((r) => r.ms).sort((a, b) => a - b);
      const percentile = (p) => Math.round(times[Math.ceil(p * times.length) - 1]);
      const accepted = results.filter((r) => r.status === 201);
      const unavailable = results.filter(
        (r) => r.status === 409 && r.body.code === 'INSUFFICIENT_STOCK',
      );
      const orders = await db.order.findMany({
        where: { idempotencyKey: { in: keys } },
        include: { items: true },
      });
      const movements = await db.inventoryMovement.findMany({ where: { variantId: id } });
      const balance = await stock(id);
      console.log({
        method,
        round,
        accepted: accepted.length,
        stockConflicts: unavailable.length,
        serverErrors: results.filter((r) => r.status >= 500).length,
        orders: orders.length,
        orderedUnits: orders.flatMap((o) => o.items).reduce((n, i) => n + i.quantity, 0),
        transactionRetries: retries,
        p50Ms: percentile(0.5),
        p95Ms: percentile(0.95),
        balance,
      });
      assert.equal(accepted.length, 10);
      assert.equal(unavailable.length, 90);
      assert.equal(orders.length, 10);
      assert.equal(new Set(orders.map((o) => o.sourceCartId)).size, 10);
      assert.deepEqual(
        accepted.map((r) => r.body.order.orderNumber).sort(),
        orders.map((o) => o.orderNumber).sort(),
      );
      assert.ok(
        orders.every(
          (o) => o.items.length === 1 && o.items[0].variantId === id && o.items[0].quantity === 1,
        ),
      );
      assert.deepEqual(balance, method === 'CARD' ? [10, 10] : [0, 0]);
      assert.equal(movements.length, method === 'CARD' ? 0 : 10);
      assert.ok(movements.every((m) => m.quantity === -1 && m.reason === 'PURCHASE'));
      assert.equal(new Set(movements.map((m) => m.referenceId)).size, movements.length);
    }
    const { id } = variants.shift();
    await setStock(id, 10);
    const g = await guest(id);
    g.method = method;
    await quote(g);
    const responses = await Promise.all(Array.from({ length: 15 }, () => place(g)));
    assert.ok(responses.every((r) => r.status === 201));
    assert.equal(responses.filter((r) => r.body.idempotentReplay === true).length, 14);
    assert.equal(new Set(responses.map((r) => r.body.order.orderNumber)).size, 1);
    assert.equal(await count(g), 1);
    assert.equal((await place(g)).body.idempotentReplay, true);
    assert.equal((await place(g, { customerNote: 'changed' })).status, 409);
    const stranger = await guest(variants[0].id);
    assert.equal((await place({ ...g, headers: stranger.headers })).status, 409);
    assert.deepEqual(await stock(id), method === 'CARD' ? [10, 1] : [9, 0]);
    console.log(method, '15 matching responses, one order, one inventory effect');
  }

  const line = variants.shift();
  const cart = await guest(line.id);
  const add = (g, variantId, quantity = 1) => request('cart/items', { variantId, quantity }, g.headers);
  const increments = await Promise.all(Array.from({ length: 5 }, () => add(cart, line.id)));
  assert.ok(increments.every((r) => r.status === 201));
  const contents = (g) => request('cart', undefined, g.headers).then((r) => r.body);
  assert.equal((await contents(cart)).itemCount, 6);
  await setStock(line.id, 7);
  const race = await Promise.all([add(cart, line.id), add(cart, line.id)]);
  assert.deepEqual(race.map((r) => r.status).sort(), [201, 409]);
  assert.equal((await contents(cart)).itemCount, 7);
  await quote(cart);
  const keys = [randomUUID(), randomUUID()];
  const double = await Promise.all(keys.map((key) => place(cart, {}, key)));
  assert.equal(double.filter((r) => r.status === 201).length, 1);
  assert.ok(double.every((r) => [201, 400, 409].includes(r.status)));
  assert.deepEqual(await stock(line.id), [7, 7]);
  assert.equal(await db.order.count({ where: { idempotencyKey: { in: keys } } }), 1);

  const a = variants.shift().id,
    b = variants.shift().id;
  const g = await guest(a);
  await add(g, b, 2);
  const before = await quote(g);
  const initial = await Promise.all([stock(a), stock(b)]);
  assert.equal((await place(g, { grandTotal: 1 })).status, 400);
  assert.equal((await place(g, { quoteVersion: undefined })).status, 409);
  assert.equal(
    (await place(g, { quoteVersion: '1000000000000.' + g.version.split('.')[1] })).status,
    409,
  );
  // The non-transactional sequence proves the injected failure was reached after both writes.
  await db.$executeRawUnsafe('CREATE SEQUENCE qa_fault');
  await db.$executeRawUnsafe(`CREATE FUNCTION fail_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW."customerNote"='test-rollback' THEN
        IF (SELECT count(*) FROM "Inventory" WHERE "variantId" IN
          (SELECT "variantId" FROM "CartItem" WHERE "cartId"=NEW."sourceCartId")
          AND "reservedQuantity">0) = 2 THEN
          PERFORM nextval('qa_fault');
        END IF;
        RAISE EXCEPTION 'synthetic fault';
      END IF;
      RETURN NEW;
    END $$`);
  await db.$executeRawUnsafe(
    'CREATE TRIGGER qa_fail BEFORE INSERT ON "Order" FOR EACH ROW EXECUTE FUNCTION fail_insert()',
  );
  try {
    assert.equal((await place(g, { customerNote: 'test-rollback' })).status, 500);
    assert.equal((await db.$queryRawUnsafe('SELECT is_called FROM qa_fault'))[0].is_called, true);
  } finally {
    await db.$executeRawUnsafe('DROP TRIGGER qa_fail ON "Order"');
  }
  assert.equal(await count(g), 0);
  assert.deepEqual(await Promise.all([stock(a), stock(b)]), initial);
  assert.equal((await contents(g)).itemCount, 3);
  g.method = 'CASH_ON_DELIVERY';
  await db.productVariant.update({ where: { id: a }, data: { price: { increment: 5 } } });
  const stale = await place(g);
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'QUOTE_CHANGED');
  assert.equal(await count(g), 0);
  assert.deepEqual(await Promise.all([stock(a), stock(b)]), initial);
  const updated = await quote(g);
  assert.equal(updated.totals.grandTotal, before.totals.grandTotal + 5);
  const consent = await place(g, {}, randomUUID());
  assert.equal(consent.status, 201);
  assert.equal(consent.body.order.totals.grandTotal, updated.totals.grandTotal);
  console.log('Cart increments, double submit, rollback and COD consent passed');

  const login = await request('auth/login', {
    email: env.CUSTOMER_SEED_EMAIL,
    password: env.CUSTOMER_SEED_PASSWORD,
  });
  assert.equal(login.status, 200);
  const buyer = { Authorization: 'Bearer ' + login.body.accessToken };
  assert.equal((await request(healthRoute, undefined, buyer)).status, 403);
  const v = variants.shift().id;
  const merge = await guest(v, 2);
  assert.equal((await add({ headers: buyer }, v)).status, 201);
  for (let i = 0; i < 2; i++) {
    assert.equal(
      (await request('commerce-session/merge', {}, { ...buyer, ...merge.headers })).status,
      201,
    );
    const merged = await contents({ headers: buyer });
    assert.equal(merged.items.length, 1);
    assert.equal(merged.itemCount, 3);
  }
  const person = {
    ...merge,
    headers: buyer,
    payload: { ...merge.payload, email: env.CUSTOMER_SEED_EMAIL },
  };
  await quote(person);
  const placed = await place(person);
  assert.equal(placed.status, 201);
  const orderNumber = placed.body.order.orderNumber;
  assert.equal((await request('orders/' + orderNumber, undefined, buyer)).status, 200);
  assert.equal((await request('orders/' + orderNumber)).status, 401);
  assert.equal(
    (await request('orders/guest/lookup', { orderNumber, email: env.CUSTOMER_SEED_EMAIL })).status,
    404,
  );
  assert.equal((await request('admin/dashboard', undefined, buyer)).status, 403);
  assert.equal((await request('admin/dashboard', undefined, admin)).status, 200);
  const release = () => request('orders/maintenance/release-expired', {}, admin);
  const expire = (order) =>
    db.order.update({
      where: { id: order.id },
      data: { reservationExpiresAt: new Date(Date.now() - 60000) },
    });
  for (const outcome of ['paid', 'cancelled', 'failed']) {
    const id = variants.shift().id;
    await setStock(id, 1);
    const customer = await guest(id);
    await quote(customer);
    const order = (await place(customer)).body.order;
    assert.deepEqual(await stock(id), [1, 1]);
    const { email } = customer.payload;
    assert.equal(
      (await request('orders/guest/lookup', { orderNumber: order.orderNumber, email })).status,
      201,
    );
    const pay = await request(
      'payments/initialize',
      { orderNumber: order.orderNumber, email },
      customer.headers,
      randomUUID(),
    );
    assert.equal(pay.status, 201);
    const complete = () =>
      request(
        'payments/mock/' + pay.body.payment.id + '/complete',
        { outcome, email },
        customer.headers,
      );
    assert.equal((await complete()).status, 201);
    if (outcome === 'cancelled') assert.equal((await complete()).status, 201);
    if (outcome === 'failed') {
      assert.deepEqual(await stock(id), [1, 1]);
      await expire(order);
      const overdue = await health();
      assert.ok(overdue.oldestOverdueMs >= 60000);
      const sweep = await Promise.all([release(), release()]);
      assert.deepEqual(await health(), {
        openReservations: overdue.openReservations - 1,
        oldestOverdueMs: 0,
      });
      console.log('Reservation health before and after cleanup', overdue, await health());
      assert.deepEqual(sweep.map((r) => r.body.released).sort(), [0, 1]);
      assert.equal((await release()).body.released, 0);
    }
    assert.deepEqual(await stock(id), outcome === 'paid' ? [0, 0] : [1, 0]);
    assert.equal(
      await db.inventoryMovement.count({ where: { referenceId: order.id } }),
      outcome === 'paid' ? 1 : 0,
    );
  }
  // A capture racing a release must end in review with no inventory movement.
  for (const timing of ['before-sweep', 'after-sweep', 'race']) {
    const id = variants.shift().id;
    await setStock(id, 1);
    const buyer = await guest(id);
    await quote(buyer);
    const order = (await place(buyer)).body.order;
    const { email } = buyer.payload;
    const pay = await request(
      'payments/initialize',
      { orderNumber: order.orderNumber, email },
      buyer.headers,
      randomUUID(),
    );
    assert.equal(pay.status, 201);
    const capture = () =>
      request(
        'payments/mock/' + pay.body.payment.id + '/complete',
        { outcome: 'paid', email },
        buyer.headers,
      );
    await expire(order);
    if (timing === 'after-sweep') assert.equal((await release()).body.released, 1);
    const [reply, sweep] = await Promise.all([capture(), timing === 'race' ? release() : null]);
    assert.equal(reply.status, 201);
    if (sweep) assert.equal(sweep.status, 201);
    const saved = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(saved.status, 'PAYMENT_REVIEW');
    assert.ok(saved.inventoryReleasedAt);
    assert.deepEqual(await stock(id), [1, 0]);
    assert.equal(await db.inventoryMovement.count({ where: { referenceId: order.id } }), 0);
    assert.equal((await release()).body.released, 0);
  }
  const first = variants.shift().id,
    second = variants.shift().id;
  const left = await guest(first),
    right = await guest(second);
  await add(left, second);
  await add(right, first);
  await Promise.all([quote(left), quote(right)]);
  const paired = await Promise.all([place(left), place(right)]);
  assert.deepEqual(
    paired.map((r) => r.status),
    [201, 201],
  );
  for (const id of [first, second]) assert.equal((await stock(id))[1], 2);
  console.log(
    'Late success before, after and during release: review without a sale. Opposite SKU order passed.',
  );
  const last = variants.shift().id;
  await setStock(last, 1);
  const hold = await guest(last);
  await quote(hold);
  const pending = (await place(hold)).body.order;
  await expire(pending);
  const next = await guest(last);
  assert.deepEqual(await stock(last), [1, 0]);
  await quote(next);
  assert.equal((await place(next)).status, 201);
  assert.deepEqual(await stock(last), [1, 1]);
  await assert.rejects(setStock(last, 0), /Inventory_reserved_within_quantity|23514/);
  await require('./verify-provider-events.cjs')({
    db, env, tmp, admin, buyer, stock, expire, release,
    makeOrder: async (signedIn = false) => {
      const id = variants.shift().id;
      await setStock(id, 1);
      // One customer order per adapter uses a fixed subtotal and the seeded shipping method.
      if (signedIn) {
        await db.productVariant.update({ where: { id }, data: { price: 82 } });
        assert.equal((await add({ headers: buyer }, id)).status, 201);
      }
      const g = signedIn ? { ...person, key: randomUUID() } : await guest(id);
      await quote(g);
      const placed = await place(g);
      assert.equal(placed.status, 201);
      return { id, order: placed.body.order, email: g.payload.email };
    },
  });
  await require('./verify-catalog.cjs')(db, request, admin);
  console.log('PASS: checkout, replay, stock, ownership, mock payment and expiry');
}

main().catch((error) => {
  // Never print request bodies, connection strings or process environments.
  console.error(error instanceof assert.AssertionError ? error.message : error.name);
  console.error(
    error.stack
      ?.split('\n')
      .filter((l) => l.includes('verify-checkout-integrity.cjs') || l.includes('benchmark-catalog.cjs') || l.includes('verify-provider-events.cjs'))
      .join('\n'),
  );
  process.exitCode = 1;
});
