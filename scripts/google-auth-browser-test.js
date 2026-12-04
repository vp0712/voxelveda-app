'use strict';

// Responsive verification of the real frontend and CSP with a controlled GIS
// script. No real Google identity, production account or provider call is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { chromium } = require(process.env.VV_BROWSER_MODULE_PATH || 'playwright');
const { injectGlobalBrand } = require('../services/globalBrandRenderer');
const { securityHeaders } = require('../middleware/securityMiddleware');
const directory = path.resolve(__dirname, '../public');
const out = path.join(process.env.UI_PROOF_DIR || '/tmp/voxelveda-google-auth-proof', 'google-auth');
const identity = { id: 42, name: 'Google browser fixture', email: 'fixture@example.invalid', role: 'viewer', permissions: [] };
let state = {};
const app = express(); app.use(express.json()); app.use(securityHeaders);
app.get('/api/auth/providers', (_req, res) => state.unavailable
  ? res.status(503).json({ message: 'Google sign-in is temporarily unavailable. Please retry.' })
  : res.json({ google: { enabled: state.enabled, client_id: state.enabled ? 'fixture.apps.googleusercontent.com' : null, registration_enabled: state.googleRegistration }, registration_enabled: state.emailRegistration }));
app.get('/api/auth/me', (_req, res) => state.security ? res.json({ user: identity }) : res.status(401).json({ message: 'Sign in required.' }));
app.get('/api/auth/google/link', (_req, res) => res.json({ linked: state.linked, email: state.linked ? identity.email : undefined }));
app.post('/api/auth/google/challenge', (req, res) => { state.challenges.push(req.body); res.json({ nonce: 'synthetic-browser-nonce', expires_in: 300 }); });
app.post('/api/auth/google/credential', (req, res) => {
  state.credentials.push(req.body);
  if (req.body.intent === 'link') { state.linked = true; return res.json({ linked: true }); }
  if (req.body.intent === 'signup') return res.json({ user: identity });
  return res.status(202).json({ mfa_required: true, mfa_setup_required: false, challenge_token: 'synthetic-browser-mfa' });
});
app.delete('/api/auth/google/link', (req, res) => { state.disconnects.push(req.body); state.linked = false; res.json({ linked: false }); });
app.get('/api/auth/mfa/status', (_req, res) => res.json({ enabled: false, required: false, recovery_codes_remaining: 0 }));
app.get('/api/auth/sessions', (_req, res) => res.json({ sessions: [{ id: 'browser-fixture', current: true, user_agent: 'Synthetic browser fixture', last_seen_at: '2026-12-05T00:00:00Z' }] }));
app.get('/api/profile', (_req, res) => res.json({ profile: { ...identity, active: true, account_status: 'ACTIVE' } }));
app.get('/api/notifications/preferences', (_req, res) => res.json({ preferences: [] }));
app.get('/api/device-notices/configuration', (_req, res) => res.json({ push_available: false, latest_release: null }));
app.get('/api/device-notices/installation', (_req, res) => res.json({ registered: false }));
app.post('/api/device-notices/installation/account', (_req, res) => res.json({ eligible: false, registered: false }));
app.post('/api/security/csp-report', (_req, res) => res.sendStatus(204));
for (const entry of ['login', 'register', 'security']) app.get('/' + entry, (_req, res) => res.type('html').send(injectGlobalBrand(fs.readFileSync(path.join(directory, entry + '.html'), 'utf8'))));
for (const destination of ['/mfa', '/dashboard']) app.get(destination, (_req, res) => res.type('html').send('<!doctype html><html lang="en"><title>Fixture destination</title><h1>Fixture destination</h1></html>'));
app.use(express.static(directory));

const sdkFixture = `(() => {
  let current;
  window.google = {accounts:{id:{
    initialize(config){ current = config; },
    renderButton(host, options){
      const callback = current.callback;
      const button = document.createElement('button');
      button.type = 'button'; button.dataset.googleFixture = '';
      button.textContent = options.text === 'signup_with' ? 'Sign up with Google' : 'Continue with Google';
      Object.assign(button.style, {width: options.width + 'px', minHeight:'44px', border:'1px solid #747775', borderRadius:'4px', background:'#FFFFFF', color:'#1F1F1F', font:'500 14px system-ui', padding:'10px 12px'});
      button.addEventListener('click', () => { options.click_listener?.(); callback({credential:'synthetic.google.credential'}); });
      host.replaceChildren(button);
    }
  }}};
})();`;

