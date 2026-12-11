'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.VV_BROWSER_MODULE_PATH || 'playwright');
const originPath = process.env.AUTH_ENTRY_BASELINE;
const evidence = process.env.UI_PROOF_DIR || '/tmp/vv-auth-entry-recovery';
const forbidden = new Set(['/workspace-overlays.js', '/workspace-dialog.js', '/invoice-detail.js', '/document-email.js', '/action-icons.js', '/business-hub-shell.js']);
const testAccount = { id: 18, role: 'staff', name: 'Fixture employee' };
const json = (route, data, status = 200) => route.fulfill({ status, json: data });

async function start(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: 'http://127.0.0.1:' + server.address().port };
}

async function close(entry) {
  if (!entry) return;
  await new Promise(resolve => { entry.server.close(resolve); entry.server.closeAllConnections?.(); });
}

async function fixtureRoutes(page) {
  await page.route('**/api/device-notices/**', route => json(route, { push_available: false }));
  await page.route('**/api/auth/me', route => json(route, { message: 'Sign in' }, 401));
}

async function measure(browser, entry, label, viewport, route) {
  const context = await browser.newContext({ viewport, reducedMotion: 'reduce', serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    await fixtureRoutes(page);
    await page.goto(entry.url + route, { waitUntil: 'load' });
    await page.locator('h1').waitFor();
    const result = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const scripts = performance.getEntriesByType('resource').filter(resource => resource.initiatorType === 'script');
      const actions = [...document.querySelectorAll('form button, .hero-actions > *, .vv-entry-recovery a')].map(element => {
        const box = element.getBoundingClientRect();
        return { text: element.textContent.trim(), height: Math.round(box.height), top: Math.round(box.top), left: Math.round(box.left), right: Math.round(box.right) };
      });
      return {
        documentReadyMs: Math.round(nav.domContentLoadedEventEnd), loadMs: Math.round(nav.loadEventEnd),
        jsRequests: scripts.length, jsEncodedBytes: scripts.reduce((sum, resource) => sum + resource.encodedBodySize, 0),
        js: scripts.map(resource => new URL(resource.name).pathname),
        overflow: document.documentElement.scrollWidth > innerWidth, actions
      };
    });
    assert(!result.overflow, `${label} ${route} fits ${viewport.width}px`);
    if (label === 'after') assert(!result.js.some(asset => forbidden.has(asset)), `${route} loads only auth and shared branding assets`);
    await page.screenshot({ path: path.join(evidence, `${label}-${route.slice(1)}-${viewport.width}.png`), fullPage: true, animations: 'disabled' });
    return { label, route, viewport, ...result };
  } finally { await context.close(); }
}

async function checkStorageAndRecovery(browser, entry) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  await context.addInitScript(() => {
    for (const key of ['localStorage', 'sessionStorage']) Object.defineProperty(window, key, { get: () => { throw new DOMException('Synthetic blocked storage', 'SecurityError'); } });
  });
  const page = await context.newPage();
  await fixtureRoutes(page);
  await page.route('**/profile', route => route.fulfill({ body: '<h1>Authenticated destination fixture</h1>', contentType: 'text/html' }));
  let requireMfa = false;
  await page.route('**/api/auth/login', route => json(route, requireMfa ? { mfa_required: true, mfa_setup_required: true } : { user: testAccount }));
  async function signIn() {
    await page.goto(entry.url + '/login?returnTo=%2Fprofile');
    await page.getByLabel('Work email or user ID').fill('fixture@example.invalid');
    await page.getByLabel('Password', { exact: true }).fill('Synthetic-browser-passphrase');
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  }
  await signIn();
  await page.waitForURL('**/profile');
  requireMfa = true;
  await page.route('**/api/auth/mfa/setup/start', route => {
    assert.deepEqual(route.request().postDataJSON(), {});
    return json(route, { qr_code: '/logo.png', manual_key: 'SYNTHETICKEY' });
  });
  await page.route('**/api/auth/mfa/setup/confirm', route => {
    assert.deepEqual(route.request().postDataJSON(), { code: '843526' });
    return json(route, { user: testAccount, recovery_codes: ['fixture-recovery-code'] });
  });
  await signIn();
  await page.waitForURL('**/mfa?**');
  await page.getByLabel('Verification or recovery code').fill('843526');
  await page.getByRole('button', { name: 'Verify', exact: true }).click();
  await page.getByText('fixture-recovery-code', { exact: true }).waitFor();
  await page.getByRole('button', { name: /I saved them/ }).click();
  await page.waitForURL('**/profile');
  await context.close();
}

