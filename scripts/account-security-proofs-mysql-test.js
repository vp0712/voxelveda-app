'use strict';

// Use the real routes and InnoDB with synthetic accounts and an email stub.
const assert = require('node:assert/strict');
const { randomBytes, createHash } = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const bcrypt = require('bcryptjs');
const db = require('../config/databaseConfig').buildDatabaseConfig(process.env).options;
if (process.env.NODE_ENV !== 'test' || process.env.REPAIR_DB_TEST !== 'true' ||
    db.database !== 'voxelveda_repair_test' || !['127.0.0.1', 'localhost', '::1', 'mysql'].includes(db.host)) {
  throw new Error('Account security proof requires the disposable local voxelveda_repair_test database.');
}
const origin = 'https://app.voxelveda.com';
Object.assign(process.env, {
  NODE_ENV: 'test', PUBLIC_APP_URL: origin, ALLOWED_ORIGINS: origin, RATE_LIMIT_STORE: 'memory',
  JWT_SECRET: randomBytes(48).toString('hex'), MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex')
});
const links = new Map();
require('../services/securityEmailService').queueSecurityLink = async ({ user, token, type }) => {
  assert.match(user.email, /@example\.invalid$/);
  links.set(user.id, { token, type });
  return { accepted: [user.email] };
};
const pool = require('../config/db');
const { issueToken } = require('../services/authActionTokenService');
const { createAuthenticatedSession } = require('../services/authSessionService');
const { markSessionStepUp } = require('../services/sessionService');
const { totp } = require('../services/mfaService')._test;
const digest = token => createHash('sha256').update(token).digest('hex');
const formerPassword = 'Harbour!Cloud-Willow7';
const newPassword = 'Rivers!Blue-Clock9';
let port;
let testAddress = 0;

function request(path, { body, cookie, crossSite = false } = {}) {
  const bytes = body === undefined ? null : JSON.stringify(body);
  const headers = { Host: 'app.voxelveda.com', 'X-Forwarded-Proto': 'https', Origin: crossSite ? 'https://outside.invalid' : origin,
    'X-Forwarded-For': `192.0.2.${++testAddress}` };
  if (cookie) headers.Cookie = cookie;
  if (bytes !== null) headers['Content-Type'] = 'application/json';
  return new Promise((resolve, reject) => {
    const outgoing = http.request({ hostname: '127.0.0.1', port, path, method: bytes === null ? 'GET' : 'POST', headers }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', part => { text += part; });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const data = response.headers['content-type']?.includes('application/json') ? JSON.parse(text) : {};
          const cookies = response.headers['set-cookie'] || [];
          resolve({ status: response.statusCode, data, cookies, jar: cookies.map(value => value.split(';')[0]).filter(value => !value.endsWith('=')).join('; ') });
        } catch (error) { reject(error); }
      });
    });
    outgoing.setTimeout(15000, () => outgoing.destroy(new Error('HTTP fixture timed out')));
    outgoing.on('error', reject);
    outgoing.end(bytes);
  });
}
const auth = (route, body, cookie) => request('/api/auth' + route, { body, cookie });
function status(result, code) {
  assert.equal(result.status, code, result.data.code || result.data.message || 'Unexpected HTTP status');
  return result;
}
const login = (user, password = formerPassword) => auth('/login', { email: user.email, password });
const reset = token => auth('/password-reset/complete', { token, password: newPassword });
const issueReset = user => issueToken({ userId: user.id, type: 'PASSWORD_RESET' });
const validSession = (cookie, code = 200) => auth('/me', undefined, cookie).then(result => status(result, code));

async function fixtureUser(role = 'staff', { accountStatus = 'ACTIVE', active = 1, mfaEnabled = 0 } = {}) {
  const key = 'proof-' + randomBytes(8).toString('hex');
  const email = `${key}@example.invalid`;
  const [result] = await pool.query(`INSERT INTO users (name,username,email,password,role,permissions,active,account_status,mfa_enabled)
    VALUES ('Proof Test',?,?,?,?, '[]',?,?,?)`, [key,email,await bcrypt.hash(formerPassword, 4),role,active,accountStatus,mfaEnabled]);
  return { id: result.insertId,email,role,session_version: 1,mfa_enabled: mfaEnabled,permissions: [] };
}

async function adminSession() {
  const user = await fixtureUser('super_admin', { mfaEnabled: 1 });
  const cookies = [];
  const session = await createAuthenticatedSession({ user, assuranceLevel: 2,
    req: { secure: true, headers: {}, ip: '127.0.0.1', get: () => 'AUTH PROOF FIXTURE' },
    res: { cookie: (name, value) => cookies.push(`${name}=${value}`) } });
  assert.equal(await markSessionStepUp(user.id,session.sessionId), true);
  return { ...user, jar: cookies.join('; ') };
}