async function checkLayout(page, width) {
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'No horizontal viewport overflow.');
  for (const control of await page.locator('input:not([type="checkbox"]):visible, [data-google-button] button:visible, [data-google-retry]:visible').all()) {
    const box = await control.boundingBox();
    assert(box && box.x >= 0 && box.x + box.width <= width + 1 && box.height >= 40, 'Authentication controls fit and remain reachable.');
  }
}

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const server = await new Promise(resolve => { const running = app.listen(0, '127.0.0.1', () => resolve(running)); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  const results = [];
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.VV_BROWSER_EXECUTABLE || undefined, args: ['--no-sandbox'] });
    for (const width of [320, 390, 1440]) for (const theme of ['light', 'dark']) {
      for (const scenario of ['login', 'signup', 'google-only', 'email-only', 'disabled', 'closed', 'offline', 'connect', 'disconnect']) {
        const security = ['connect', 'disconnect'].includes(scenario);
        state = { security, linked: scenario === 'disconnect', enabled: scenario !== 'disabled', emailRegistration: !['closed', 'google-only'].includes(scenario), googleRegistration: !['closed', 'email-only'].includes(scenario), unavailable: scenario === 'offline', challenges: [], credentials: [], disconnects: [] };
        const context = await browser.newContext({ viewport: { width, height: 1000 }, reducedMotion: 'reduce' });
        await context.addInitScript(({ theme, identity }) => { localStorage.setItem('voxelveda:color-mode', theme); localStorage.setItem('user', JSON.stringify(identity)); }, { theme, identity });
        const page = await context.newPage(), errors = [];
        page.on('pageerror', error => errors.push(error.message));
        let sdkRequests = 0;
        await page.route('https://accounts.google.com/gsi/client', route => { sdkRequests += 1; return route.fulfill({ contentType: 'text/javascript', body: sdkFixture }); });
        const route = security ? '/security' : ['signup', 'closed', 'google-only', 'email-only'].includes(scenario) ? '/register' : '/login';
        await page.goto(origin + route, { waitUntil: 'networkidle' });
        assert.equal(await page.locator('html').getAttribute('data-color-mode'), theme);
        const status = page.locator('[data-google-status]');
        if (['signup', 'google-only'].includes(scenario)) {
          assert.equal(sdkRequests, 0, 'Signup waits for explicit consent before loading Google.');
          if (scenario === 'google-only') {
            assert.equal(await page.locator('#registerButton').isEnabled(), false);
            assert.equal(await page.locator('#email').isEnabled(), false);
            assert.equal(await page.locator('#privacyAccepted').isEnabled(), true);
            await page.getByText('Email registration is unavailable. You can create an account with Google.', { exact: true }).waitFor();
          }
          await page.locator('#privacyAccepted').check();
        }
        if (scenario === 'connect') await page.locator('#googleCurrentPassword').fill('Synthetic private password');
        if (['login', 'signup', 'google-only', 'connect'].includes(scenario)) await page.locator('[data-google-fixture]').waitFor();
        if (scenario === 'email-only') {
          assert.equal(await page.locator('#registerButton').isEnabled(), true);
          assert.equal(await page.locator('#email').isEnabled(), true);
          await page.getByText('Google sign-up is unavailable. Create your account with email below.', { exact: true }).waitFor();
          await page.locator('#privacyAccepted').check();
          assert.equal(sdkRequests, 0); assert.equal(state.challenges.length, 0);
        }
        if (scenario === 'disabled') { await status.getByText('Google sign-in is not available right now. Use your email and password.', { exact: true }).waitFor(); assert.equal(sdkRequests, 0); }
        if (scenario === 'closed') { assert.equal(await page.locator('#registerButton').isEnabled(), false); assert.equal(sdkRequests, 0); }
        if (scenario === 'offline') { await page.locator('[data-google-retry]').waitFor(); assert.match(await status.textContent(), /temporarily unavailable/); }
        if (scenario === 'disconnect') { await page.locator('[data-google-disconnect]').waitFor(); assert.equal(sdkRequests, 0); }
        await checkLayout(page, width);
        await page.screenshot({ path: path.join(out, `fixture-${scenario}-${width}-${theme}.png`), fullPage: true, animations: 'disabled' });
        if (scenario === 'login') {
          await page.locator('#email').focus(); await page.keyboard.press('Tab');
          assert(await page.locator('#password').evaluate(node => node === document.activeElement), 'Existing email/password keyboard order remains intact.');
          await page.locator('[data-google-fixture]').click(); await page.waitForURL('**/mfa?setup=0');
          assert.equal(await page.evaluate(() => sessionStorage.getItem('vv_mfa_challenge')), 'synthetic-browser-mfa');
        }
        if (['signup', 'google-only'].includes(scenario)) {
          assert.equal(await page.locator('#email').inputValue(), '', 'Google signup needs no email/password form completion.');
          await page.locator('[data-google-fixture]').click(); await page.waitForURL('**/dashboard');
          assert.equal(state.credentials[0].confirm_privacy, true); assert.equal(state.credentials[0].intent, 'signup');
        }
        if (scenario === 'connect') {
          await page.locator('[data-google-fixture]').click();
          await page.getByText('Google is connected. Your current access and MFA settings are unchanged.', { exact: true }).waitFor();
          assert.equal(state.credentials[0].current_password, 'Synthetic private password');
          assert.equal(await page.locator('#googleCurrentPassword').inputValue(), '');
        }
        if (scenario === 'disconnect') {
          await page.locator('#googleCurrentPassword').fill('Synthetic private password');
          await page.locator('[data-google-disconnect]').click();
          await page.getByText('Google is disconnected. You can still sign in with your password.', { exact: true }).waitFor();
          assert.equal(state.disconnects.length, 1); assert.equal(state.linked, false);
        }
        assert.deepEqual(errors, []);
        const storage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
        assert(!storage.includes('synthetic.google.credential'), 'No Google credential persists in browser storage.');
        results.push({ scenario, width, theme, overflow: false, pageErrors: errors, mockedGoogleProvider: true });
        await context.close();
      }
    }
    fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ source: 'Real application assets and security headers; synthetic Google SDK/API responses. Not provider acceptance or production evidence.', results }, null, 2));
    console.log(`Google auth browser passed ${results.length} responsive/theme cases with consent, MFA handoff, link/unlink and unavailable-provider states. Mock provider only. Screenshots: ${out}`);
  } finally {
    await browser?.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
