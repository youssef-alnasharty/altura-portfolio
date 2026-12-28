// Disposable cluster and synthetic secrets only. Never reads the development env or database.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), cp = require('node:child_process');
const { randomBytes } = require('node:crypto');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..'), backend = path.join(root, 'backend');
const { PrismaClient } = require('../backend/node_modules/@prisma/client');
const delay = ms => new Promise(r => setTimeout(r, ms));
const random = () => randomBytes(32).toString('hex');
let stage = 'initialization';
async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'altura-portfolio-qa-'));
  const pg = process.env.ALTURA_QA_PG_BIN || path.join(root, 'tools/postgresql/bin');
  const exe = name => path.join(pg, name + (process.platform === 'win32' ? '.exe' : ''));
  const data = path.join(temp, 'postgres'), pw = path.join(temp, 'password');
  const password = random(), proxySecret = random(), cron = random();
  fs.writeFileSync(pw, password);
  const env = { ...process.env, NODE_ENV: 'production', PORTFOLIO_DEMO_ENABLED: 'true', DEMO_LOGIN_ENABLED: 'true',
    DEMO_LOGIN_MODE: 'hosted', PAYMENT_MODE: 'mock', HOST: '127.0.0.1', PORT: '4507',
    DATABASE_URL: `postgresql://altura:${password}@127.0.0.1:5447/altura_demo`,
    JWT_ACCESS_SECRET: random(), JWT_REFRESH_SECRET: random(), COMMERCE_PROXY_SECRET: proxySecret, CRON_SECRET: cron,
    FRONTEND_ORIGIN: 'http://127.0.0.1:3307', SUPPORT_ORIGIN: 'https://altura-demo.example',
    PASSWORD_RESET_ORIGIN: 'https://altura-demo.example', ADMIN_SEED_EMAIL: 'admin@altura.friend.local', ADMIN_SEED_PASSWORD: random(),
    DEMO_PROVISION_EMPTY: 'true', DEFAULT_CURRENCY: 'EGP', DEFAULT_COUNTRY: 'EG', SUPPORT_EMAIL_WORKER_ENABLED: 'false',
    NEXT_PUBLIC_PORTFOLIO_DEMO: 'true', NEXT_PUBLIC_API_URL: '/api/v1', NEXT_TELEMETRY_DISABLED: '1',
    NEXT_PUBLIC_SITE_URL: 'https://altura-portfolio.example', COMMERCE_INTERNAL_API_URL: 'http://127.0.0.1:4507/api/v1' };
  // Prisma can load its generated client's development env path. Empty values
  // deliberately prevent that implicit fallback in this isolated production test.
  for (const key of ['SMTP_PASSWORD','RESEND_API_KEY','STRIPE_SECRET_KEY','PAYMOB_SECRET_KEY']) env[key]='';
  const storefront = process.argv.includes('--storefront');
  // Eight independent browsers share a single local IP. Keep the default in all other suites.
  if (storefront) {
    env.RATE_LIMIT_LOGIN_LIMIT = '8';
    env.RATE_LIMIT_REFRESH_LIMIT = '48'; // Up to six page loads per browser.
  }
  delete env.VERCEL;
  const validation=require('../backend/dist/src/common/config/env.validation').envValidationSchema.validate(env,{allowUnknown:true});
  if(validation.error) { console.error('Configuration validation fields:',validation.error.details.map(d=>d.path.join('.')||'portfolio profile')); throw new Error('QA configuration invalid'); }
  let api, front, db, admin, started = false;
  const native = (name, args) => { const r = cp.spawnSync(exe(name), args, { stdio: 'ignore', windowsHide: true, timeout: 60000 }); if (r.status !== 0) throw new Error('Disposable PostgreSQL command failed'); };
  const redact = value => { let text=String(value); for(const [key,secret] of Object.entries(env)) if(/SECRET|PASSWORD|DATABASE_URL|TOKEN|KEY/.test(key)&&secret) text=text.split(secret).join('[REDACTED]'); return text.replace(/postgres(?:ql)?:\/\/\S+/g,'[DATABASE URL REDACTED]'); };
  const run = args => { const r = cp.spawnSync(process.execPath, args, { cwd: backend, env, encoding: 'utf8', windowsHide: true }); if (r.status !== 0) { console.error(redact(r.stdout+r.stderr).slice(-3000)); throw new Error('QA provisioning failed'); } };
  function spawnApi() { const log = fs.openSync(path.join(temp, 'api.log'), 'a'); const child = cp.spawn(process.execPath, ['dist/src/main.js'], { cwd: backend, env, stdio: ['ignore', log, log], windowsHide: true }); fs.closeSync(log); return child; }
  async function ready(url, child, headers = {}) { for (let i = 0; i < 120; i++) { if (child.exitCode !== null) throw new Error('QA server exited'); try { if ((await fetch(url, { headers })).ok) return; } catch {} await delay(250); } throw new Error('QA readiness timed out'); }
  async function stop(child) { if (!child || child.exitCode !== null) return; await new Promise(resolve => { child.once('exit', resolve); child.kill(); }); }
  const trusted = { 'x-altura-proxy-secret': proxySecret, 'x-altura-visitor': 'a'.repeat(64), 'x-altura-client': 'b'.repeat(64) };
  function visitor() {
    const cookies = new Map(); let token;
    return { get token() { return token; }, set token(t) { token = t; }, async request(p, method = 'GET', body, extra = {}) {
      const response = await fetch('http://127.0.0.1:3307/api/v1' + p, { method, headers: { 'Content-Type': 'application/json', Cookie: [...cookies].map(([k,v]) => `${k}=${v}`).join('; '), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
      for (const c of response.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); cookies.set(kv.slice(0, i), kv.slice(i + 1)); }
      const text = await response.text(); let json; try { json = JSON.parse(text); } catch {}
      if(response.status>=500) console.error('HTTP failure '+method+' '+p+' '+redact(text).slice(0,500));
      return { status: response.status, json, headers: response.headers };
    } };
  }
  try {
    stage = 'isolated PostgreSQL';
    native('initdb', ['-D', data, '-U', 'altura', '--encoding=UTF8', '--locale=C', '--auth=scram-sha-256', '--pwfile=' + pw]);
    native('pg_ctl', ['start', '-D', data, '-l', path.join(temp, 'pg.log'), '-o', "-h 127.0.0.1 -p 5447 -c unix_socket_directories=''", '-w']); started = true;
    admin = new PrismaClient({ datasources: { db: { url: env.DATABASE_URL.replace('/altura_demo','/postgres') } } });
    await admin.$executeRawUnsafe('CREATE DATABASE altura_demo');
    stage = 'fresh migrations and synthetic seed';
    run(['scripts/provision-portfolio-demo.cjs']);
    assert.equal(cp.spawnSync(process.execPath,['scripts/provision-portfolio-demo.cjs'],{cwd:backend,env,stdio:'ignore'}).status,1); // Never reseed or migrate populated data.
    db = new PrismaClient({ datasources: { db: { url: env.DATABASE_URL } } });
    const {DemoQuotaService}=require('../backend/dist/src/common/security/demo-quota.service');
    const limiter=new DemoQuotaService(db);
    const attempts=await Promise.allSettled(Array.from({length:20},()=>limiter.consume('qa-atomic','synthetic',5,86400000)));
    assert.equal(attempts.filter(a=>a.status==='fulfilled').length,5);
    await assert.rejects(()=>new DemoQuotaService(db).consume('qa-atomic','synthetic',5,86400000));
    run(['-e', "const schema=require('./dist/src/common/config/env.validation').envValidationSchema;const r=schema.validate(process.env,{allowUnknown:true});if(r.error){console.log(JSON.stringify({demo:r.value.PORTFOLIO_DEMO_ENABLED,login:r.value.DEMO_LOGIN_ENABLED,mode:r.value.DEMO_LOGIN_MODE,payment:r.value.PAYMENT_MODE,db:new URL(r.value.DATABASE_URL).pathname,real:['SMTP_PASSWORD','RESEND_API_KEY','STRIPE_SECRET_KEY','PAYMOB_SECRET_KEY'].filter(k=>r.value[k])}));process.exit(1)}"]);
    api = spawnApi(); await ready('http://127.0.0.1:4507/api/v1/health', api, trusted);
    const log = fs.openSync(path.join(temp, 'front.log'), 'a');
    front = cp.spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', '3307'], { cwd: root, env, stdio: ['ignore', log, log], windowsHide: true }); fs.closeSync(log);
    await ready('http://127.0.0.1:3307/', front);
    if (storefront) {
      stage = 'storefront browser checks';
      await require('./verify-storefront.cjs')(db);
      return;
    }
    stage = 'proxy, cookies, and isolation';
    assert.equal((await fetch('http://127.0.0.1:4507/api/v1/catalog/products')).status, 401);
    const a = visitor(), b = visitor(), owner = visitor();
    for (const v of [a,b,owner]) assert.equal((await v.request('/auth/demo')).status, 200);
    const products = (await a.request('/catalog/products')).json.items;
    const detail = (await a.request('/catalog/products/' + products[0].slug)).json;
    const variant = detail.colorways[0].variants.find(v => v.inStock);
    const stock = await db.inventory.findUnique({ where: { variantId: variant.id } });
    assert.equal((await a.request('/cart/items','POST',{ variantId: variant.id, quantity: 1 })).status, 201);
    const loginA = await a.request('/auth/demo-login', 'POST', { role: 'CUSTOMER' }); assert.equal(loginA.status, 200); a.token = loginA.json.accessToken;
    assert.equal(loginA.json.refreshToken, undefined); assert.match(loginA.headers.get('set-cookie'), /HttpOnly/i); assert.match(loginA.headers.get('set-cookie'), /Secure/i);
    const loginB = await b.request('/auth/demo-login', 'POST', { role: 'CUSTOMER' }); assert.equal(loginB.status, 200); b.token = loginB.json.accessToken;
    assert.notEqual(loginA.json.user.id, loginB.json.user.id);
    assert.equal((await a.request('/commerce-session/merge', 'POST', {})).status, 201);
    assert.equal((await a.request('/cart')).json.items.length, 1);
    assert.equal((await b.request('/cart')).json.items.length, 0);
    const refreshed = await a.request('/auth/refresh','POST',{}); assert.equal(refreshed.status, 200); a.token = refreshed.json.accessToken;
    stage = 'real checkout, simulated payment, and persistence';
    const methods = (await a.request('/checkout/shipping-methods','POST',{ countryCode: 'EG' })).json;
    const payload = { shippingAddress: { recipientName: 'Private visitor name', line1: 'Private street', city: 'Private city', countryCode: 'EG' }, shippingMethodId: methods.methods[0].id, paymentMethod: 'CARD' };
    assert.equal((await a.request('/checkout/quote','POST',payload)).status, 400); // Quote DTO rejects extra paymentMethod.
    const { paymentMethod, ...quotePayload } = payload;
    const quote = await a.request('/checkout/quote','POST',quotePayload);
    assert.equal(quote.status, 201);
    payload.quoteVersion = quote.json.quoteVersion;
    const placed = await a.request('/checkout/place-order','POST',payload,{ 'Idempotency-Key': 'portfolio-order-' + random() }); assert.equal(placed.status, 201);
    const order = placed.json.order;
    const pay = await a.request('/payments/initialize','POST',{ orderNumber: order.orderNumber, email: order.email },{ 'Idempotency-Key': 'portfolio-pay-' + random() }); assert.equal(pay.status, 201);
    const completed = await a.request(`/payments/mock/${pay.json.payment.id}/complete`,'POST',{ outcome:'paid', email:order.email }); assert.equal(completed.status, 201); assert.equal(completed.json.status, 'PAID');
    assert.equal((await db.inventory.findUnique({ where: { variantId: variant.id } })).quantity, stock.quantity - 1);
    const address = await db.orderAddress.findFirst({ where: { orderId: order.id } }); assert.equal(address.recipientName, 'Demo Runner'); assert.equal(address.line1, '1 Demo Street');
    assert.equal((await b.request('/orders/' + order.orderNumber)).status, 404);
    assert.equal((await b.request('/orders/guest/lookup','POST',{orderNumber:order.orderNumber,email:order.email})).status,403);
    const adminLogin = await owner.request('/auth/demo-login','POST',{role:'ADMIN'}); assert.equal(adminLogin.status,200); owner.token=adminLogin.json.accessToken;
    assert.equal((await owner.request('/admin/dashboard')).status,200);
    for (const [p,m,body] of [['/admin/catalog/products','POST',{}],['/admin/customers/'+loginA.json.user.id+'/role','PATCH',{role:'ADMIN'}],['/admin/shipping/zones','POST',{}]]) assert.equal((await owner.request(p,m,body)).status,403);
    assert.equal((await owner.request('/users/me','PATCH',{firstName:'Changed'})).status,403);
    const email = await a.request('/auth/forgot-password','POST',{email:'private@example.com'}); assert.equal(email.json.simulated,true); assert.ok(!JSON.stringify(email.json).includes('token='));
    const newsletter = await a.request('/newsletter/subscribe','POST',{email:'private@example.com'}); assert.equal(newsletter.json.simulated,true); assert.equal(await db.newsletterSubscriber.count(),0);
    const support = await a.request('/support','POST',{name:'Private',email:'private@example.com',subject:'Private',message:'Private text never stored',submissionKey:random()}); assert.equal(support.status,201); assert.equal(await db.supportEmailDelivery.count(),0);
    assert.equal((await a.request('/auth/register','POST',{})).status,403);
    assert.equal((await a.request('/payments/webhooks/stripe','POST',{})).status,403);
    assert.equal((await a.request('/portfolio/maintenance')).status,401);
    stage='restart persistence'; await stop(api); api=spawnApi(); await ready('http://127.0.0.1:4507/api/v1/health',api,trusted);
    assert.equal((await a.request('/orders/'+order.orderNumber)).status,200);
    stage='fresh browser storefront, customer checkout, admin, and mobile';
    const {chromium,expect}=require('@playwright/test');
    const browser=await chromium.launch({headless:true});
    try {
      const context=await browser.newContext({viewport:{width:1440,height:1000}});
      const page=await context.newPage(), errors=[]; page.on('pageerror',e=>errors.push(e.message));
      await page.goto('http://127.0.0.1:3307/');
      await expect(page.locator('.pb-row-hero__title').first()).toBeVisible();
      await page.getByRole('button',{name:'Search',exact:true}).click();
      await page.getByRole('textbox',{name:'Search by keyword'}).fill('Meridian');
      await expect(page.getByRole('dialog',{name:'Search products'}).getByRole('link',{name:/Meridian T-Shirt/})).toBeVisible();
      await page.keyboard.press('Escape');
      await page.goto('http://127.0.0.1:3307/account/login');
      // /account/login is the starting URL. Navigating away during sign-in
      // can trigger a second auto-login at checkout and exhaust the shared quota.
      const buyerSession=page.waitForResponse(r=>r.url().endsWith('/auth/demo-login'));
      await page.getByRole('button',{name:'Customer demo',exact:true}).click();
      assert.equal((await buyerSession).status(),200);
      await page.waitForURL(url=>url.pathname==='/account');
      await page.goto('http://127.0.0.1:3307/products/trail-cap');
      await expect(page.getByRole('button',{name:'Add to cart',exact:true}).first()).toBeEnabled({timeout:20000});
      await page.getByRole('button',{name:'Add to cart',exact:true}).first().click();
      await expect(page.getByRole('dialog',{name:'Shopping cart'})).toBeVisible();
      stage='shipping methods pending';
      let releaseMethods;
      const methodsReady = new Promise(resolve => { releaseMethods = resolve; });
      const methodsRoute = async route => {
        await methodsReady;
        await route.continue();
      };
      await page.route('**/checkout/shipping-methods', methodsRoute);
      try {
        await page.getByRole('link',{name:'Checkout',exact:true}).click();
        const shipping = page.getByRole('region', { name: 'Shipping method', exact: true });
        await expect(shipping.getByRole('status')).toHaveText('Loading shipping methods…');
        await expect(shipping.getByRole('alert')).toHaveCount(0);
        await expect(page.getByRole('button',{name:'Simulate payment',exact:true})).toBeDisabled();
      } finally {
        releaseMethods();
      }
      await expect(page.getByRole('region',{name:'Shipping method',exact:true}).getByRole('radio').first()).toBeVisible();
      await page.unroute('**/checkout/shipping-methods', methodsRoute);
      console.log('PASS delayed shipping methods show loading before options, with payment disabled');
      await expect(page.getByPlaceholder('Card number')).toHaveAttribute('readonly','');
      const submit=page.getByRole('button',{name:'Simulate payment',exact:true});
      await expect(submit).toBeEnabled({timeout:20000});
      stage='browser quote changed between approval and placement';
      const oldTotal=await page.locator('.bchk-total').innerText();
      const priorOrders=await db.order.count();
      const submitted=[];
      page.on('request', req => {
        if(req.url().endsWith('/checkout/place-order')) submitted.push(req.headers()['idempotency-key']);
      });
      await page.route('**/checkout/place-order',async route=>{
        await db.productVariant.updateMany({
          where:{product:{slug:'trail-cap'}},data:{price:{increment:5}}
        });
        await route.continue();
      },{times:1});
      const changed=page.waitForResponse(r=>r.url().endsWith('/checkout/place-order'));
      await submit.click();
      assert.equal((await changed).status(),409);
      await expect(page.getByText(/Your quote changed or expired/)).toBeVisible();
      await expect(submit).toBeEnabled();
      assert.notEqual(await page.locator('.bchk-total').innerText(),oldTotal);
      assert.equal(await db.order.count(),priorOrders);
      stage='browser checkout after renewed consent';
      await submit.click();
      await page.waitForURL(/order-confirmation/, {timeout:30000});
      assert.equal(submitted.length,2);
      assert.ok(submitted[0] && submitted[1] && submitted[0]!==submitted[1]);
      await expect(page.getByText('Thank you for your order.',{exact:true})).toBeVisible();
      await page.goto('http://127.0.0.1:3307/account/orders');
      await expect(page.getByText(/ALT-\d{6}-/).first()).toBeVisible();
      const browserOrder=(await page.getByText(/ALT-\d{6}-/).first().textContent()).match(/ALT-\d{6}-[A-F0-9]+/)[0];
      await page.goto('http://127.0.0.1:3307/track-order');
      await page.locator('input[name="orderNumber"]').fill(browserOrder);
      await page.getByRole('button',{name:'Track order →',exact:true}).click();
      await expect(page.getByRole('heading',{name:'Order details',exact:true})).toBeVisible();
      for(const width of [390,768,1440]) {
        await page.setViewportSize({width,height:900});
        for(const route of ['/','/collections/shopall','/products/meridian-tee']) {
          await page.goto('http://127.0.0.1:3307'+route); await page.waitForTimeout(400);
          await page.locator('img').evaluateAll(images=>images.forEach(image=>image.loading='eager'));
          assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)<=1,route+' overflow');
          await expect.poll(()=>page.locator('img:visible').evaluateAll(images=>images.filter(i=>!i.complete||!i.naturalWidth).map(i=>i.src)),{timeout:15000}).toEqual([]);
          if(width===390||width===1440){const out=path.join(root,'test-results/portfolio-demo');fs.mkdirSync(out,{recursive:true});await page.screenshot({path:path.join(out,route.replace(/[^a-z0-9]/gi,'_')+'-'+width+'.png'),fullPage:false});}
        }
      }
      assert.deepEqual(errors,[]);
      stage='admin demo login and navigation';
      const adminContext=await browser.newContext(); const adminPage=await adminContext.newPage();
      await adminPage.goto('http://127.0.0.1:3307/account/login?next=%2Fadmin');
      const adminSession=adminPage.waitForResponse(r=>r.url().endsWith('/auth/demo-login'));
      await adminPage.getByRole('button',{name:'Admin demo',exact:true}).click();
      assert.equal((await adminSession).status(),200);
      await adminPage.waitForURL(/\/admin$/); await expect(adminPage.getByRole('note')).toContainText('Read-only portfolio');
      for(const route of ['/admin/products','/admin/inventory','/admin/orders','/admin/customers']) {
        await adminPage.locator('nav a[href="'+route+'"]').click(); await adminPage.waitForURL('**'+route); await expect(adminPage.locator('.admin-main')).toBeVisible();
        await expect(adminPage.getByText(/Unable to load|Internal server error/)).toHaveCount(0);
      }
      await adminContext.close(); await context.close();
    } finally {await browser.close();}
    stage='database-independent browsing and media'; await stop(api);
    for(const p of ['/','/products/meridian-tee','/collections/shopall','/search?q=tee','/sitemap.xml']) { const t=Date.now(),r=await fetch('http://127.0.0.1:3307'+p); assert.equal(r.status,200); await r.arrayBuffer(); assert.ok(Date.now()-t<2500); }
    for(const p of ['/video/altura-hero-home.mp4','/video/altura-about.mp4']) assert.equal((await fetch('http://127.0.0.1:3307'+p,{headers:{Range:'bytes=0-1023'}})).status,206);
    api=spawnApi(); await ready('http://127.0.0.1:4507/api/v1/health',api,trusted);
    stage='retention and inventory restoration';
    await db.user.update({where:{id:loginA.json.user.id},data:{demoExpiresAt:new Date(0)}});
    assert.equal((await a.request('/orders')).status,401);
    const cleanup=await fetch('http://127.0.0.1:4507/api/v1/portfolio/maintenance',{headers:{Authorization:'Bearer '+cron}}); assert.equal(cleanup.status,200);
    assert.equal(await db.user.count({where:{id:loginA.json.user.id}}),0);
    assert.equal(await db.order.count({where:{id:order.id}}),0);
    assert.equal((await db.inventory.findUnique({where:{variantId:variant.id}})).quantity,stock.quantity);
    console.log('PASS: empty-database-only provisioning; production cookies/proxy; isolated customers; guest cart merge; real checkout and mock payment; inventory; server admin restrictions; email simulation; restart persistence; fresh-browser customer/admin flows; images/mobile layouts; browsing without backend; video ranges; cleanup and stock restoration.');
  } catch(error) {
    console.error('FAIL: portfolio QA at '+stage+'. '+(error.code==='ERR_ASSERTION'?`Expected ${error.expected}; received ${error.actual}.`:redact(error.message)));
    for(const name of ['api.log','front.log']) if(fs.existsSync(path.join(temp,name))) console.error(redact(fs.readFileSync(path.join(temp,name),'utf8')).slice(-3000));
    // Do not print process logs or secrets. Keep only generic stage failures in output.
    process.exitCode=1;
  } finally {
    await stop(front); await stop(api); await db?.$disconnect(); await admin?.$disconnect();
    if(started)native('pg_ctl',['stop','-D',data,'-m','fast','-w']);
    // Resolve and verify the disposable target before any recursive deletion on Windows.
    const target=path.resolve(temp); if(target.startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(target).startsWith('altura-portfolio-qa-'))fs.rmSync(target,{recursive:true,force:true});
  }
}
main().catch(()=>{console.error('Portfolio QA cleanup or initialization failed.');process.exitCode=1;});
