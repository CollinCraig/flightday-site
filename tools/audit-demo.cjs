/* Post-deploy request audit of the live static demo house at /demo/ (FE-S3). Run it on the build PC, one browser:
 *
 *   NODE_PATH=<deps>/node_modules node tools/audit-demo.cjs https://flightday.app <out-dir>
 *
 * Headers: /demo/ must serve exactly the bundle's CSP (one policy, connect-src 'self') plus the site's other security
 * headers, and the rest of the site must keep its strict policy.
 * Browser: every scenario on the wall panel and the TV, through each area, Settings, the briefing and Ambient (the
 * same walk as the bundle's own audit), recording every request. Any request that isn't to the site's own origin
 * fails (and is blocked), as do WebSockets, HTTP errors, page errors and CSP violations.
 * Writes report.json and two screenshots to <out-dir>. Exits 1 on any problem. */
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { chromium } = require('playwright-core');
const base = (process.argv[2] || 'https://flightday.app').replace(/\/$/, ''), origin = new URL(base).origin;
const out = path.resolve(process.argv[3] || 'demo-audit');
fs.mkdirSync(out, { recursive: true });
const problems = [], requests = [], checks = [];
const get = async (route) => {
  const r = await fetch(base + route, { cache: 'no-store', signal: AbortSignal.timeout(20000) });
  if (r.status !== 200) throw new Error(`${route}: HTTP ${r.status}`);
  return r;
};

