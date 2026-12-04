const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const Module = require('node:module');
const { IncomingMessage, ServerResponse } = require('node:http');
const { Socket } = require('node:net');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');

// Exercise production routes and Google's real JWT verifier. Only database I/O
// and Google's certificate retrieval use synthetic, local fixtures. No valid
// Google account, network request, production record or email is required.
const ROOT = path.join(__dirname, '..');
const ORIGIN = 'https://app.voxelveda.com';
const CLIENT_ID = '1234567890-fixture.apps.googleusercontent.com';
const PASSWORD = 'A-unique-synthetic-password-935!';
const KEY_ID = 'local-test-rsa-key';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});

function googleToken(nonce, overrides = {}, key = privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: 'https://accounts.google.com', aud: CLIENT_ID,
    sub: '110010010010010010001', email: 'google-fixture@gmail.com',
    email_verified: true, name: 'Google fixture', nonce,
    iat: now - 30, exp: now + 3600,
    ...overrides
  };
  for (const field of Object.keys(payload)) if (payload[field] === undefined) delete payload[field];
  return jwt.sign(payload, key, { algorithm: 'RS256', keyid: KEY_ID });
}

function cookieJar(headers) {
  return Object.fromEntries(headers.map((value) => {
    const item = value.split(';', 1)[0];
    const separator = item.indexOf('=');
    return [item.slice(0, separator), item.slice(separator + 1)];
  }));
}