async function checkPasswordChanges() {
  const user = await fixtureUser();
  const original = status(await login(user), 200);
  const oldReset = await issueReset(user);
  status(await auth('/mfa/enroll/start', { current_password: formerPassword }, original.jar), 200);
  status(await auth('/change-password', { current_password: formerPassword, new_password: newPassword }, original.jar), 200);
  await validSession(original.jar, 401);
  status(await reset(oldReset), 400);
  const [[proof]] = await pool.query('SELECT revoked_at FROM auth_action_tokens WHERE token_hash=?', [digest(oldReset)]);
  const [[pending]] = await pool.query('SELECT pending_secret_ciphertext FROM user_mfa_totp WHERE user_id=?', [user.id]);
  assert.ok(proof.revoked_at);
  assert.equal(pending.pending_secret_ciphertext, null);
  status(await login(user, newPassword), 200);

  const expired = await issueReset(user);
  await pool.query('UPDATE auth_action_tokens SET expires_at=NOW()-INTERVAL 1 SECOND WHERE token_hash=?', [digest(expired)]);
  status(await reset(expired), 400);
  const legacy = await issueReset(user);
  await pool.query('UPDATE auth_action_tokens SET issued_session_version=NULL WHERE token_hash=?', [digest(legacy)]);
  status(await reset(legacy), 400);
  const stale = await issueReset(user);
  const [[state]] = await pool.query('SELECT session_version FROM users WHERE id=?', [user.id]);
  await pool.query('UPDATE users SET session_version=session_version+1 WHERE id=?', [user.id]);
  assert.equal(await createAuthenticatedSession({ user: { ...user, session_version: state.session_version }, assuranceLevel: 1,
    req: { secure: true, headers: {}, get: () => 'AUTH PROOF FIXTURE' }, res: { cookie: () => assert.fail('Stale session wrote cookies') } }), null);
  status(await reset(stale), 400);
  const fresh = await issueReset(user);
  const attempts = await Promise.all([reset(fresh), reset(fresh)]);
  assert.deepEqual(attempts.map(value => value.status).sort(), [200,400]);
  status(await reset(fresh), 400);
  status(await login(user, newPassword), 200);
}

async function checkMfaAndAccountState(admin) {
  const staff = await fixtureUser('admin');
  const setupLogin = status(await login(staff), 202);
  assert.match(setupLogin.cookies.find(value => value.startsWith('__Host-vv_mfa=')), /Max-Age=300; Path=\/; Expires=.*; HttpOnly; Secure; SameSite=Strict/);
  status(await request('/API/AUTH/MFA/setup/start', { body: {}, cookie: setupLogin.jar, crossSite: true }), 403);
  const [first, second] = await Promise.all([auth('/mfa/setup/start', {}, setupLogin.jar), auth('/mfa/setup/start', {}, setupLogin.jar)]);
  const secret = status(first,200).data.manual_key;
  assert.equal(status(second,200).data.manual_key,secret);
  const normalQuery = pool.query;
  let failedTelemetry = 0;
  pool.query = function (sql, params) {
    if ((sql.startsWith('UPDATE users SET failed_login_count = 0') && params?.[0] === staff.id) ||
        (sql.includes('INSERT INTO security_events') && params?.[1] === staff.id && params?.[2] === 'MFA_ENABLED')) {
      failedTelemetry++;
      return Promise.reject(Object.assign(new Error('Synthetic telemetry outage'), { code: 'TEST_TELEMETRY_OFFLINE' }));
    }
    return normalQuery.call(this, sql, params);
  };
  let answers;
  try {
    const confirm = () => auth('/mfa/setup/confirm', { code: totp(secret) }, setupLogin.jar);
    answers = await Promise.all([confirm(), confirm()]);
  } finally { pool.query = normalQuery; }
  assert.deepEqual(answers.map(value => value.status).sort(),[200,400]);
  assert.equal(failedTelemetry, 2, 'Committed enrollment responds even when both sign-in telemetry writes fail');
  const enrolled = answers.find(value => value.status === 200);
  assert.equal(enrolled.data.recovery_codes.length, 10);
  await validSession(enrolled.jar);
  status(await auth('/mfa/enroll/start', { current_password: formerPassword }, enrolled.jar), 409);
  const challenge = status(await login(staff),202);
  status(await auth('/mfa/verify', { challenge_token: challenge.data.challenge_token, code: totp(secret) }), 400);
  const verify = () => auth('/mfa/verify', { code: enrolled.data.recovery_codes[0] }, challenge.jar);
  const outcomes = await Promise.all([verify(),verify()]);
  assert.deepEqual(outcomes.map(value => value.status).sort(),[200,400]);
  const newChallenge = status(await login(staff),202);
  status(await auth('/mfa/verify', { code: enrolled.data.recovery_codes[0] }, newChallenge.jar),400);
  const expired = status(await login(staff),202);
  await pool.query('UPDATE mfa_login_challenges SET expires_at=NOW()-INTERVAL 1 SECOND WHERE user_id=? AND used_at IS NULL',[staff.id]);
  status(await auth('/mfa/verify', { code: enrolled.data.recovery_codes[1] }, expired.jar),400);

  const oldReset = await issueReset(staff);
  const oldMfa = status(await login(staff),202);
  status(await request(`/api/users/${staff.id}/reset-password`, { body: { reason:'Synthetic forced recovery proof' }, cookie:admin.jar }),200);
  const forcedReset = links.get(staff.id);
  assert.equal(forcedReset.type,'PASSWORD_RESET');
  await validSession(enrolled.jar,401);
  status(await reset(oldReset),400);
  status(await auth('/mfa/verify', { code: enrolled.data.recovery_codes[1] }, oldMfa.jar),400);
  status(await login(staff),401);
  status(await reset(forcedReset.token),200);
  const resumed = status(await login(staff,newPassword),202);
  const session = status(await auth('/mfa/verify',{ code:enrolled.data.recovery_codes[1] },resumed.jar),200);
  await validSession(session.jar);

  const suspendedReset = await issueReset(staff);
  const suspendedMfa = status(await login(staff,newPassword),202);
  status(await request(`/api/users/${staff.id}/account-state`,{ body:{ state:'SUSPENDED',reason:'Synthetic account suspension proof' },cookie:admin.jar }),200);
  await validSession(session.jar,401);
  status(await reset(suspendedReset),400);
  status(await auth('/mfa/verify',{ code:enrolled.data.recovery_codes[2] },suspendedMfa.jar),400);
  assert.equal(await issueReset(staff), null);
  status(await request(`/api/users/${staff.id}/account-state`,{ body:{ state:'ACTIVE',reason:'Synthetic account restoration proof' },cookie:admin.jar }),200);
  status(await reset(suspendedReset),400);
  status(await auth('/mfa/verify',{ code:enrolled.data.recovery_codes[2] },suspendedMfa.jar),400);
}