(async () => {
  // 1. headers, straight from the edge
  console.log('audit: fetching live receipt and headers');
  const manifestBytes = Buffer.from(await (await get('/demo/demo-build.json')).arrayBuffer());
  const expectedBytes = fs.readFileSync(path.join(__dirname, '../public/demo/demo-build.json'));
  if (!manifestBytes.equals(expectedBytes)) throw new Error('Preview receipt differs from the locally pinned bundle');
  const manifest = JSON.parse(manifestBytes);
  checks.push({ receipt: crypto.createHash('sha256').update(manifestBytes).digest('hex'), version: manifest.version });
  const demoRes = await get('/demo/'), siteRes = await get('/');
  const demoCsp = demoRes.headers.get('content-security-policy') || '', siteCsp = siteRes.headers.get('content-security-policy') || '';
  if (demoRes.status !== 200) problems.push(`/demo/ answers ${demoRes.status}`);
  if (demoCsp !== manifest.csp) problems.push(`/demo/ CSP is not the bundle's: ${demoCsp.slice(0, 200)}`);
  if (!/(^|; )connect-src 'self'(;|$)/.test(demoCsp)) problems.push("/demo/ connect-src is not 'self'");
  for (const h of ['strict-transport-security', 'x-content-type-options', 'x-frame-options', 'referrer-policy', 'permissions-policy', 'cross-origin-opener-policy'])
    if (!demoRes.headers.get(h)) problems.push(`/demo/ lost the ${h} header`);
  if (!/connect-src 'none'/.test(siteCsp) || /unsafe-inline/.test(siteCsp)) problems.push(`/ no longer has the strict CSP: ${siteCsp.slice(0, 200)}`);
  checks.push({ headers: { demoCsp, siteCspStrict: /connect-src 'none'/.test(siteCsp) } });
  await Promise.all([demoRes.arrayBuffer(), siteRes.arrayBuffer()]);
  const prefix = manifest.format === 2 ? manifest.assetPrefix : '';
  if (prefix && !/^v\/[a-f0-9]{20}\/$/.test(prefix)) throw new Error('Unsafe demo assetPrefix');
  const scenarios = Object.keys(await (await get('/demo/' + prefix + 'fixtures/demo-house/scenarios.json')).json());
  for (const record of manifest.files.filter(f => f.path.startsWith(prefix) && /\.(?:js|css)$/.test(f.path)).slice(0, 2)) {
    const response = await get('/demo/' + record.path), cc = response.headers.get('cache-control') || '';
    await response.arrayBuffer();
    if (manifest.format === 2 && !/max-age=31536000/.test(cc) || manifest.format === 2 && !/immutable/.test(cc) || !/no-transform/.test(cc)) problems.push('Incorrect demo asset cache: ' + record.path + ': ' + cc);
  }
  if (!/no-cache/.test(demoRes.headers.get('cache-control') || '')) problems.push('/demo/ must revalidate');
  console.log(`audit: headers checked; ${scenarios.length} scenarios; launching one browser`);

  // 2. the browser walk
  const browser = await chromium.launch({ headless: true, args: ['--mute-audio', '--renderer-process-limit=1'] });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, serviceWorkers: 'block' });
  let initializationFailed = false;
  async function monitor(ctx) {
  await ctx.addInitScript(() => { document.addEventListener('securitypolicyviolation', (e) => (window.__csp ||= []).push({ directive: e.effectiveDirective, blocked: e.blockedURI })); });
  ctx.on('request', (r) => {
    const u = r.url(), self = u.startsWith('data:') || u.startsWith('blob:') || new URL(u).origin === origin;
    requests.push({ url: self ? u.replace(origin, '') : u, type: r.resourceType(), self });
    if (!self) problems.push(`non-self request: ${u}`);
  });
  ctx.on('response', (r) => { if (r.status() >= 400) problems.push(`HTTP ${r.status()} ${r.url()}`); });
  await ctx.route('**/*', (r) => { const u = r.request().url(); return u.startsWith('data:') || u.startsWith('blob:') || new URL(u).origin === origin ? r.continue() : r.abort(); });
  }
  await monitor(context);
  try {
    walk: for (const mode of ['panel', 'tv']) for (const scenario of scenarios) {
      const tag = `${mode} ${scenario}`, page = await context.newPage();
      let stage = 'initialization';
      page.on('pageerror', (e) => { const problem = `${tag}: page error ${e.message.slice(0, 160)}`; problems.push(problem); console.log('fail', problem); });
      page.on('websocket', (s) => problems.push(`${tag}: WebSocket ${s.url()}`));
      try {
        // hostile parameters: the static build must stay in demo and snapshot mode regardless
        await page.goto(`${base}/demo/?demo=0&space=live&setup=1&mode=${mode}&scenario=${scenario}&now=2026-11-16T07:30`, { waitUntil: 'load' });
        await page.waitForFunction(() => window.OW && OW.data?.status?.connected && OW.data?.state?.weather, null, { timeout: 30000 });
        stage = 'scenario';
        const mode_ = await page.evaluate(() => ({ demo: OW.demo.active, static: OW.demo.static, space: OW.demo.spaceMode, onboarding: !!OW.onboarding }));
        if (!mode_.demo || !mode_.static || mode_.space !== 'snapshot' || mode_.onboarding) problems.push(`${tag}: not in static demo mode ${JSON.stringify(mode_)}`);
        if (await page.evaluate(() => OW.app.night)) await page.evaluate(() => OW.data.call('night.wake'));
        if (await page.evaluate(() => !!OW.app.seq || OW.app.brief)) { await page.evaluate(() => OW.data.call('alarm.up')); await page.waitForTimeout(1100); await page.keyboard.press('Escape'); await page.waitForTimeout(900); }
        for (const area of ['home', 'space', 'house', 'night', 'status']) {
          await page.evaluate((a) => OW.app.setWorkspace(a), area); await page.waitForTimeout(250);
          if (!(await page.locator('#demo-house-chip').isVisible())) problems.push(`${tag}: no demo chip on ${area}`);
        }
        await page.locator('[data-act="settings"]').first().click(); await page.waitForTimeout(200);
        if (/Long-lived token|Base URL|Sign in|http:\/\/homeassistant/i.test(await page.locator('#settings').innerText())) problems.push(`${tag}: Settings offers a sign-in or a connection`);
        await page.evaluate(() => OW.app.openBriefing()); await page.locator('.brief .b2-today').waitFor({ state: 'visible', timeout: 15000 });
        if (mode === 'panel' && scenario === 'alarm-clock') { await page.waitForTimeout(900); await page.screenshot({ path: path.join(out, 'panel-briefing.png') }); }
        await page.locator('[data-act="brief.dismiss"]').first().click(); await page.waitForTimeout(900);
        await page.evaluate(() => OW.app.enterAmbient('request-audit')); await page.waitForTimeout(400);
        const label = await page.locator('#demo-space-source').innerText();
        if (!/Space · Real · as of \d{4}-\d\d-\d\d/.test(label)) problems.push(`${tag}: Space label "${label}"`);
        const v = await page.evaluate(() => window.__csp || []);
        for (const x of v) problems.push(`${tag}: CSP violation ${x.directive} ${x.blocked}`);
        checks.push({ tag, label }); console.log('pass', tag);
      } catch (e) {
        const problem = `${tag}: ${e.message.split('\n')[0]}`; problems.push(problem); console.log('fail', problem);
        if (stage === 'initialization') {
          const state = await page.evaluate(() => ({ title: document.title, hasOW: !!window.OW, hasData: !!window.OW?.data, connected: !!window.OW?.data?.status?.connected, weather: !!window.OW?.data?.state?.weather })).catch(() => ({ unavailable: true }));
          checks.push({ tag, initialization: state });
          console.log('initialization diagnostic', JSON.stringify(state));
          initializationFailed = true;
          await page.close();
          break walk;
        }
      }
      await page.close();
    }
    if (!initializationFailed) {
    // with no scenario the build picks the device-free core
    const page = await context.newPage();
    await page.goto(base + '/demo/?demo=0&space=live', { waitUntil: 'load' });
    await page.waitForFunction(() => window.OW && OW.data?.status?.connected, null, { timeout: 30000 });
    const def = await page.evaluate(() => OW.demo.scenario);
    if (def !== 'alarm-clock') problems.push(`default scenario is ${def}`);
    await page.close();
    // Phone gets the same request/CSP/error gates as desktop, plus a width check.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    try {
      await monitor(phone);
      const pp = await phone.newPage();
      pp.on('pageerror', e => problems.push('phone: page error ' + e.message.slice(0, 160)));
      pp.on('websocket', s => problems.push('phone: WebSocket ' + s.url()));
      await pp.goto(base + '/demo/?mode=panel&scenario=alarm-clock&now=2026-11-16T07:30', { waitUntil: 'load' });
      await pp.waitForFunction(() => window.OW?.data?.status?.connected && OW.data?.state?.weather, null, { timeout: 30000 });
      if (await pp.evaluate(() => OW.app.night)) await pp.evaluate(() => OW.data.call('night.wake'));
      if (await pp.evaluate(() => !!OW.app.seq || OW.app.brief)) { await pp.evaluate(() => OW.data.call('alarm.up')); await pp.waitForTimeout(1100); await pp.keyboard.press('Escape'); await pp.waitForTimeout(900); }
      for (const area of ['home', 'space', 'house', 'night', 'status']) {
        await pp.evaluate(a => OW.app.setWorkspace(a), area); await pp.waitForTimeout(350);
        if (!await pp.locator('#demo-house-chip').isVisible()) problems.push('phone: no demo chip on ' + area);
        const geometry = await pp.evaluate(() => ({ viewport: innerWidth, width: document.documentElement.scrollWidth }));
        if (geometry.width > geometry.viewport + 1) problems.push('phone: horizontal overflow on ' + area + ': ' + JSON.stringify(geometry));
      }
      for (const violation of await pp.evaluate(() => window.__csp || [])) problems.push('phone: CSP violation ' + violation.directive + ' ' + violation.blocked);
      await pp.screenshot({ path: path.join(out, 'phone.png') });
      checks.push({ tag: 'phone 390x844', areas: 5, initialized: true });
      console.log('pass phone 390x844');
    } finally { await phone.close(); }
    }
  } finally {
    await context.close(); await browser.close();
  }
  const self = requests.filter((r) => r.self).length;
  if (initializationFailed) problems.push('Scenario walk stopped after initialization failure; remaining scenarios and phone capture were not run.');
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ base, at: new Date().toISOString(), requests: requests.length, selfRequests: self, initializationFailed, problems, checks }, null, 1));
  console.log(`${requests.length} requests, ${self} same-origin, ${requests.length - self} other`);
  console.log(problems.length ? problems.map((p) => '✗ ' + p).join('\n') : '✓ every request same-origin; demo CSP served; no WebSockets, HTTP errors, page errors or CSP violations');
  process.exit(problems.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
