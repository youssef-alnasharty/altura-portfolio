// Run via qa:catalog:bench. Both API processes share the disposable checkout database.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

async function expandCatalog(db) {
  await db.$executeRaw`
    INSERT INTO "Product"(id,slug,name,description,status,"basePrice",position,"updatedAt")
    SELECT 'qa'||n,'fixture-'||n,'Test '||n,'Test','ACTIVE',82,100+n,NOW()
    FROM generate_series(10,1000) n`;
  await db.$executeRaw`
    INSERT INTO "ProductVariant"(id,"productId",sku,"colorName",size,price,"updatedAt")
    SELECT 'v'||n,'qa'||n,'S'||n,'Bone','M',82,NOW() FROM generate_series(10,1000) n`;
  await db.$executeRaw`
    INSERT INTO "Inventory"(id,"variantId",quantity,"updatedAt")
    SELECT 'i'||n,'v'||n,12,NOW() FROM generate_series(10,1000) n`;
  await db.$executeRaw`ANALYZE "Product"`;
  await db.$executeRaw`ANALYZE "ProductVariant"`;
  await db.$executeRaw`ANALYZE "Inventory"`;
}

async function sample({ n, round, kind, api, first, log }) {
  const url = api + 'catalog/products?limit=5&inStock=true';
  async function run() {
    const start = performance.now();
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
    const data = await response.json();
    const ms = performance.now() - start;
    assert.equal(response.status, 200);
    assert.deepEqual(
      data.items.map((item) => item.slug),
      first,
    );
    assert.equal(data.total, n);
    return +ms.toFixed(3);
  }
  for (let i = 0; i < 10; i++) await run();
  const offset = fs.statSync(log).size;
  const raw = [];
  for (let i = 0; i < 100; i++) raw.push(await run());
  const recorded = fs.readFileSync(log).subarray(offset).toString();
  const selects =
    (recorded.match(/execute [^:]*: SELECT [^\n]*/g) || []).filter(
      (line) => !line.includes('SupportEmailDelivery'),
    ).length / raw.length;
  assert.ok(selects >= 1, 'No SELECTs found in the private PostgreSQL log');
  const sorted = [...raw].sort((a, b) => a - b);
  const result = { n, round, kind, p50: sorted[49], p95: sorted[94], selects };
  console.error(JSON.stringify(result));
  return { ...result, raw };
}

module.exports = async function benchmark({ db, env, tmp, base }) {
  const dist = process.env.ALTURA_QA_BASELINE_DIST;
  assert.ok(
    dist && path.isAbsolute(dist),
    'Set ALTURA_QA_BASELINE_DIST to the trusted baseline build',
  );
  const main = path.join(dist, 'src/main.js');
  assert.ok(fs.existsSync(main), 'Baseline API build missing');
  assert.notEqual(
    fs.realpathSync(main),
    fs.realpathSync(path.resolve(__dirname, '../backend/dist/src/main.js')),
  );
  const before = 'http://127.0.0.1:4599/api/v1/';
  const previous = spawn(process.execPath, [main], {
    cwd: tmp,
    env: { ...env, PORT: '4599' },
    stdio: 'ignore',
  });
  try {
    let ready = false;
    for (let i = 0; i < 100 && previous.exitCode === null; i++) {
      ready = await fetch(before + 'health', {
        redirect: 'error',
        signal: AbortSignal.timeout(1000),
      })
        .then((r) => r.ok)
        .catch(() => false);
      if (ready) break;
      await wait(200);
    }
    assert.ok(ready && previous.exitCode === null, 'Baseline did not start');
    const log = path.join(tmp, 'pg.log');
    const results = [];
    for (const n of [9, 1000]) {
      if (n === 1000) await expandCatalog(db);
      const rows = await db.product.findMany({
        where: { status: 'ACTIVE' },
        orderBy: [{ featured: 'desc' }, { position: 'asc' }, { name: 'asc' }, { id: 'asc' }],
        take: 5,
        select: { slug: true },
      });
      const first = rows.map((p) => p.slug);
      for (const round of [1, 2, 3]) {
        const order = round === 2 ? ['after', 'before'] : ['before', 'after'];
        for (const kind of order) {
          const api = kind === 'before' ? before : base;
          results.push(await sample({ n, round, kind, api, first, log }));
          assert.equal(previous.exitCode, null);
        }
      }
    }
    // Only timings, sample dimensions and SELECT counts go to stdout.
    console.log(JSON.stringify(results));
  } finally {
    if (previous.exitCode === null)
      await new Promise((resolve) => {
        previous.once('exit', resolve);
        previous.kill();
      });
  }
};
