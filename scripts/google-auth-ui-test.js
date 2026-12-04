'use strict';

// Real entry/security markup and handlers with controlled HTTP/GIS responses.
// These are interaction regressions, not Google-provider or browser evidence.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const source = read('public/google-auth.js');

class Element {
  constructor(tag = 'div', attributes = {}) {
    this.tagName = tag; this.attributes = attributes; this.children = []; this.parentNode = null;
    this.listeners = new Map(); this.style = {}; this.dataset = {};
    for (const [key, value] of Object.entries(attributes)) if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
    this.hidden = 'hidden' in attributes; this.disabled = 'disabled' in attributes; this.value = ''; this.checked = false;
  }
  appendChild(node) { node.parentNode = this; this.children.push(node); return node; }
  replaceChildren(...nodes) { this.children = []; nodes.forEach(node => this.appendChild(node)); }
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return (this.text || '') + this.children.map(node => node.textContent).join(''); }
  set innerText(value) { this.textContent = value; }
  get innerText() { return this.textContent; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  hasAttribute(name) { return name in this.attributes; }
  removeAttribute(name) { delete this.attributes[name]; }
  matches(selector) {
    if (selector.startsWith('#')) return this.attributes.id === selector.slice(1);
    if (selector.startsWith('[')) return selector.slice(1, -1) in this.attributes;
    return this.tagName === selector;
  }
  querySelectorAll(selector) {
    const result = [];
    for (const child of this.children) { if (child.matches(selector)) result.push(child); result.push(...child.querySelectorAll(selector)); }
    return result;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  addEventListener(type, callback) { this.listeners.set(type, [...(this.listeners.get(type) || []), callback]); }
  dispatchEvent(event) { for (const callback of this.listeners.get(event.type) || []) callback(event); }
  dispatch(type, properties = {}) { this.dispatchEvent({ type, target: this, preventDefault() {}, ...properties }); }
  getBoundingClientRect() { return { width: 280 }; }
  focus() { this.focused = true; }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this); }
}
function parse(html) {
  const root = new Element('document'), stack = [root];
  const voids = new Set(['meta', 'link', 'input', 'img', 'br', 'hr', 'source']);
  for (const token of html.match(/<!--[\s\S]*?-->|<[^>]*>|[^<]+/g) || []) {
    if (token.startsWith('<!')) continue;
    if (token.startsWith('</')) { if (stack.length > 1) stack.pop(); continue; }
    if (!token.startsWith('<')) continue;
    const tag = token.match(/^<([\w-]+)/)?.[1]; if (!tag) continue;
    const attributes = {};
    for (const match of token.slice(tag.length + 1, -1).matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attributes[match[1]] = match[2] ?? match[3] ?? match[4] ?? '';
    const node = new Element(tag, attributes); stack.at(-1).appendChild(node);
    if (!voids.has(tag) && !token.endsWith('/>')) stack.push(node);
  }
  return root;
}
const tick = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
const providerData = (enabled = true, registration = true, googleRegistration = registration) => ({ google: { enabled, client_id: enabled ? 'fixture.apps.googleusercontent.com' : null, registration_enabled: googleRegistration }, registration_enabled: registration });

function fixture(intent = 'login', options = {}) {
  const file = intent === 'link' ? 'security' : intent === 'signup' ? 'register' : 'login';
  const document = parse(read('public/' + file + '.html'));
  document.head = document.querySelector('head'); document.hidden = false;
  document.getElementById = id => document.querySelector('#' + id); document.createElement = tag => new Element(tag);
  const section = document.querySelector('[data-google-auth]');
  assert.equal(section.dataset.googleAuth, intent, 'Tests use the actual mounted entry point.');
  const events = new Element('window'), calls = [], initializations = [], rendered = [], redirects = [], logs = [];
  const local = new Map([['user', JSON.stringify({ id: 42 })]]), session = new Map(), timers = new Map(); let sequence = 0;
  const storage = map => ({ getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value)), removeItem: key => map.delete(key) });
  const context = {
    document, navigator: { userAgent: options.userAgent || (options.webview ? 'Android; wv)' : 'Desktop browser') },
    location: { search: '?returnTo=%2Finvoices', assign: url => redirects.push(url), replace: url => redirects.push(url) },
    localStorage: storage(local), sessionStorage: storage(session), URLSearchParams, AbortController, TypeError,
    CustomEvent: class { constructor(type, fields) { this.type = type; Object.assign(this, fields); } },
    console: { error: (...args) => logs.push(args), log: (...args) => logs.push(args) },
    setTimeout(callback, delay) { const id = ++sequence; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(callback, delay) { const id = ++sequence; timers.set(id, { callback, delay }); return id; },
    clearInterval(id) { timers.delete(id); },
    addEventListener: (...args) => events.addEventListener(...args),
    fetch(url, init = {}) { return new Promise((resolve, reject) => {
      const call = { url, init, resolve, reject, settled: false }; calls.push(call);
      init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Fixture timeout'), { name: 'AbortError' })));
    }); },
    google: { accounts: { id: {
      initialize(config) { initializations.push(config); },
      renderButton(host, config) { rendered.push(config); host.appendChild(new Element('iframe')); }
    } } }
  };
  context.window = context;
  const sandbox = vm.createContext(context);
  if (intent === 'signup') vm.runInContext(read('public/register.js'), sandbox);
  if (options.loadLogin) vm.runInContext(read('public/login.js'), sandbox);
  vm.runInContext(source, sandbox, { filename: 'public/google-auth.js' });
  document.dispatch('DOMContentLoaded');
  const next = url => { const call = calls.find(item => !item.settled && item.url === url); assert(call, 'Expected request ' + url); call.settled = true; return call; };
  return {
    context, sandbox, document, section, calls, initializations, rendered, redirects, local, session, logs,
    status: () => section.querySelector('[data-google-status]').textContent,
    retry: () => section.querySelector('[data-google-retry]'),
    node: id => document.getElementById(id),
    async answer(url, status, body) {
      next(url).resolve({ status, ok: status >= 200 && status < 300, headers: { get: () => 'application/json' }, json: async () => body }); await tick();
    },
    async fail(url) { next(url).reject(new TypeError('Fixture offline')); await tick(); },
    async ready({ enabled = true, registration = true, googleRegistration = registration, linked = false } = {}) {
      await this.answer('/api/auth/providers', 200, providerData(enabled, registration, googleRegistration));
      if (intent === 'link') await this.answer('/api/auth/google/link', 200, { linked, email: linked ? 'fixture@example.invalid' : undefined });
    },
    async nonce(value = 'fixture-nonce') { await this.answer('/api/auth/google/challenge', 200, { nonce: value, expires_in: 300 }); },
    async credential(value = 'synthetic.google.credential') { initializations.at(-1).callback({ credential: value }); await tick(); },
    count: url => calls.filter(call => call.url === url).length,
    switchAccount(id) { local.set('user', JSON.stringify({ id })); events.dispatch('storage', { key: 'user' }); },
    changePrivacy(value) { this.node('privacyAccepted').checked = value; this.node('privacyAccepted').dispatch('change'); },
    changePassword(value) { this.node('googleCurrentPassword').value = value; this.node('googleCurrentPassword').dispatch('input'); },
    assertNoTokenLeak() {
      const exposed = JSON.stringify({ local: [...local], session: [...session], logs, urls: calls.map(item => item.url), redirects });
      assert(!exposed.includes('synthetic.google.credential'), 'Google credentials never enter storage, logs or URLs.');
      assert(calls.every(call => call.init.credentials === 'same-origin'), 'Requests use the existing secure cookie session.');
    }
  };
}