function request(app, route, { jar = {}, method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
    req.url = route;
    req.method = method;
    req.headers = {
      host: 'app.voxelveda.com', origin: ORIGIN,
      cookie: Object.entries(jar).map(([name, value]) => `${name}=${value}`).join('; '),
      'sec-fetch-site': 'same-origin', 'x-forwarded-proto': 'https',
      'content-type': 'application/json', 'user-agent': 'Google-auth-regression',
      ...(bytes ? { 'content-length': String(bytes.length) } : {}),
      ...Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))
    };
    if (bytes) req.push(bytes);
    req.push(null);
    const response = new ServerResponse(req);
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Fixture request timed out: ${method} ${route}`));
    }, 5000);
    response.end = (chunk) => {
      clearTimeout(timeout);
      response.finished = true;
      const cookieHeaders = [].concat(response.getHeader('set-cookie') || []);
      const contents = String(chunk || '');
      let parsed;
      try { parsed = JSON.parse(contents); } catch { parsed = null; }
      resolve({ status: response.statusCode, body: parsed, contents,
        headers: response.getHeaders(), cookies: cookieJar(cookieHeaders), cookieHeaders });
      response.emit('finish');
      socket.destroy();
      return response;
    };
    app.handle(req, response, (error) => {
      clearTimeout(timeout);
      socket.destroy();
      reject(error || new Error(`Unhandled fixture route: ${method} ${route}`));
    });
  });
}

function fixtureUser(id, overrides = {}) {
  return {
    id, name: `Fixture ${id}`, username: `fixture-${id}`,
    email: `fixture-${id}@example.invalid`, password: bcrypt.hashSync(PASSWORD, 4),
    role: 'viewer', permissions: '[]', active: 1, deleted_at: null,
    account_status: 'ACTIVE', session_version: 1, password_reset_required: 0,
    failed_login_count: 0, locked_until: null, mfa_enabled: 0, ...overrides
  };
}

function isolatedStore() {
  const state = {
    users: new Map(), identities: new Map(), challenges: new Map(), sessions: new Map(),
    events: [], mfaChallenges: [], nextUserId: 100, queries: [], nextConnectionId: 1,
    storageOffline: false, namedLocks: new Map(), pauseNextSession: null
  };
  const copy = (value) => value ? structuredClone(value) : value;
  async function acquireNamedLock(connection, key) {
    const previous = state.namedLocks.get(key);
    let release;
    const current = { done: new Promise((resolve) => { release = resolve; }), release: () => release(), owner: connection };
    state.namedLocks.set(key, current);
    if (previous) await previous.done;
    connection.locks.set(key, current);
    return [[{ acquired: 1 }]];
  }
  function releaseNamedLock(connection, key) {
    const lock = connection.locks.get(key);
    assert(lock, 'Only the owning connection releases a registration lock.');
    connection.locks.delete(key);
    if (state.namedLocks.get(key) === lock) state.namedLocks.delete(key);
    lock.release();
    return [[{ released: 1 }]];
  }
  async function query(sql, params = [], connection = null) {
    if (state.storageOffline) throw Object.assign(new Error('Synthetic storage outage'), { code: 'TEST_DB_OFFLINE' });
    const text = sql.replace(/\s+/g, ' ').trim();
    state.queries.push({ sql: text, params: copy(params) });
    if (/^(CREATE TABLE|ALTER TABLE)/.test(text)) return [{ affectedRows: 0 }];
    if (text.startsWith('SELECT GET_LOCK')) return acquireNamedLock(connection, params[0]);
    if (text.startsWith('SELECT RELEASE_LOCK')) return releaseNamedLock(connection, params[0]);
    if (text.startsWith('DELETE FROM auth_google_challenges')) {
      for (const [key, row] of state.challenges) if (row.expires_at <= new Date()) state.challenges.delete(key);
      return [{ affectedRows: 0 }];
    }
    if (text.startsWith('INSERT INTO auth_google_challenges')) {
      const [nonce_hash, binding_hash, intent, user_id, session_id] = params;
      assert.match(nonce_hash, /^[a-f0-9]{64}$/);
      assert.match(binding_hash, /^[a-f0-9]{64}$/);
      state.challenges.set(nonce_hash, { nonce_hash, binding_hash, intent, user_id, session_id,
        expires_at: new Date(Date.now() + 300000), used_at: null });
      return [{ affectedRows: 1 }];
    }
    if (text.startsWith('UPDATE auth_google_challenges SET used_at')) {
      if (text.includes('WHERE user_id = ?')) {
        for (const row of state.challenges.values()) if (row.user_id === params[0]) row.used_at = new Date();
        return [{ affectedRows: 1 }];
      }
      const [nonceHash, bindingHash, intent, userId, sessionId] = params;
      const row = state.challenges.get(nonceHash);
      const match = row && row.binding_hash === bindingHash && row.intent === intent &&
        row.user_id === userId && row.session_id === sessionId && !row.used_at && row.expires_at > new Date();
      if (match) row.used_at = new Date();
      return [{ affectedRows: match ? 1 : 0 }];
    }
    if (text.includes('FROM auth_google_identities gi JOIN users u')) {
      const linked = state.identities.get(params[0]);
      const user = linked && state.users.get(linked.user_id);
      return [user ? [copy(user)] : []];
    }
    if (text.startsWith('UPDATE auth_google_identities SET last_used_at')) {
      const linked = state.identities.get(params[0]);
      if (linked) linked.last_used_at = new Date();
      return [{ affectedRows: linked ? 1 : 0 }];
    }
    if (text.startsWith('INSERT INTO auth_google_identities')) {
      const [google_subject, user_id, email_at_link] = params;
      if (state.identities.has(google_subject) || [...state.identities.values()].some((row) => row.user_id === user_id)) {
        throw Object.assign(new Error('Synthetic duplicate identity'), { code: 'ER_DUP_ENTRY' });
      }
      state.identities.set(google_subject, { google_subject, user_id, email_at_link });
      return [{ affectedRows: 1 }];
    }
    if (text.startsWith('SELECT google_subject, user_id FROM auth_google_identities')) {
      return [copy([...state.identities.values()].filter((row) => row.google_subject === params[0] || row.user_id === params[1]))];
    }
    if (text.startsWith('SELECT email_at_link FROM auth_google_identities')) {
      return [copy([...state.identities.values()].filter((row) => row.user_id === params[0]).slice(0, 1))];
    }
    if (text.startsWith('DELETE FROM auth_google_identities WHERE user_id')) {
      let affectedRows = 0;
      for (const [subject, row] of state.identities) if (row.user_id === params[0]) { state.identities.delete(subject); affectedRows++; }
      return [{ affectedRows }];
    }
    if (text.startsWith('INSERT INTO users')) {
      const [name, username, email, password, role, permissions] = params;
      const user = fixtureUser(state.nextUserId++, { name, username, email, password,
        role: role || 'viewer', permissions: permissions || '[]' });
      state.users.set(user.id, user);
      return [{ insertId: user.id, affectedRows: 1 }];
    }
    if (text.startsWith('INSERT INTO auth_sessions')) {
      if (state.pauseNextSession) {
        const pause = state.pauseNextSession;
        state.pauseNextSession = null;
        pause.entered();
        await pause.gate;
      }
      const [id, user_id, token_hash, assurance_level, session_version, , , expires] = params;
      state.sessions.set(id, { id, user_id, token_hash, assurance_level, session_version,
        expires_at: new Date(expires * 1000), revoked_at: null });
      return [{ affectedRows: 1 }];
    }
    if (text.includes('FROM auth_sessions')) {
      const [id, hash, userId] = params;
      const row = state.sessions.get(id);
      const accepted = row && row.token_hash === hash && row.user_id === userId && !row.revoked_at && row.expires_at > new Date();
      return [accepted ? [copy(row)] : []];
    }
    if (text.startsWith('UPDATE auth_sessions SET last_seen_at')) return [{ affectedRows: 1 }];
    if (text.startsWith('UPDATE auth_sessions SET session_version')) {
      const row = state.sessions.get(params[1]);
      if (row && row.user_id === params[2] && !row.revoked_at) row.session_version = params[0];
      return [{ affectedRows: row ? 1 : 0 }];
    }
    if (text.startsWith("UPDATE auth_sessions SET revoked_at = NOW(), revoke_reason = 'GOOGLE_DISCONNECTED'")) {
      for (const row of state.sessions.values()) if (row.user_id === params[0] && row.id !== params[1]) row.revoked_at = new Date();
      return [{ affectedRows: 1 }];
    }
    if (text.startsWith('INSERT INTO security_events')) {
      state.events.push(copy(params));
      return [{ affectedRows: 1 }];
    }
    if (text.includes('FROM privileged_access_requests')) return [[]];
    if (text.startsWith('UPDATE mfa_login_challenges SET used_at')) {
      for (const row of state.mfaChallenges) if (row.userId === params[0]) row.used = true;
      return [{ affectedRows: 1 }];
    }
    if (text.startsWith('SELECT') && /FROM users\b/.test(text) && !/JOIN/.test(text)) {
      let rows = [...state.users.values()];
      if (text.includes('LOWER(email)')) {
        const input = String(params[0]).toLowerCase();
        rows = rows.filter((user) => String(user.email).toLowerCase() === input ||
          (text.includes('LOWER(username)') && String(user.username).toLowerCase() === input));
      } else if (/WHERE (?:(?:users|u)\.)?id\s*=\s*\?/.test(text)) rows = rows.filter((user) => user.id === Number(params[0]));
      else throw new Error(`Unimplemented users selection: ${text}`);
      if (text.includes('deleted_at IS NULL')) rows = rows.filter((user) => !user.deleted_at);
      if (/\bactive\s*=\s*1/.test(text)) rows = rows.filter((user) => Number(user.active) === 1);
      if (text.includes('LIMIT 1')) rows = rows.slice(0, 1);
      return [copy(rows)];
    }
    if (text.startsWith('UPDATE users SET failed_login_count = 0')) {
      const user = state.users.get(Number(params[0]));
      if (user) { user.failed_login_count = 0; user.locked_until = null; user.last_login_at = new Date(); }
      return [{ affectedRows: user ? 1 : 0 }];
    }
    if (text.startsWith('UPDATE users SET session_version = ?')) {
      const user = state.users.get(Number(params[1]));
      if (user) user.session_version = params[0];
      return [{ affectedRows: user ? 1 : 0 }];
    }
    if (text.startsWith("UPDATE users SET account_status = 'MFA_SETUP_REQUIRED'")) {
      const user = state.users.get(Number(params[0]));
      if (user) user.account_status = 'MFA_SETUP_REQUIRED';
      return [{ affectedRows: user ? 1 : 0 }];
    }
    throw new Error(`Unimplemented Google-auth fixture query: ${text}`);
  }
  const db = {
    query: (sql, params) => query(sql, params),
    async getConnection() {
      const connection = {
        id: state.nextConnectionId++, locks: new Map(), transaction: null,
        query: (sql, params) => query(sql, params, connection),
        async beginTransaction() {
          assert.equal(connection.transaction, null);
          connection.transaction = copy({ users: state.users, identities: state.identities });
        },
        async commit() { connection.transaction = null; },
        async rollback() {
          if (connection.transaction) {
            state.users = connection.transaction.users;
            state.identities = connection.transaction.identities;
            connection.transaction = null;
          }
        },
        release() { assert.equal(connection.locks.size, 0, 'A pooled connection must not retain named locks.'); },
        destroy() { for (const key of connection.locks.keys()) releaseNamedLock(connection, key); }
      };
      return connection;
    }
  };
  return { state, db };
}

async function run() {
  const { state, db } = isolatedStore();
  const env = {
    NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(32).toString('hex'),
    GOOGLE_AUTH_ENABLED: 'true', GOOGLE_CLIENT_ID: CLIENT_ID,
    ALLOW_PUBLIC_CUSTOMER_REGISTRATION: 'true', ALLOW_PUBLIC_GOOGLE_REGISTRATION: 'true', APP_ORIGIN: ORIGIN,
    ALLOWED_ORIGINS: ORIGIN, MFA_REQUIRED_ROLES: '',
    MFA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex')
  };
  const oldEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const previousLoad = Module._load;
  const previousCertificates = OAuth2Client.prototype.getFederatedSignonCertsAsync;
  const previousConsoleError = console.error;
  const loggedErrors = [];
  let certificateCalls = 0;
  let providerOffline = false;
  let completed = 0;
  const signInHooks = [];
  let actualSecurityMiddleware;
  console.error = (...args) => loggedErrors.push(args.map(String).join(' '));
  OAuth2Client.prototype.getFederatedSignonCertsAsync = async function localCertificates() {
    certificateCalls++;
    if (providerOffline) throw Object.assign(new Error('Synthetic provider timeout'), { code: 'ETIMEDOUT' });
    return { certs: { [KEY_ID]: publicKey }, format: 'PEM' };
  };
  Module._load = function fixtureLoad(requested, parent) {
    const target = requested.startsWith('.') ? path.resolve(path.dirname(parent.filename), requested).replace(/\.js$/, '') : requested;
    if (target === path.join(ROOT, 'config/db')) return db;
    if (target === path.join(ROOT, 'services/userLifecycleService')) return { ensureUserLifecycleSchema: async () => {} };
    if (target === path.join(ROOT, 'services/securitySchema')) return { ensureSecuritySchema: async () => {} };
    if (target === path.join(ROOT, 'services/deviceNoticeService')) return {
      onSignIn: async (_req, userId, sessionId) => signInHooks.push({ userId, sessionId }),
      onLogout: async () => {}
    };
    if (target === path.join(ROOT, 'services/mfaService')) {
      const actual = previousLoad.apply(this, arguments);
      return { ...actual, issueLoginChallenge: async (userId, type, _req, sessionVersion) => {
        const challenge = { userId, type, sessionVersion, token: crypto.randomBytes(32).toString('base64url') };
        state.mfaChallenges.push(challenge);
        return challenge.token;
      } };
    }
    if (target === path.join(ROOT, 'services/securityContextService')) return {
      parseJsonArray: (value) => JSON.parse(value || '[]'),
      loadBreakGlassPermissions: async () => ({ permissions: [] }),
      resolveImpersonation: async (req) => req.headers['x-fixture-impersonation'] ? {
        id: 'fixture-impersonation', target_user_id: 2, email: 'second@gmail.com',
        username: 'second', role: 'viewer', permissions: '[]', expires_at: new Date(Date.now() + 60000)
      } : null
    };
    if (target === path.join(ROOT, 'services/apiTokenService')) return {
      isApiToken: (token) => String(token).startsWith('vv_api_'),
      authenticateApiToken: async () => ({ user: state.users.get(1), tokenId: 'fixture-api-token' })
    };
    if (target === path.join(ROOT, 'services/botChallengeService')) return { botChallenge: () => (_req, _res, next) => next() };
    if (target === path.join(ROOT, 'middleware/securityMiddleware')) {
      actualSecurityMiddleware ||= previousLoad.apply(this, arguments);
      return { ...actualSecurityMiddleware, authRateLimit: () => (_req, _res, next) => next() };
    }
    return previousLoad.apply(this, arguments);
  };
  try {
    const app = express();
    const { csrfProtection } = require('../middleware/securityMiddleware');
    app.use(express.json(), csrfProtection);
    app.use('/api/auth', require('../routes/authRoutes'));
    app.use('/api/auth', require('../routes/googleAuthRoutes'));
    const post = (route, body, options = {}) => request(app, route, { method: 'POST', body, ...options });
    async function check(name, task) {
      await task();
      completed++;
      console.log(`ok ${completed} - ${name}`);
    }
    async function challenge(intent = 'login', options = {}) {
      const response = await post('/api/auth/google/challenge', { intent }, options);
      assert.equal(response.status, 200, response.contents);
      assert.match(response.body.nonce, /^[A-Za-z0-9_-]{43}$/);
      return { nonce: response.body.nonce, jar: { ...options.jar, ...response.cookies }, response };
    }
    const submit = (flow, { intent = 'login', claims = {}, body = {}, jar = flow.jar, headers } = {}) =>
      post('/api/auth/google/credential', { credential: googleToken(flow.nonce, claims), intent, ...body }, { jar, headers });
    function addLinkedUser(id, overrides = {}, subject = '110010010010010010001') {
      const user = fixtureUser(id, { email: 'google-fixture@gmail.com', ...overrides });
      state.users.set(id, user);
      state.identities.set(subject, { google_subject: subject, user_id: id, email_at_link: user.email });
      return user;
    }
    async function passwordSignIn(user) {
      const response = await post('/api/auth/login', { email: user.email, password: PASSWORD });
      assert.equal(response.status, 200, response.contents);
      return response.cookies;
    }
    function makeSession(user, { assurance = 1, freshStepUp = false } = {}) {
      const sessionId = crypto.randomUUID();
      const token = jwt.sign({ id: user.id, session_type: 'vv_resume', jti: sessionId }, env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
      state.sessions.set(sessionId, { id: sessionId, user_id: user.id,
        token_hash: crypto.createHash('sha256').update(token).digest('hex'),
        assurance_level: assurance, session_version: user.session_version,
        expires_at: new Date(Date.now() + 3600000), revoked_at: null,
        step_up_verified_at: freshStepUp ? new Date() : null });
      return { jar: { '__Host-vv_resume': token }, sessionId };
    }

    await check('provider is opt-in and its public configuration contains no secret', async () => {
      process.env.GOOGLE_AUTH_ENABLED = 'false';
      const config = await request(app, '/api/auth/providers');
      assert.equal(config.status, 200);
      assert.deepEqual(config.body.google, { enabled: false, client_id: null, registration_enabled: true });
      assert.equal(config.headers['cache-control'], 'no-store');
      assert.equal((await post('/api/auth/google/challenge', { intent: 'login' })).status, 503);
      process.env.GOOGLE_AUTH_ENABLED = 'true';
      const enabled = await request(app, '/api/auth/providers');
      assert.deepEqual(enabled.body.google, { enabled: true, client_id: CLIENT_ID, registration_enabled: true });
      assert(!JSON.stringify(enabled.body).includes(env.JWT_SECRET));
    });

    await check('cross-origin, missing-origin and invalid-intent requests fail before provider work', async () => {
      const before = certificateCalls;
      for (const headers of [{ origin: 'https://evil.invalid', 'sec-fetch-site': 'cross-site' }, { origin: '' }, { 'sec-fetch-site': 'same-site' }]) {
        assert.equal((await post('/api/auth/google/challenge', { intent: 'login' }, { headers })).status, 403);
      }
      assert.equal((await post('/api/auth/google/challenge', { intent: 'admin' })).status, 400);
      assert.equal(certificateCalls, before);
    });

    await check('challenge uses a host-only secure HttpOnly browser cookie and stores only hashes', async () => {
      const flow = await challenge();
      const cookie = flow.response.cookieHeaders.find((value) => value.startsWith('__Host-vv_google='));
      assert(cookie);
      assert.match(cookie, /HttpOnly/);
      assert.match(cookie, /Secure/);
      assert.match(cookie, /SameSite=Lax/);
      assert.match(cookie, /Path=\//);
      assert.doesNotMatch(cookie, /Domain=/);
      assert.equal(flow.response.body.expires_in, 300);
      const persisted = [...state.challenges.values()].at(-1);
      assert.equal(persisted.nonce_hash, crypto.createHash('sha256').update(flow.nonce).digest('hex'));
      assert(!JSON.stringify(persisted).includes(flow.nonce));
      assert(!JSON.stringify(persisted).includes(flow.jar['__Host-vv_google']));
    });

    addLinkedUser(1);
    await check('missing, swapped and duplicated browser bindings cannot use a valid signed credential', async () => {
      const flow = await challenge();
      const before = certificateCalls;
      assert.equal((await submit(flow, { jar: {} })).status, 401);
      assert.equal(certificateCalls, before, 'Missing binding is rejected before Google certificate retrieval.');
      const other = await challenge();
      assert.equal((await submit(flow, { jar: other.jar })).status, 401);
      const duplicated = await submit(flow, { headers: { cookie: `__Host-vv_google=${flow.jar['__Host-vv_google']}; __Host-vv_google=${other.jar['__Host-vv_google']}` } });
      assert.equal(duplicated.status, 401);
    });

    await check('real Google verifier rejects signature, audience, issuer and expired tokens', async () => {
      const invalidClaims = [
        { aud: 'other-app.apps.googleusercontent.com' }, { iss: 'https://evil.invalid' },
        { exp: Math.floor(Date.now() / 1000) - 900 }, { azp: 'different-client' }
      ];
      for (const claims of invalidClaims) {
        const flow = await challenge();
        const denied = await submit(flow, { claims });
        assert.equal(denied.status, 401, JSON.stringify({ claims, response: denied.body }));
      }
      const flow = await challenge();
      const wrongKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
      const credential = googleToken(flow.nonce, {}, wrongKey);
      const denied = await post('/api/auth/google/credential', { intent: 'login', credential }, { jar: flow.jar });
      assert.equal(denied.status, 401);
      assert(!loggedErrors.join('\n').includes(credential), 'Provider errors must not log the raw JWT.');
    });

    await check('required identity claims and nonce cannot be omitted or weakened', async () => {
      const invalidClaims = [
        { sub: undefined }, { sub: '' }, { sub: 'x'.repeat(256) }, { sub: '\u0000invalid' },
        { email_verified: false }, { email_verified: 'true' }, { email: undefined }, { email: 'invalid' },
        { nonce: undefined }, { nonce: 'x'.repeat(43) }, { iat: Math.floor(Date.now() / 1000) + 600 }
      ];
      for (const claims of invalidClaims) {
        const response = await submit(await challenge(), { claims });
        assert.equal(response.status, 401, JSON.stringify({ claims, response: response.body }));
      }
    });

    await check('expired, wrong-purpose and replayed challenges cannot issue a session', async () => {
      const expired = await challenge();
      state.challenges.get(crypto.createHash('sha256').update(expired.nonce).digest('hex')).expires_at = new Date(Date.now() - 1000);
      assert.equal((await submit(expired)).status, 401);
      const wrongPurpose = await challenge('signup');
      assert.equal((await submit(wrongPurpose)).status, 401);
      const once = await challenge();
      assert.equal((await submit(once)).status, 200);
      const count = state.sessions.size;
      assert.equal((await submit(once)).status, 401);
      assert.equal(state.sessions.size, count);
    });

    await check('linked identity signs in with existing cookies, role and session service', async () => {
      const before = signInHooks.length;
      const signedIn = await submit(await challenge());
      assert.equal(signedIn.status, 200, signedIn.contents);
      assert.equal(signedIn.body.user.id, 1);
      assert.equal(signedIn.body.user.role, 'viewer');
      assert.equal(signedIn.body.token, undefined);
      assert(signedIn.cookies['__Host-vv_resume']);
      assert(signedIn.cookies.vv_session);
      assert.equal(signInHooks.length, before + 1);
      const me = await request(app, '/api/auth/me', { jar: signedIn.cookies });
      assert.equal(me.status, 200, me.contents);
      assert.equal(me.body.user.id, 1);
    });

    await check('Google subject stays the account key when its email changes', async () => {
      const signedIn = await submit(await challenge(), { claims: { email: 'changed-address@gmail.com' } });
      assert.equal(signedIn.status, 200);
      assert.equal(signedIn.body.user.id, 1);
      assert.equal(state.users.get(1).email, 'google-fixture@gmail.com', 'Google sign-in does not silently rewrite the local account email.');
    });

    await check('unlinked matching email never takes over or duplicates an existing account', async () => {
      const count = state.users.size;
      for (const intent of ['login', 'signup']) {
        const response = await submit(await challenge(intent), { intent, claims: { sub: '220020020020020020002' }, body: { confirm_privacy: true } });
        assert.equal(response.status, 409, response.contents);
        assert.equal(response.body.code, 'GOOGLE_LINK_REQUIRED');
      }
      assert.equal(state.users.size, count);
      assert.equal(state.identities.has('220020020020020020002'), false);
    });

    await check('new accounts require signup intent, registration enablement and boolean privacy consent', async () => {
      const claims = { sub: '330030030030030030003', email: 'new-fixture@gmail.com' };
      assert.equal((await submit(await challenge(), { claims })).status, 404);
      process.env.ALLOW_PUBLIC_GOOGLE_REGISTRATION = 'false';
      assert.equal((await post('/api/auth/google/challenge', { intent: 'signup' })).status, 404);
      process.env.ALLOW_PUBLIC_GOOGLE_REGISTRATION = 'true';
      for (const consent of [undefined, false, 'true']) {
        const response = await submit(await challenge('signup'), { intent: 'signup', claims, body: { confirm_privacy: consent } });
        assert.equal(response.status, 400, response.contents);
      }
      const started = await challenge('signup');
      process.env.ALLOW_PUBLIC_GOOGLE_REGISTRATION = 'false';
      assert.equal((await submit(started, { intent: 'signup', claims, body: { confirm_privacy: true } })).status, 404,
        'Disabling signup after the challenge is issued still blocks account creation.');
      process.env.ALLOW_PUBLIC_GOOGLE_REGISTRATION = 'true';
    });

    await check('verified Google signup and unverified password signup have independent opt-ins', async () => {
      process.env.ALLOW_PUBLIC_CUSTOMER_REGISTRATION = 'false';
      process.env.ALLOW_PUBLIC_GOOGLE_REGISTRATION = 'true';
      let config = await request(app, '/api/auth/providers');
      assert.equal(config.body.registration_enabled, false);
      assert.equal(config.body.google.registration_enabled, true);
      const claims = { sub: '880080080080080080008', email: 'verified-independent@gmail.com' };
      const created = await submit(await challenge('signup'), { intent: 'signup', claims, body: { confirm_privacy: true } });
      assert.equal(created.status, 200, created.contents);
      assert.equal(created.body.user.role, 'viewer');
      const passwordBody = { name: 'Independent Buyer', email: 'mail-independent@example.invalid', password: PASSWORD, confirm_privacy: true };
      assert.equal((await post('/api/auth/customer-register', passwordBody)).status, 404,
        'Enabling verified Google signup must not open the password signup endpoint.');
      assert.equal([...state.users.values()].some((user) => user.email === passwordBody.email), false);

      process.env.ALLOW_PUBLIC_CUSTOMER_REGISTRATION = 'true';
      process.env.ALLOW_PUBLIC_GOOGLE_REGISTRATION = 'false';
      config = await request(app, '/api/auth/providers');
      assert.equal(config.body.registration_enabled, true);
      assert.equal(config.body.google.registration_enabled, false);
      assert.equal((await post('/api/auth/google/challenge', { intent: 'signup' })).status, 404);
      const passwordCreated = await post('/api/auth/customer-register', passwordBody);
      assert.equal(passwordCreated.status, 200, `The legacy password registration opt-in retains its separate behavior: ${passwordCreated.contents}`);
      delete process.env.ALLOW_PUBLIC_GOOGLE_REGISTRATION;
      assert.equal((await post('/api/auth/google/challenge', { intent: 'signup' })).status, 404,
        'Missing Google signup configuration fails closed even when password signup is enabled.');
      process.env.ALLOW_PUBLIC_GOOGLE_REGISTRATION = 'true';
    });

    await check('new Google registration is viewer-only and third-party email ownership needs separate verification', async () => {
      const claims = { sub: '330030030030030030003', email: 'new-fixture@gmail.com' };
      const privileged = await submit(await challenge('signup'), { intent: 'signup', claims, body: { confirm_privacy: true, role: 'super_admin', permissions: ['MANAGE_USERS'] } });
      assert.equal(privileged.status, 400);
      const thirdParty = await submit(await challenge('signup'), { intent: 'signup', claims: { sub: '440040040040040040004', email: 'buyer@example.invalid' }, body: { confirm_privacy: true } });
      assert.equal(thirdParty.status, 400);
      assert.equal(thirdParty.body.code, 'GOOGLE_EMAIL_VERIFICATION_REQUIRED');
      const created = await submit(await challenge('signup'), { intent: 'signup', claims, body: { confirm_privacy: true } });
      assert.equal(created.status, 200, created.contents);
      const user = state.users.get(created.body.user.id);
      assert.equal(user.role, 'viewer');
      assert.deepEqual(JSON.parse(user.permissions), []);
      assert.equal(await bcrypt.compare(PASSWORD, user.password), false);
      assert.match(user.password, /^\$2/);
    });

    await check('duplicate concurrent signup is serialized without duplicate users', async () => {
      const claims = { sub: '550050050050050050005', email: 'concurrent-fixture@gmail.com' };
      const first = await challenge('signup');
      const second = await challenge('signup');
      const result = await Promise.all([first, second].map((flow) => submit(flow, { intent: 'signup', claims, body: { confirm_privacy: true } })));
      for (const response of result) assert.equal(response.status, 200, response.contents);
      assert.equal(result[0].body.user.id, result[1].body.user.id);
      assert.equal([...state.users.values()].filter((row) => row.email === claims.email).length, 1);
      assert.equal(state.namedLocks.size, 0);
    });

    await check('password and Google signup share one email-registration lock', async () => {
      const claims = { sub: '770070070070070070007', email: 'mixed-method@gmail.com' };
      const flow = await challenge('signup');
      const responses = await Promise.all([
        submit(flow, { intent: 'signup', claims, body: { confirm_privacy: true } }),
        post('/api/auth/customer-register', { name: 'Mixed Method Buyer', email: claims.email,
          password: PASSWORD, confirm_privacy: true })
      ]);
      assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409], responses.map((response) => response.contents).join('\n'));
      assert.equal([...state.users.values()].filter((row) => row.email === claims.email).length, 1);
      assert.equal(state.namedLocks.size, 0);
    });

    await check('inactive, deleted, suspended, reset-required, invited and locked users remain blocked', async () => {
      const user = state.users.get(1);
      const baseline = structuredClone(user);
      for (const change of [{ active: 0 }, { deleted_at: new Date() }, { account_status: 'SUSPENDED' }, { account_status: 'DISABLED' },
        { account_status: 'TERMINATED' }, { account_status: 'INVITED' }, { account_status: 'PASSWORD_RESET_REQUIRED' },
        { account_status: 'LOCKED' }, { locked_until: new Date(Date.now() + 60000) }]) {
        Object.assign(user, baseline, change);
        const count = state.sessions.size;
        const response = await submit(await challenge());
        assert.equal(response.status, 401, JSON.stringify({ change, response: response.body }));
        assert.equal(state.sessions.size, count);
      }
      Object.assign(user, baseline);
    });

    await check('enabled and role-required MFA use the existing challenge without creating a session', async () => {
      const user = state.users.get(1), baseline = structuredClone(user);
      for (const change of [{ mfa_enabled: 1 }, { role: 'admin', mfa_enabled: 0 }]) {
        Object.assign(user, baseline, change);
        const count = state.sessions.size;
        const response = await submit(await challenge());
        assert.equal(response.status, 202, response.contents);
        assert.equal(response.body.mfa_required, true);
        assert.equal(response.body.mfa_setup_required, !change.mfa_enabled);
        assert.match(response.body.challenge_token, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(state.sessions.size, count);
        assert.equal(state.mfaChallenges.at(-1).sessionVersion, user.session_version);
        assert(!response.cookies['__Host-vv_resume'], 'No usable session is set before MFA completion.');
      }
      Object.assign(user, baseline);
    });

    await check('forced password-change response is preserved for linked Google users', async () => {
      const user = state.users.get(1);
      user.password_reset_required = 1;
      const response = await submit(await challenge());
      assert.equal(response.status, 200);
      assert.equal(response.body.requires_password_change, true);
      user.password_reset_required = 0;
    });

    await check('linking needs the same own authenticated browser session and current password', async () => {
      state.users.set(2, fixtureUser(2, { email: 'second@gmail.com' }));
      assert.equal((await post('/api/auth/google/challenge', { intent: 'link' })).status, 401);
      assert.equal((await post('/api/auth/google/challenge', { intent: 'link' }, { headers: { authorization: 'Bearer vv_api_fixture' } })).status, 401);
      const user = state.users.get(2);
      const firstSession = makeSession(user);
      const flow = await challenge('link', { jar: firstSession.jar });
      const claims = { sub: '660060060060060060006', email: user.email };
      const wrongPassword = await submit(flow, { intent: 'link', claims, body: { current_password: 'Wrong-synthetic-password' } });
      assert.equal(wrongPassword.status, 400);
      assert.equal(wrongPassword.body.code, 'GOOGLE_PASSWORD_INVALID');
      const otherSession = makeSession(user);
      const switched = await submit(flow, { intent: 'link', claims, body: { current_password: PASSWORD }, jar: { ...flow.jar, ...otherSession.jar } });
      assert.equal(switched.status, 401, 'A different authenticated session cannot reuse a link challenge.');
      const success = await submit(flow, { intent: 'link', claims, body: { current_password: PASSWORD } });
      assert.equal(success.status, 200, success.contents);
      assert.equal(success.body.linked, true);
      assert.equal(state.identities.get(claims.sub).user_id, user.id);
      const status = await request(app, '/api/auth/google/link', { jar: firstSession.jar });
      assert.deepEqual(status.body, { linked: true, email: user.email });
    });

    await check('impersonation and another Google email cannot alter the linked identity', async () => {
      const own = makeSession(state.users.get(1));
      const impersonated = await post('/api/auth/google/challenge', { intent: 'link' }, { jar: own.jar, headers: { 'x-fixture-impersonation': 'true' } });
      assert.equal(impersonated.status, 401);
      const flow = await challenge('link', { jar: own.jar });
      const mismatch = await submit(flow, { intent: 'link', claims: { email: 'other-owner@gmail.com' }, body: { current_password: PASSWORD } });
      assert.equal(mismatch.status, 400);
      assert.equal(mismatch.body.code, 'GOOGLE_EMAIL_MISMATCH');
      assert.equal(state.identities.get('110010010010010010001').user_id, 1);
    });

    await check('Google connection management rejects valid bearer credentials and requires cookies', async () => {
      const jar = await passwordSignIn(state.users.get(1));
      const headers = { authorization: `Bearer ${jar.vv_session}` };
      assert.equal((await request(app, '/api/auth/me', { headers })).status, 200,
        'The fixture bearer is valid for existing API authentication.');
      assert.equal((await post('/api/auth/google/challenge', { intent: 'link' }, { headers })).status, 401);
      assert.equal((await post('/api/auth/google/challenge', { intent: 'link' }, { headers, jar })).status, 401,
        'Adding cookies cannot make an Authorization-bearing link request interactive.');
      assert.equal((await request(app, '/api/auth/google/link', { headers })).status, 401);
      assert.equal((await request(app, '/api/auth/google/link', {
        method: 'DELETE', headers, body: { current_password: PASSWORD }
      })).status, 401);
      assert.equal(state.identities.get('110010010010010010001').user_id, 1);
    });

    await check('MFA-protected account linking requires a fresh step-up', async () => {
      const user = state.users.get(1), baseline = structuredClone(user);
      user.mfa_enabled = 1;
      const normal = makeSession(user, { assurance: 2 });
      const denied = await post('/api/auth/google/challenge', { intent: 'link' }, { jar: normal.jar });
      assert.equal(denied.status, 403);
      assert.equal(denied.body.code, 'STEP_UP_REQUIRED');
      const fresh = makeSession(user, { assurance: 3, freshStepUp: true });
      const flow = await challenge('link', { jar: fresh.jar });
      assert.equal((await submit(flow, { intent: 'link', body: { current_password: PASSWORD } })).status, 200);
      Object.assign(user, baseline);
    });

    await check('disconnect preserves password access and invalidates concurrent old Google proofs', async () => {
      const user = state.users.get(2);
      const current = makeSession(user);
      const other = makeSession(user);
      const denied = await request(app, '/api/auth/google/link', { method: 'DELETE', jar: current.jar, body: { current_password: 'wrong' } });
      assert.equal(denied.status, 400);
      const pendingFlow = await challenge();
      let entered;
      let resume;
      const reachedSessionWrite = new Promise((resolve) => { entered = resolve; });
      const gate = new Promise((resolve) => { resume = resolve; });
      state.pauseNextSession = { entered, gate };
      const pendingLogin = submit(pendingFlow, { claims: { sub: '660060060060060060006', email: user.email } });
      let timeout;
      try {
        await Promise.race([reachedSessionWrite, new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Concurrent Google login never reached the session insertion.')), 2000);
        })]);
      } finally { clearTimeout(timeout); }
      const result = await request(app, '/api/auth/google/link', { method: 'DELETE', jar: current.jar, body: { current_password: PASSWORD } });
      resume();
      const racedLogin = await pendingLogin;
      assert.equal(result.status, 200, result.contents);
      assert.equal(result.body.linked, false);
      assert.equal(state.identities.has('660060060060060060006'), false);
      assert(state.sessions.get(other.sessionId).revoked_at);
      assert.equal(state.sessions.get(current.sessionId).revoked_at, null);
      assert.equal((await request(app, '/api/auth/me', { jar: current.jar })).status, 200);
      assert.equal((await request(app, '/api/auth/me', { jar: racedLogin.cookies })).status, 401,
        'A credential loaded before disconnect cannot create a usable session after the account version changes.');
      await passwordSignIn(user);
    });

    await check('provider and database outages fail closed without leaking tokens', async () => {
      const flow = await challenge();
      providerOffline = true;
      const response = await submit(flow);
      providerOffline = false;
      assert.equal(response.status, 503);
      assert.equal(response.body.code, 'GOOGLE_PROVIDER_UNAVAILABLE');
      const count = state.sessions.size;
      state.storageOffline = true;
      const outage = await submit(flow);
      state.storageOffline = false;
      assert.equal(outage.status, 503);
      assert.equal(state.sessions.size, count);
      assert(!loggedErrors.join('\n').includes(flow.nonce));
    });

    assert(certificateCalls > 20, 'Tests must exercise the official verifier, not a fabricated identity return.');
    assert.equal(state.namedLocks.size, 0);
    console.log(`Google auth regression passed: ${completed} behavioral scenarios; real RSA/JWT verification, isolated SQL/session fixtures, no external requests.`);
  } finally {
    Module._load = previousLoad;
    OAuth2Client.prototype.getFederatedSignonCertsAsync = previousCertificates;
    console.error = previousConsoleError;
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
