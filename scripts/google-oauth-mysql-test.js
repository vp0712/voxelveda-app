'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const { once } = require('node:events');
const dbConfig = require('../config/databaseConfig').buildDatabaseConfig(process.env).options;
assert.equal(process.env.NODE_ENV, 'test');
assert.equal(process.env.REPAIR_DB_TEST, 'true');
assert.equal(dbConfig.database, 'voxelveda_repair_test');
assert(['127.0.0.1', 'localhost', '::1', 'mysql'].includes(dbConfig.host));

const prefix = `oauth_${crypto.randomBytes(6).toString('hex')}`;
const pool = require('../config/db');
const app = express();
const api = '/api/auth/google';
const password = 'Synthetic-SignIn_Form-407!';
const claims = new Map();
let origin;
let server;

function remember(jar, response) {
  for (const cookie of response.headers.getSetCookie()) {
    const [pair] = cookie.split(';');
    const i = pair.indexOf('=');
    if (i < 0) continue;
    if (pair.slice(i + 1)) jar.set(pair.slice(0, i), pair.slice(i + 1));
    else jar.delete(pair.slice(0, i));
  }
}

async function request(path, { jar, data, update = true, from = origin } = {}) {
  const headers = data === undefined ? {} : { 'Content-Type': 'application/json', Origin: from };
  if (jar?.size) headers.Cookie = [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
  const response = await fetch(origin + path, { method: data === undefined ? 'GET' : 'POST', headers,
    body: data === undefined ? undefined : JSON.stringify(data), redirect: 'manual', signal: AbortSignal.timeout(20000) });
  if (jar && update) remember(jar, response);
  const json = response.headers.get('content-type')?.includes('application/json') ? await response.json() : null;
  return { status: response.status, json, location: response.headers.get('location'), cookies: response.headers.getSetCookie() };
}

async function start(intent, jar = new Map(), data = {}) {
  const response = await request(`${api}/${intent}/start`, { jar, data });
  assert.equal(response.status, 200, response.json?.message);
  const url = new URL(response.json.authorization_url);
  assert.equal(url.origin, 'https://accounts.google.com');
  assert(response.cookies.some(cookie => cookie.startsWith('vv_google_flow=') && cookie.includes('HttpOnly') && cookie.includes('SameSite=Lax')));
  return { state: url.searchParams.get('state'), jar };
}

function callback(flow, code, error) {
  const query = new URLSearchParams({ state: flow.state, ...(code ? { code } : {}), ...(error ? { error } : {}) });
  return request(`${api}/callback?${query}`, { jar: flow.jar });
}

function identity(name, email = `${prefix}.${name}@gmail.com`) {
  const value = { subject: `${prefix}_${name}`, email, name: `Synthetic ${name}`, authoritativeEmail: true };
  claims.set(name, value);
  return value;
}

async function seed(name, passwordHash, role = 'viewer') {
  const email = `${prefix}.${name}@gmail.com`;
  const [result] = await pool.query('INSERT INTO users(name,username,email,password,role,active,permissions,account_status,password_reset_required) VALUES(?,?,?,?,?,1,JSON_ARRAY(),\'ACTIVE\',0)',
    [`Synthetic ${name}`, `${prefix}_${name}`, email, passwordHash, role]);
  return { id: result.insertId, email };
}

async function run() {
  const [[current]] = await pool.query('SELECT DATABASE() AS db');
  assert.equal(current.db, 'voxelveda_repair_test');
  await require('../services/userLifecycleService').ensureUserLifecycleSchema();
  await require('../services/securitySchema').ensureSecuritySchema();
  const [[column]] = await pool.query("SELECT EXTRA AS extra FROM information_schema.columns WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME='id'");
  if (!column.extra.includes('auto_increment')) await pool.query('ALTER TABLE users MODIFY COLUMN id INT NOT NULL AUTO_INCREMENT');

  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, {
    PUBLIC_APP_URL: origin, ALLOWED_ORIGINS: origin, COOKIE_DOMAIN: '', JWT_SECRET: crypto.randomBytes(48).toString('hex'),
    MFA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'), MFA_REQUIRED_ROLES: 'admin',
    RATE_LIMIT_STORE: 'memory', LOGIN_RATE_LIMIT_MAX: '1000', MFA_RATE_LIMIT_MAX: '1000',
    STEP_UP_RATE_LIMIT_MAX: '1000', CUSTOMER_REGISTRATION_RATE_LIMIT_MAX: '1000', BOT_CHALLENGE_REQUIRED_ENDPOINTS: '',
    GOOGLE_OAUTH_CLIENT_ID: '123456789-syntheticclient.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: crypto.randomBytes(24).toString('base64url'),
    GOOGLE_OAUTH_ENABLED: 'false', ALLOW_PUBLIC_CUSTOMER_REGISTRATION: 'false'
  });
  const oidc = require('../services/googleOidcService');
  let exchanges = 0;
  oidc.exchangeGoogleCode = async (_config, code, proof) => {
    exchanges++;
    assert(oidc.proofPattern.test(proof.verifier) && oidc.proofPattern.test(proof.nonce));
    return claims.get(code) || null;
  };
  const { csrfProtection } = require('../middleware/securityMiddleware');
  app.use(express.json({ limit: '8kb' }), csrfProtection);
  app.use(api, require('../routes/googleAuthRoutes'));
  app.use('/api/auth', require('../routes/authRoutes'));

  assert.deepEqual((await request(`${api}/configuration`)).json, { sign_in_available: false, signup_available: false });
  process.env.GOOGLE_OAUTH_ENABLED = 'true';
  assert.deepEqual((await request(`${api}/configuration`)).json, { sign_in_available: true, signup_available: false });
  assert.equal((await request(`${api}/signup/start`, { data: { confirm_privacy: true } })).status, 403);
  assert.equal((await request(`${api}/login/start`, { from: 'https://other.example', data: {} })).status, 403);

  const passwordHash = await bcrypt.hash(password, 12);
  const owner = await seed('owner', passwordHash);
  const ownerGoogle = identity('owner', owner.email);
  const unlinked = await start('login');
  assert.equal((await callback(unlinked, 'owner')).location, '/auth/google/continue');
  assert.equal((await request(`${api}/finish`, { jar: unlinked.jar, data: {} })).json.code, 'GOOGLE_SIGN_IN_NOT_CONNECTED');

  const ownerJar = new Map();
  const loggedIn = await request('/api/auth/login', { jar: ownerJar, data: { email: owner.email, password } });
  assert.equal(loggedIn.status, 200, loggedIn.json?.message);
  const localOnly = new Map(ownerJar);
  assert.equal((await request(`${api}/link/start`, { jar: ownerJar, data: { password: 'wrong-password' } })).json.code, 'GOOGLE_PASSWORD_INVALID');
  const connection = await start('link', ownerJar, { password, returnTo: '//outside.example/' });
  const callbackJar = new Map([...connection.jar].filter(([name]) => name === 'vv_google_flow'));
  assert.equal((await callback({ ...connection, jar: callbackJar }, 'owner')).location, '/auth/google/continue');
  assert.equal((await request(`${api}/pending`, { jar: callbackJar })).status, 400);
  assert.deepEqual((await request(`${api}/pending`, { jar: connection.jar })).json, { intent: 'link', email: owner.email });
  assert.equal((await request(`${api}/finish`, { jar: connection.jar, data: {} })).json.code, 'GOOGLE_LINK_CONFIRMATION_REQUIRED');
  assert.equal((await request(`${api}/finish`, { jar: connection.jar, data: { confirm_link: true } })).json.redirect_to, '/profile?google=connected');
  assert.equal((await request(`${api}/connection`, { jar: localOnly })).json.linked, true);

  claims.set('owner-changed-email', { ...ownerGoogle, email: `${prefix}.changed@gmail.com` });
  const login = await start('login', new Map(), { returnTo: '/profile?tab=identity' });
  const before = exchanges;
  const replays = await Promise.all([callback(login, 'owner-changed-email'), callback(login, 'owner-changed-email')]);
  assert.equal(exchanges, before + 1);
  assert.equal(replays.filter(result => result.location === '/auth/google/continue').length, 1);
  const loginResult = await request(`${api}/finish`, { jar: login.jar, data: {} });
  assert.equal(loginResult.json.redirect_to, '/profile?tab=identity');
  assert.equal((await request('/api/auth/me', { jar: login.jar })).json.user.id, owner.id);
  assert.equal((await request(`${api}/finish`, { jar: login.jar, data: {} })).json.code, 'GOOGLE_FLOW_EXPIRED');

  assert.equal((await request(`${api}/disconnect`, { jar: login.jar, data: { password: 'incorrect' } })).json.code, 'GOOGLE_PASSWORD_INVALID');
  assert.equal((await request(`${api}/disconnect`, { jar: login.jar, data: { password } })).status, 200);
  assert.equal((await request('/api/auth/me', { jar: localOnly })).status, 401);
  assert.equal((await request('/api/auth/login', { jar: new Map(), data: { email: owner.email, password } })).status, 200);

  const cancelled = await start('login');
  assert.match((await callback(cancelled, null, 'access_denied')).location, /result=cancelled/);
  assert.equal((await request(`${api}/pending`, { jar: cancelled.jar })).status, 400);
  const expired = await start('login');
  await pool.query('UPDATE google_auth_flows SET expires_at=DATE_SUB(NOW(),INTERVAL 1 MINUTE) WHERE state_hash=?', [oidc.hash(expired.state)]);
  assert.match((await callback(expired, 'owner')).location, /result=expired/);

  process.env.ALLOW_PUBLIC_CUSTOMER_REGISTRATION = 'true';
  assert.equal((await request(`${api}/signup/start`, { data: { confirm_privacy: false } })).status, 403);
  const viewerGoogle = identity('new');
  const signups = await Promise.all([start('signup', new Map(), { confirm_privacy: true }), start('signup', new Map(), { confirm_privacy: true })]);
  await Promise.all(signups.map(flow => callback(flow, 'new')));
  const signupResults = await Promise.all(signups.map(flow => request(`${api}/finish`, { jar: flow.jar, data: {} })));
  assert.deepEqual(signupResults.map(result => result.status).sort(), [200, 409]);
  const [users] = await pool.query('SELECT id,role,permissions FROM users WHERE email=?', [viewerGoogle.email]);
  assert.equal(users.length, 1);
  assert.equal(users[0].role, 'viewer');
  assert.deepEqual(typeof users[0].permissions === 'string' ? JSON.parse(users[0].permissions) : users[0].permissions, []);
  const [[link]] = await pool.query('SELECT COUNT(*) AS count FROM google_account_identities WHERE user_id=?', [users[0].id]);
  assert.equal(Number(link.count), 1);
  const stale = await start('login');
  await callback(stale, 'new');
  await pool.query('UPDATE users SET session_version=session_version+1 WHERE id=?', [users[0].id]);
  assert.equal((await request(`${api}/finish`, { jar: stale.jar, data: {} })).json.code, 'GOOGLE_SIGN_IN_DENIED');
  const restricted = await start('login');
  await callback(restricted, 'new');
  await pool.query("UPDATE users SET active=0,account_status='SUSPENDED' WHERE id=?", [users[0].id]);
  assert.equal((await request(`${api}/finish`, { jar: restricted.jar, data: {} })).json.code, 'GOOGLE_SIGN_IN_DENIED');

  const staff = await seed('staff', passwordHash, 'admin');
  const staffGoogle = identity('staff', staff.email);
  await pool.query('INSERT INTO google_account_identities(google_subject,user_id) VALUES(?,?)', [staffGoogle.subject, staff.id]);
  const mfa = await start('login', new Map(), { returnTo: '/profile' });
  await callback(mfa, 'staff');
  const handoff = await request(`${api}/finish`, { jar: mfa.jar, data: {} });
  assert.equal(handoff.json.redirect_to, '/mfa?setup=1&handoff=cookie&returnTo=%2Fprofile');
  assert(handoff.cookies.some(cookie => cookie.startsWith('vv_mfa=') && cookie.includes('HttpOnly') && cookie.includes('SameSite=Strict')));
  assert.equal((await request('/api/auth/me', { jar: mfa.jar })).status, 401);
  assert.equal((await request('/api/auth/mfa/setup/start', { jar: mfa.jar, data: {} })).status, 200);

  console.log('GOOGLE_OAUTH_MYSQL_OK browser-bound callbacks, no email auto-link, same-session explicit link, cancellation and expiry, one concurrent viewer signup, suspension, MFA and password-backed disconnect. No Google provider, email or push receipt was exercised.');
}

run().catch(error => { console.error(error?.code || error?.name, error?.message, error?.stack?.split('\n').slice(1, 4).join('\n')); process.exitCode = 1; })
  .finally(async () => { if (server) await new Promise(resolve => server.close(resolve)); await pool.end(); });