async function checkInvitationsAndCounter() {
  const user = await fixtureUser('viewer',{ accountStatus:'INVITED',active:0 });
  const token = await issueToken({ userId:user.id,type:'INVITE' });
  assert.equal(await issueReset(user),null);
  const accept = () => auth('/invitation/accept',{ token,password:newPassword });
  const outcomes = await Promise.all([accept(),accept()]);
  assert.deepEqual(outcomes.map(result => result.status).sort(),[200,400]);
  const [[verification]] = await pool.query('SELECT email,method FROM customer_email_verifications WHERE user_id=?',[user.id]);
  assert.deepEqual(verification, { email:user.email,method:'INVITE' });
  status(await login(user,newPassword),200);

  const ordinary = await fixtureUser();
  const fail = () => login(ordinary,'Wrong synthetic password');
  const first = await Promise.all(Array.from({ length: 8 },fail));
  first.forEach(result => status(result,401));
  const loadStats = async () => (await pool.query('SELECT failed_login_count,locked_until>NOW() AS locked FROM users WHERE id=?',[ordinary.id]))[0][0];
  assert.equal((await loadStats()).failed_login_count,8);
  const remaining = await Promise.all([fail(),fail()]);
  remaining.forEach(result => status(result,401));
  assert.deepEqual(await loadStats(),{ failed_login_count:10,locked:1 });
  status(await login(ordinary),401);
  const fresh = await issueReset(ordinary);
  status(await reset(fresh),200);
  status(await login(ordinary,newPassword),200);
  assert.equal((await loadStats()).failed_login_count,0);
}

async function checkLegacyResetFlag() {
  const user = await fixtureUser();
  const existing = status(await login(user), 200);
  const token = await require('../services/apiTokenService').createApiToken({
    user: { ...user, permissions: ['VIEW_ATTENDANCE'] }, name: 'Synthetic legacy reset fixture',
    scopes: ['VIEW_ATTENDANCE'], expiresAt: new Date(Date.now() + 600000), createdBy: user.id
  });
  await pool.query('UPDATE users SET password_reset_required=1 WHERE id=?', [user.id]);
  status(await login(user), 401);
  await validSession(existing.jar, 401);
  assert.equal(await require('../services/apiTokenService').authenticateApiToken(token.token, {}), null);
  const directSession = await createAuthenticatedSession({ user, req: { secure: true, headers: {}, get: () => 'AUTH PROOF FIXTURE' },
    res: { cookie: () => assert.fail('Reset-required account issued a session') } });
  assert.equal(directSession, null);
  const recovery = await issueReset(user);
  assert.ok(recovery, 'An active legacy account can still request password recovery');
  status(await reset(recovery), 200);
  status(await login(user, newPassword), 200);
}

async function main() {
  assert.equal((await pool.query('SELECT DATABASE() AS name'))[0][0].name,db.database);
  await require('../services/retainedMigrationRunner').runRetainedMigrations({pool,logger:{info(){},log(){},warn(){},error(){}}});
  await require('../services/securitySchema').ensureSecuritySchema();
  const server = require('../app').listen(0,'127.0.0.1');
  await once(server,'listening');
  port = server.address().port;
  try {
    await checkPasswordChanges();
    await checkMfaAndAccountState(await adminSession());
    await checkInvitationsAndCounter();
    await checkLegacyResetFlag();
    console.log('PASS real MySQL and HTTP password reset and invitation, stale and replayed proofs, parallel MFA and login attempts, forced reset and legacy reset flags, recovery-code delivery during telemetry failure, suspension and session generation.');
  } finally { await new Promise(resolve => server.close(resolve)); }
}
main().catch(error=>{ console.error(error); process.exitCode=1; }).finally(()=>pool.end());