(async () => {
  {
    const f = fixture(); await f.ready({ enabled: false });
    assert.equal(f.initializations.length, 0); assert.equal(f.count('/api/auth/google/challenge'), 0);
    assert.match(f.status(), /not available/); assert(!f.node('loginForm').hidden);
  }
  {
    const f = fixture('login', { webview: true }); await f.ready();
    assert.equal(f.initializations.length, 0); assert.equal(f.count('/api/auth/google/challenge'), 0);
    assert.match(f.status(), /Safari or Chrome/);
  }
  {
    for (const userAgent of ['Mozilla/5.0 iPhone VoxelVedaApp/1.1.1', 'Mozilla/5.0 VoxelVedaAndroid/1.0']) {
      const f = fixture('login', { userAgent }); await f.ready();
      assert.equal(f.context.Capacitor, undefined, 'Old native-shell fixture has no injected Capacitor bridge.');
      assert.equal(f.initializations.length, 0); assert.equal(f.count('/api/auth/google/challenge'), 0);
      assert.match(f.status(), /Safari or Chrome/, 'Custom native user agents receive the supported browser alternative.');
    }
  }
  {
    const f = fixture('signup'); await f.ready({ registration: false });
    assert.equal(f.node('registerButton').disabled, true); assert.equal(f.count('/api/auth/google/challenge'), 0);
    assert.match(f.node('registerStatus').textContent, /registration is currently closed/);
  }
  {
    const f = fixture('signup'); await f.ready({ registration: false, googleRegistration: true });
    assert.equal(f.node('registerButton').disabled, true);
    assert.equal(f.node('email').disabled, true);
    assert.equal(f.node('privacyAccepted').disabled, false, 'Google-only registration keeps shared consent usable.');
    assert.equal(f.node('registerStatus').textContent, 'Email registration is unavailable. You can create an account with Google.');
    f.changePrivacy(true); await tick(); await f.nonce(); await f.credential();
    await f.answer('/api/auth/google/credential', 200, { user: { id: 51, role: 'viewer' } });
    assert.deepEqual(f.redirects, ['/dashboard']);
    assert.equal(f.count('/api/auth/customer-register'), 0, 'Enabling Google registration never enables password signup.');
  }
  {
    const f = fixture('signup'); await f.ready({ registration: true, googleRegistration: false });
    assert.equal(f.node('registerButton').disabled, false); assert.equal(f.node('email').disabled, false);
    assert.match(f.status(), /Create your account with email below/);
    f.changePrivacy(true); await tick();
    assert.equal(f.count('/api/auth/google/challenge'), 0, 'Email-only registration never issues a Google signup challenge.');
    f.node('name').value = 'Synthetic Customer'; f.node('email').value = 'synthetic@example.invalid'; f.node('password').value = 'Long synthetic passphrase';
    f.node('registerForm').dispatch('submit'); await tick();
    assert.equal(f.count('/api/auth/customer-register'), 1);
    await f.answer('/api/auth/customer-register', 200, { message: 'Account created.' });
  }
  {
    const f = fixture('signup'); await f.ready();
    assert.equal(f.count('/api/auth/google/challenge'), 0, 'No provider nonce without explicit privacy consent.');
    assert.equal(f.node('privacyAccepted').getAttribute('form'), 'registerForm', 'Consent is shared with native email-form validation.');
    f.changePrivacy(true); await tick(); await f.nonce();
    assert.equal(f.rendered.at(-1).text, 'signup_with');
    assert.equal(f.initializations.at(-1).auto_select, false, 'No automatic account selection.');
    await f.credential(); await f.credential();
    assert.equal(f.count('/api/auth/google/credential'), 1, 'Duplicate provider callbacks cannot send duplicate signup requests.');
    const body = JSON.parse(f.calls.find(call => call.url.endsWith('/credential')).init.body);
    assert.deepEqual(body, { credential: 'synthetic.google.credential', intent: 'signup', confirm_privacy: true });
    await f.answer('/api/auth/google/credential', 200, { user: { id: 51, role: 'viewer' } });
    assert.deepEqual(f.redirects, ['/dashboard']); f.assertNoTokenLeak();
  }
  {
    const f = fixture(); await f.ready(); await f.nonce(); await f.credential();
    await f.answer('/api/auth/google/credential', 202, { mfa_required: true, challenge_token: 'fixture-mfa', mfa_setup_required: false });
    assert.equal(f.session.get('vv_mfa_challenge'), 'fixture-mfa');
    assert.deepEqual(f.redirects, ['/mfa?setup=0']); f.assertNoTokenLeak();
  }
  {
    const f = fixture(); await f.ready(); await f.nonce(); await f.credential();
    await f.answer('/api/auth/google/credential', 409, { code: 'GOOGLE_LINK_REQUIRED', message: 'Sign in with your password, then connect Google in Account Security.' });
    assert.equal(f.redirects.length, 0); assert.match(f.status(), /Sign in with your password/);
    assert.equal(f.retry().hidden, false); assert.equal(f.section.querySelector('[data-google-button]').children.length, 0);
  }
  {
    const f = fixture('signup'); await f.ready(); f.changePrivacy(true); await tick();
    f.changePrivacy(false); f.changePrivacy(true); await tick();
    assert.equal(f.count('/api/auth/google/challenge'), 1, 'Rapid consent changes serialize browser-bound nonce writes.');
    await f.nonce('stale-nonce');
    assert.equal(f.initializations.length, 0, 'Stale consent cannot render a button.');
    assert.equal(f.count('/api/auth/google/challenge'), 2);
    await f.nonce('fresh-nonce'); assert.equal(f.initializations.at(-1).nonce, 'fresh-nonce');
  }
  {
    const f = fixture('link'); await f.ready();
    assert.equal(f.count('/api/auth/google/challenge'), 0);
    f.changePassword('Synthetic private password'); await tick(); await f.nonce(); await f.credential();
    const body = JSON.parse(f.calls.find(call => call.url.endsWith('/credential')).init.body);
    assert.equal(body.current_password, 'Synthetic private password');
    f.switchAccount(43);
    await f.answer('/api/auth/google/credential', 200, { linked: true });
    assert.match(f.status(), /account changed/); assert.equal(f.node('googleCurrentPassword').value, '');
    assert.equal(f.section.querySelector('[data-google-linked]').hidden, true);
    assert(!JSON.stringify([...f.local]).includes('Synthetic private password')); f.assertNoTokenLeak();
  }
  {
    const f = fixture('link'); await f.ready({ linked: true });
    f.changePassword('Synthetic private password');
    const button = f.section.querySelector('[data-google-disconnect]'); button.dispatch('click'); button.dispatch('click');
    assert.equal(f.count('/api/auth/google/link'), 2, 'Only one unlink write follows the initial status read.');
    await f.fail('/api/auth/google/link');
    assert.equal(button.disabled, true, 'Uncertain unlink remains held until an authoritative status refresh.');
    button.dispatch('click'); assert.equal(f.count('/api/auth/google/link'), 2);
    f.retry().dispatch('click'); await tick(); await f.ready({ linked: false });
    assert.equal(button.hidden, true); assert.equal(f.node('googleCurrentPassword').value, '');
  }
  {
    const f = fixture(); await f.fail('/api/auth/providers');
    assert.match(f.status(), /connection/); assert.equal(f.retry().hidden, false);
    assert.equal(f.initializations.length, 0); assert(!f.node('loginForm').hidden);
  }
  {
    const f = fixture('login', { loadLogin: true });
    await f.ready(); await f.nonce(); await f.credential();
    await f.answer('/api/auth/me', 401, { message: 'Sign in required' });
    assert.equal(f.node('loginButton').disabled, true, 'A late saved-session read cannot release the active Google request guard.');
    f.node('email').value = 'different@example.invalid'; f.node('password').value = 'Synthetic other password';
    f.node('loginForm').dispatch('submit'); await tick();
    assert.equal(f.count('/api/auth/login'), 0, 'Password form cannot race Google into a different account session.');
    await f.answer('/api/auth/google/credential', 409, { code: 'GOOGLE_LINK_REQUIRED', message: 'Use your password first.' });
    assert.equal(f.node('loginButton').disabled, false, 'Password sign-in recovers after Google fails.');
  }
  {
    const f = fixture();
    vm.runInContext(read('public/login.js'), f.sandbox);
    Object.defineProperty(f.context.location, 'href', { set: url => f.redirects.push(url) });
    f.context.localStorage = { getItem() { throw new Error('Storage blocked'); }, setItem() { throw new Error('Storage blocked'); }, removeItem() { throw new Error('Storage blocked'); } };
    await vm.runInContext('completeLogin({user:{id:42,role:"staff"}})', f.sandbox);
    assert.deepEqual(f.redirects, ['/invoices'], 'Optional display-cache failure cannot block a valid cookie login or safe return path.');
  }
  console.log('Google auth UI tests passed: capability gates, WebView handling, shared consent, nonce races, duplicate prevention, MFA, safe account linking, uncertain unlink, storage failures and provider outages. DOM fixtures only.');
})().catch(error => { console.error(error); process.exitCode = 1; });
