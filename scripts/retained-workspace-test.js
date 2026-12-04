'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
const flush = async () => { for (let n = 0; n < 8; n += 1) await Promise.resolve(); };
const response = (status, data) => ({ status, ok: status >= 200 && status < 300, headers: { get: () => 'application/json' }, json: async () => data });
function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { getItem: (key) => values.get(key) || null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
}
function nodes() {
  const map = new Map();
  const get = (id) => {
    if (!map.has(id)) map.set(id, { id, value: '', textContent: '', hidden: false, disabled: false, checked: false, style: {}, dataset: {}, attributes: {}, events: {}, setAttribute(key, value) { this.attributes[key] = value; }, removeAttribute(key) { delete this.attributes[key]; }, addEventListener(type, handler) { this.events[type] = handler; }, reportValidity: () => true, focus() {} });
    return map.get(id);
  };
  return { get, document: { getElementById: get, addEventListener() {} } };
}
function harness(file, fetchImpl, opts = {}) {
  const dom = nodes();
  const destinations = [];
  const context = { document: dom.document, fetch: fetchImpl, localStorage: storage({ user: 'cached', role: 'admin', token: 'old' }), sessionStorage: storage(opts.session), console, URLSearchParams, AbortController, setTimeout, clearTimeout, Date, window: { location: { pathname: '/login', hash: opts.hash || '', search: opts.search || '', replace: (target) => destinations.push(target) } }, history: { replaceState() {} } };
  if (opts.storageUnavailable) {
    for (const key of ['localStorage', 'sessionStorage']) Object.defineProperty(context, key, { get() { throw new Error('Storage blocked'); } });
  }
  vm.createContext(context);
  vm.runInContext(read(file), context, { filename: file });
  return { ...dom, context, destinations };
}
async function run() {
  const event = { preventDefault() {} };
  const calls = [];
  const page = harness('workspace.js', async (url, options) => {
    calls.push({ url, options });
    if (url === '/api/auth/me') return response(200, { user: { name: '<img onerror=alert(1)>', email: 'account@example.invalid', role: 'admin' } });
    return response(503, { message: 'Unavailable' });
  });
  await flush();
  assert.equal(page.get('welcomeTitle').textContent, 'Welcome, <img onerror=alert(1)>', 'identity uses text content, including imported markup');
  assert.equal(page.get('profileEmail').textContent, 'account@example.invalid');
  assert.deepEqual(calls.map((call) => call.url), ['/api/auth/me'], 'workspace reads only authenticated identity');
  assert.equal(calls[0].options.credentials, 'same-origin');
  await page.get('logoutButton').events.click();
  assert.match(page.get('workspaceStatus').textContent, /Sign out could not be confirmed/);
  assert.equal(page.context.localStorage.getItem('user'), 'cached', 'failed logout does not pretend session was ended');
  assert.equal(page.get('logoutButton').disabled, false);

  const signedOut = harness('workspace.js', async (url) => url === '/api/auth/me' ? response(200, { user: { username: 'Account fixture' } }) : response(200, { message: 'Signed out' }));
  await flush();
  assert.equal(signedOut.get('profileName').textContent, 'Account fixture');
  assert.equal(signedOut.get('profileEmail').textContent, 'Not available', 'missing email is not fabricated');
  await signedOut.get('logoutButton').events.click();
  assert.deepEqual(signedOut.destinations, ['/login']);
  for (const key of ['user', 'role', 'token']) assert.equal(signedOut.context.localStorage.getItem(key), null);

  const unauthorized = harness('workspace.js', async () => response(401, {}), { hash: '#account' });
  await flush();
  assert.deepEqual(unauthorized.destinations, ['/login?returnTo=%2Fdashboard%23account']);
  assert.equal(unauthorized.context.localStorage.getItem('token'), null);
  let identityAttempts = 0;
  const unavailable = harness('workspace.js', async () => ++identityAttempts === 1 ? response(500, {}) : response(200, { user: { name: 'Retry fixture', email: 'retry@example.invalid' } }));
  await flush();
  assert.equal(unavailable.get('profileName').textContent, 'Unavailable');
  assert.equal(unavailable.get('retryIdentity').hidden, false);
  assert.match(unavailable.get('workspaceStatus').textContent, /could not load your account/);
  await unavailable.get('retryIdentity').events.click();
  assert.equal(unavailable.get('profileName').textContent, 'Retry fixture');
  assert.equal(unavailable.get('workspaceStatus').textContent, '');
  assert.equal(unavailable.get('retryIdentity').hidden, true);
  const timeout = harness('workspace.js', async () => { const error = new Error('timeout'); error.name = 'AbortError'; throw error; });
  await flush();
  assert.match(timeout.get('workspaceStatus').textContent, /timed out/);
  const malformed = harness('workspace.js', async () => response(200, {}));
  await flush();
  assert.equal(malformed.get('retryIdentity').hidden, false);
  assert.match(malformed.get('workspaceStatus').textContent, /could not load your account/);

  for (const pageName of ['workspace.html', 'index.html', 'login.html', 'register.html']) {
    const html = read(pageName);
    assert.doesNotMatch(html, /finance-intelligence|banking|erp-workspace/i, `${pageName} contains no excluded Banking/ERP workflow`);
  }
  const workspace = read('workspace.html');
  for (const target of ['/profile', '/security', '/support', '/privacy', '/terms']) assert.ok(workspace.includes('href="' + target + '"'), 'actual retained route ' + target);

  const login = harness('login.js', async () => response(401, {}));
  for (const role of ['viewer', 'admin', 'staff', 'finance_admin', 'accountant', 'production']) assert.equal(login.context.portalPathForUser(role), '/dashboard');
  for (const target of ['/finance', '//example.invalid', '/\\example.invalid', '/removed.html', '/request-quote']) {
    login.context.window.location.search = '?returnTo=' + encodeURIComponent(target);
    assert.equal(login.context.safeReturnTo('admin'), '/dashboard', target);
  }
  for(const target of ['/admin','/client','/portal/staff','/a?t=expired-fixture','/invoice/view?id=91','/document/view','/quality','/shop-floor']){login.context.window.location.search='?returnTo='+encodeURIComponent(target);assert.equal(login.context.safeReturnTo('admin'),target,'original protected return path survives sign in');}
  login.context.window.location.search = '?returnTo=' + encodeURIComponent('/security?mfa_setup=required');
  assert.equal(login.context.safeReturnTo('viewer'), '/security?mfa_setup=required');
  login.context.window.location.search = '?returnTo=%2Fprofile';
  assert.equal(login.context.safeReturnTo('viewer'), '/profile');
  const saved = harness('login.js', async () => response(200, { user: { id: 56, role: 'staff' } }), { search: '?returnTo=%2Fsecurity' });
  assert.equal(await saved.context.redirectSavedSession(), 'redirected');
  assert.deepEqual(saved.destinations, ['/security'], 'saved sessions retain current account navigation');
  const incompleteIdentity = harness('login.js', async () => response(200, { user: { role: 'staff' } }));
  assert.equal(await incompleteIdentity.context.redirectSavedSession(), 'unavailable');
  assert.deepEqual(incompleteIdentity.destinations, [], 'a malformed identity response does not leave the entry screen');
  assert.equal(incompleteIdentity.context.localStorage.getItem('user'), 'cached', 'a malformed response does not confirm sign-out');
  const expired = harness('login.js', async () => response(401, {}));
  assert.equal(await expired.context.redirectSavedSession(), 'anonymous');
  assert.equal(expired.context.localStorage.getItem('user'), null, 'a confirmed expired session clears saved identity');
  const blockedStorage = harness('login.js', async () => response(200, { user: { id: 56, role: 'staff' } }), { storageUnavailable: true, search: '?returnTo=%2Fprofile' });
  assert.equal(await blockedStorage.context.redirectSavedSession(), 'redirected');
  assert.deepEqual(blockedStorage.destinations, ['/profile']);
  blockedStorage.get('email').value = 'fixture@example.invalid';
  blockedStorage.get('password').value = 'Fixture-password';
  await blockedStorage.context.login();
  assert.equal(blockedStorage.context.window.location.href, '/profile');
  const cookieVerification = harness('mfa.js', async (url, request) => {
    if (url.endsWith('/start')) return response(200, { qr_code: 'fixture-image', manual_key: 'fixture-key' });
    assert.deepEqual(JSON.parse(request.body), { code: '123456' }, 'The cookie handoff does not depend on optional browser storage.');
    return response(200, { user: { id: 56, role: 'staff' }, recovery_codes: ['fixture-one-time-code'] });
  }, { storageUnavailable: true, search: '?setup=1&handoff=cookie&returnTo=%2Fsecurity' });
  await flush();
  cookieVerification.get('mfaCode').value = '123456';
  await cookieVerification.get('mfaForm').events.submit(event);
  assert.equal(cookieVerification.get('recoveryPanel').hidden, false);
  assert.equal(cookieVerification.get('recoveryCodes').textContent, 'fixture-one-time-code');
  cookieVerification.get('continueLogin').events.click();
  assert.deepEqual(cookieVerification.destinations, ['/security']);
  for (const target of ['/admin', '/finance/reports/RPT_example/view', '/portal/staff', '/request-quote', '//evil.invalid', '/security?returnTo=%2Fdashboard', '/dashboard?team_activity=1']) {
    const mfa = harness('mfa.js', async () => response(200, { user: { role: 'finance_admin' } }), { session: { vv_mfa_challenge: 'test-challenge', vv_mfa_return_to: target } });
    await mfa.get('mfaForm').events.submit(event);
    const allowed = ['/admin', '/portal/staff', '/security?returnTo=%2Fdashboard', '/dashboard?team_activity=1'];
    assert.deepEqual(mfa.destinations, [allowed.includes(target) ? target : '/dashboard']);
    assert.equal(mfa.context.sessionStorage.getItem('vv_mfa_challenge'), null);
  }
  console.log('Retained workspace regression passed: account identity/retry/error states, confirmed/failed logout, absence of removed business workflows, safe universal login and MFA navigation.');
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