async function checkRequestState(browser, entry, invitation) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    const schedule = window.setTimeout;
    window.setTimeout = (callback, delay, ...rest) => schedule(callback, delay === 20000 ? 300 : delay, ...rest);
  });
  const endpoint = invitation ? '/api/auth/invitation/accept' : '/api/auth/password-reset/request';
  let calls = 0;
  await page.route('**' + endpoint, async route => {
    calls += 1;
    if (calls === 1) { await new Promise(resolve => setTimeout(resolve, 550)); await route.abort().catch(() => {}); }
    else if (calls === 2) await route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Synthetic gateway fallback</p>' });
    else await json(route, { message: invitation ? 'Invitation accepted.' : 'If your account is eligible, an email will be sent.' });
  });
  await page.goto(entry.url + (invitation ? '/accept-invite#token=' + 'T'.repeat(64) : '/forgot-password'));
  if (invitation) {
    await page.getByLabel('New password').fill('Synthetic-browser-passphrase');
    await page.getByLabel('Confirm password').fill('Synthetic-browser-passphrase');
  } else await page.getByLabel('Work email or user ID').fill('fixture@example.invalid');
  const form = page.locator('form');
  await form.evaluate(element => { element.requestSubmit(); element.requestSubmit(); });
  await form.locator('button[aria-busy], button:disabled').first().waitFor();
  await page.getByRole('status').filter({ hasText: /timed out/ }).waitFor();
  assert.equal(calls, 1, 'Parallel clicks produce one request');
  const submit = form.getByRole('button', { name: invitation ? 'Activate account' : 'Send reset link' });
  await submit.click();
  await page.getByRole('status').filter({ hasText: /response could not be confirmed/ }).waitFor();
  assert.equal(calls, 2, 'A non-JSON response does not complete the form');
  await submit.click();
  await page.getByRole('status').filter({ hasText: invitation ? 'Invitation accepted' : 'email will be sent' }).waitFor();
  assert.equal(calls, 3, 'Timeout and malformed response leave the form retryable');
  await page.close();
}

async function checkRegistration(browser, entry) {
  process.env.ALLOW_PUBLIC_CUSTOMER_REGISTRATION = 'false';
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  await page.goto(entry.url + '/register');
  await page.getByText(/Customer registration is currently closed/).waitFor();
  assert.equal(await page.locator('#registerForm').isVisible(), false);
  const denied = await page.request.post(entry.url + '/api/auth/customer-register', { data: {} });
  assert.equal(denied.status(), 404, 'Closed registration is enforced by the real API');
  assert.equal(await page.locator('#signupPrintVideo').getAttribute('src'), null, 'Reduced motion does not fetch decorative video');
  assert.equal(await page.locator('#signupPrintControl').isVisible(), false);
  await page.close();

  process.env.ALLOW_PUBLIC_CUSTOMER_REGISTRATION = 'true';
  const animated = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'no-preference' });
  await animated.goto(entry.url + '/register');
  await animated.locator('#registerForm').waitFor();
  if (await animated.getByRole('button', { name: 'Play animation' }).isVisible()) await animated.getByRole('button', { name: 'Play animation' }).click();
  await animated.getByRole('button', { name: 'Pause animation' }).waitFor();
  const control = animated.locator('#signupPrintControl');
  assert((await control.boundingBox()).height >= 44);
  await control.focus();
  await animated.keyboard.press('Space');
  await animated.getByRole('button', { name: 'Play animation' }).waitFor();
  assert(await animated.locator('#signupPrintVideo').evaluate(video => video.paused));
  await animated.keyboard.press('Enter');
  await animated.getByRole('button', { name: 'Pause animation' }).waitFor();
  await animated.close();
}

(async () => {
  fs.mkdirSync(evidence, { recursive: true });
  process.env.NODE_ENV = 'test';
  process.env.ALLOW_PUBLIC_CUSTOMER_REGISTRATION = 'true';
  const current = await start(require('../app'));
  let baseline, browser;
  try {
    if (originPath) baseline = await start(require(path.join(originPath, 'app.js')));
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    const metrics = [];
    for (const [label, entry] of baseline ? [['before', baseline], ['after', current]] : [['after', current]]) {
      for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 950 }]) {
        for (const route of ['/login', '/register', '/forgot-password', '/accept-invite']) metrics.push(await measure(browser, entry, label, viewport, route));
      }
    }
    await checkStorageAndRecovery(browser, current);
    await checkRequestState(browser, current, false);
    await checkRequestState(browser, current, true);
    await checkRegistration(browser, current);
    fs.writeFileSync(path.join(evidence, 'measurements.json'), JSON.stringify({ environment: 'Local Chromium; fixture auth and notification responses; actual application HTML/assets; single navigation per case', metrics }, null, 2));
    console.log(`Auth entry browser passed ${metrics.length} layouts, blocked storage, MFA recovery codes, request timeout and retry, closed signup, keyboard animation and reduced motion. Evidence ${evidence}`);
  } finally { await browser?.close(); await close(current); await close(baseline); await require('../config/db').end(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
