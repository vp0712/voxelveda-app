const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { IncomingMessage, ServerResponse } = require('node:http');
const { Socket } = require('node:net');
const path = require('node:path');
const Module = require('node:module');
const bcrypt = require('bcryptjs');
const express = require('express');
const jwt = require('jsonwebtoken');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const authController = read('controllers/authController.js');
const loginClient = read('public/login.js');
const loginPage = read('public/login.html');
const session = read('utils/session.js');
const email = read('services/securityEmailService.js');
const schema = read('services/securitySchema.js');

assert(!/res\.json\([\s\S]{0,100}token,/.test(authController), 'login must not return bearer token');
assert(!loginClient.includes("localStorage.setItem('token'"), 'client must not persist auth token');
assert(!loginClient.includes('Login response missing token/user/role.'), 'legacy bearer-token login contract must not return');
assert(loginClient.includes("fetch('/api/auth/me'"), 'cookie login must resolve the authenticated user from /api/auth/me');
assert(loginClient.indexOf('if (data.mfa_required)') < loginClient.indexOf('resolveAuthenticatedUser(data)'), 'MFA challenge must be handled before final user resolution');
assert(loginPage.includes('20260909-secure-session-v2'), 'login page must cache-bust the secure session client');
assert(session.includes("ALLOW_LEGACY_QUERY_TOKENS"), 'legacy query token gate missing');
assert(email.includes("#token="), 'security token must use URL fragment');
assert(!email.includes("queueEmail"), 'raw security token must not enter email queue');
assert(schema.includes('auth_action_tokens'), 'action token schema missing');

async function checkSessionHttpLifecycle() {
  const secret = crypto.randomBytes(32).toString('hex');
  const resumeName = '__Host-vv_resume';
  const email = 'ordinary-employee@example.invalid';
  const password = 'Synthetic-session-passphrase';
  const { tokenHash } = require('../utils/session');
  const { csrfProtection } = require('../middleware/securityMiddleware');
  const user = { id: 56, name: 'Session fixture', email, username: 'fixture-user', password: bcrypt.hashSync(password, 4),
    role: 'staff', active: 1, session_version: 1, account_status: 'ACTIVE', mfa_enabled: 0, permissions: '[]' };
  const sessions = new Map();
  const durableSessions = new Set();
  const hooks = [];
  const start = Date.UTC(2030, 0, 1) / 1000;
  let clock = start;
  let storageOffline = false;
  const env = { NODE_ENV: 'test', JWT_SECRET: secret, JWT_EXPIRES_IN: '8h', PRIVILEGED_SESSION_EXPIRES_IN: '', STEP_UP_TTL_MINUTES: '15',
    ALLOWED_ORIGINS: 'https://app.voxelveda.com', ALLOW_LEGACY_QUERY_TOKENS: 'false', COOKIE_DOMAIN: '.voxelveda.com' };
  const oldEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const prevNow = Date.now;
  Date.now = () => clock * 1000;

  const db = { async query(sql, params = []) {
    if (storageOffline) throw Object.assign(new Error('Test database temporarily offline'), { code: 'TEST_STORAGE_OFFLINE' });
    const query = sql.replace(/\s+/g, ' ').trim();
    if (query.startsWith('INSERT INTO auth_sessions')) {
      assert.match(query, /FROM_UNIXTIME\(\?\)/, 'The database converts the same UTC deadline in its own session timezone.');
      const [id, user_id, hash, assurance_level, session_version, , , expires] = params;
      sessions.set(id, { id, user_id, hash, assurance_level, session_version, expires, expires_at: new Date(expires * 1000) });
      // Resolving the storage operation represents the autocommit boundary.
      // A hook started without awaiting createSession must observe not durable.
      await Promise.resolve();
      durableSessions.add(id);
    } else if (query.startsWith('SELECT id, user_id, assurance_level')) {
      const [id, hash, userId] = params;
      const row = sessions.get(id);
      return [[row].filter((value) => value?.hash === hash && value.user_id === userId && !value.revoked_at && value.expires > clock)];
    } else if (query.startsWith('UPDATE auth_sessions SET revoked_at = NOW()')) {
      const byCredential = query.includes('token_hash');
      const [reason, id, hash, userId] = byCredential ? params : [params[0], params[1], null, params[2]];
      const row = sessions.get(id);
      if (!row || row.revoked_at || row.user_id !== userId || (byCredential && row.hash !== hash)) return [{ affectedRows: 0 }];
      row.revoked_at = new Date(clock * 1000);
      row.revoke_reason = reason;
    } else if (query.includes('FROM users')) {
      const key = params[0];
      return [[user].filter(() => key === email || key === user.id)];
    } else if (query.includes('FROM privileged_access_requests')) return [[]];
    else assert.match(query, /^(UPDATE users |UPDATE auth_sessions SET last_seen_at |INSERT INTO security_events )/, query);
    return [{ affectedRows: 1 }];
  } };

  const originalLoad = Module._load;
  Module._load = function fixtureLoad(request, parent) {
    const target = request.startsWith('.') ? path.resolve(path.dirname(parent.filename), request).replace(/\.js$/, '') : request;
    const root = path.join(__dirname, '..');
    if (target === path.join(root, 'config/db')) return db;
    if (target === path.join(root, 'services/userLifecycleService')) return { ensureUserLifecycleSchema: async () => {} };
    if (target === path.join(root, 'services/securitySchema')) return { ensureSecuritySchema: async () => {} };
    if (target === path.join(root, 'services/securityContextService')) {
      return { loadBreakGlassPermissions: async () => ({ permissions: [] }), resolveImpersonation: async () => null };
    }
    if (target === path.join(root, 'services/botChallengeService')) return { botChallenge: () => (_req, _res, next) => next() };
    if (target === path.join(root, 'middleware/securityMiddleware')) return { csrfProtection, authRateLimit: () => (_req, _res, next) => next() };
    if (target === path.join(root, 'services/deviceNoticeService')) return {
      onSignIn: async (req, id, sessionId) => hooks.push({ signIn: id, session: sessionId,
        durable: durableSessions.has(sessionId), user: sessions.get(sessionId)?.user_id,
        assurance: sessions.get(sessionId)?.assurance_level, priorRequestSession: req.session?.id }),
      onLogout: async ({ user: member, session: active, headers }, options) => hooks.push({ logout: member.id, session: active.id,
        all: options.all, installation: headers?.['x-vv-installation'], revoked: sessions.get(active.id)?.revoke_reason })
    };
    return originalLoad.apply(this, arguments);
  };

  let app;
  function launch() {
    app = express();
    app.use(express.json(), csrfProtection);
    const pageAuth = require('../middleware/pageAuth');
    app.get(['/', '/login'], pageAuth({ signInEntry: true }), (_req, res) => res.send('Sign-in fixture'));
    app.get('/dashboard', pageAuth(), (_req, res) => res.send('Dashboard fixture'));
    app.use('/api/auth', require('../routes/authRoutes'));
  }
  function request(route, { jar = {}, method = 'GET', body, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const socket = new Socket();
      const req = new IncomingMessage(socket);
      const bytes = body ? Buffer.from(JSON.stringify(body)) : null;
      req.url = route;
      req.method = method;
      req.headers = {
        host: 'app.voxelveda.com',
        cookie: Object.entries(jar).map(([name, value]) => name + '=' + value).join('; '),
        origin: 'https://app.voxelveda.com',
        'sec-fetch-site': 'same-origin',
        'x-forwarded-proto': 'https',
        'content-type': 'application/json',
        ...(bytes ? { 'content-length': String(bytes.length) } : {}),
        ...Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]))
      };
      if (bytes) req.push(bytes);
      req.push(null);
      const response = new ServerResponse(req);
      const timeout = setTimeout(() => reject(new Error(`Fixture request timed out: ${route}`)), 2000);
      response.end = (chunk) => {
        clearTimeout(timeout);
        response.finished = true;
        const cookieHeaders = [].concat(response.getHeader('set-cookie') || []);
        const cookies = Object.fromEntries(cookieHeaders.map((value) => value.split(';', 1)[0].split('=')));
        resolve({ status: response.statusCode, location: response.getHeader('location'), contents: String(chunk || ''), cookies, cookieHeaders });
        response.emit('finish');
        socket.destroy();
        return response;
      };
      app.handle(req, response, (error) => {
        clearTimeout(timeout);
        socket.destroy();
        reject(error || new Error(`Unhandled fixture route: ${route}`));
      });
    });
  }
  const jwtBody = (value) => jwt.verify(value, secret, { algorithms: ['HS256'] });
  async function signIn() {
    const beforeHooks = hooks.length;
    const result = await request('/api/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(result.status, 200, result.contents);
    assert.equal(JSON.parse(result.contents).user.id, user.id);
    assert.deepEqual(Object.keys(result.cookies).sort(), [resumeName, 'vv_session']);
    for (const cookie of result.cookieHeaders) {
      assert.match(cookie, /Expires=.*; HttpOnly; Secure; SameSite=Strict/);
      assert.match(cookie, /Path=\//);
    }
    assert.doesNotMatch(result.cookieHeaders.find((cookie) => cookie.startsWith(resumeName + '=')), /Domain=/i,
      'The durable cookie is host-only even when the deployment configures a shared domain for the legacy cookie.');
    const created = jwtBody(result.cookies[resumeName]);
    for (const name of [resumeName,'vv_session']) {
      const header = result.cookieHeaders.find(value => value.startsWith(name + '='));
      const expires = header.match(/(?:^|; )Expires=([^;]+)/)?.[1];
      assert(expires, 'Both credential cookies have an explicit expiry.');
      assert.equal(Date.parse(expires), jwtBody(result.cookies[name]).exp * 1000, 'Cookie expiry and its signed credential use the same UTC deadline.');
    }
    assert.equal(hooks.length, beforeHooks + 1, 'Each completed password login synchronizes its installation once.');
    assert.deepEqual(hooks.at(-1), { signIn: user.id, session: created.jti, durable: true, user: user.id,
      assurance: 1, priorRequestSession: undefined }, 'The shared sign-in hook receives the newly persisted session, not a previous request session.');
    return result.cookies;
  }

  try {
    launch();
    assert.equal((await request('/login')).status, 200, 'Never-signed-in installations see sign-in.');
    const original = await signIn();
    const resume = jwtBody(original[resumeName]);
    const deadline = start + 30 * 86400;
    assert.equal(resume.exp, deadline, 'A stale 8h deployment override must not shorten policy for new ordinary sign-ins.');
    assert.equal(resume.iat, start);
    assert.equal(sessions.get(resume.jti).expires, deadline);
    assert.equal(jwtBody(original.vv_session).exp, start + 900);
    assert.deepEqual((await request('/api/auth/me', { jar: original })).cookies, {});
    assert.equal((await request('/api/auth/me', { headers: { Authorization: 'Bearer ' + original[resumeName] } })).status, 401,
      'A resume credential must never be accepted as a generic API bearer.');
    assert.equal((await request('/api/auth/me', { jar: { vv_resume: original[resumeName] } })).status, 401,
      'A sibling domain cannot install a durable credential over HTTPS.');
    assert.equal((await request('/login?returnTo=%2F%2Fevil.invalid', { jar: original })).location, '/dashboard');
    assert.equal((await request('/login?returnTo=%2Fdashboard%3Fteam_activity%3D1', { jar: original })).location, '/dashboard?team_activity=1');

    clock = start + 900;
    const resumeOnly = { [resumeName]: original[resumeName] };
    const forgedSite = await request('/api/auth/logout', { jar: resumeOnly, method: 'POST',
      headers: { Origin: 'https://evil.invalid', 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(forgedSite.status, 403, 'Resume-only requests must retain CSRF protections.');
    storageOffline = true;
    const outage = await request('/', { jar: resumeOnly });
    assert.equal(outage.status, 503);
    assert.deepEqual(outage.cookies, {}, 'A transient infrastructure failure does not clear cookies.');
    storageOffline = false;
    launch();
    const returning = await request('/', { jar: resumeOnly });
    assert.equal(returning.status, 302);
    assert.equal(returning.location, '/dashboard', 'Server restart and lost access cookie go straight to the dashboard.');
    assert.equal(returning.cookies[resumeName], undefined, 'Only short access can be renewed.');
    assert.equal(jwtBody(returning.cookies.vv_session).exp, start + 1800);
    assert.equal(sessions.get(resume.jti).expires, deadline);

    const stale = jwt.sign({ id: user.id, iat: clock }, secret, { expiresIn: '1s', jwtid: crypto.randomUUID() });
    const staleBody = jwtBody(stale);
    sessions.set(staleBody.jti, { id: staleBody.jti, user_id: user.id, hash: tokenHash(stale),
      assurance_level: 1, session_version: 1, expires: staleBody.exp });
    const legacy = await request('/api/auth/me', { jar: { vv_session: stale } });
    assert.equal(legacy.status, 200);
    assert.deepEqual(legacy.cookies, {}, 'Existing sessions keep their original lifetime.');
    clock = staleBody.exp;
    assert.equal((await request('/api/auth/me', { jar: { vv_session: stale } })).status, 401);

    const oldIssuedAt = clock, oldDeadline = oldIssuedAt + 96 * 3600, oldId = crypto.randomUUID();
    const oldResume = jwt.sign({ id: user.id, session_type: 'vv_resume', iat: oldIssuedAt, exp: oldDeadline }, secret,
      { algorithm: 'HS256', jwtid: oldId });
    sessions.set(oldId, { id: oldId, user_id: user.id, hash: tokenHash(oldResume), assurance_level: 1,
      session_version: user.session_version, expires: oldDeadline, expires_at: new Date(oldDeadline * 1000) });
    const oldJar = { [resumeName]: oldResume };
    const oldReturning = await request('/api/auth/me', { jar: oldJar });
    assert.equal(oldReturning.status, 200);
    assert.equal(oldReturning.cookies[resumeName], undefined);
    assert.equal(jwtBody(oldReturning.cookies.vv_session).exp, clock + 900);
    clock = oldDeadline - 1;
    const oldLastAccess = await request('/api/auth/me', { jar: oldJar });
    assert.equal(oldLastAccess.status, 200);
    assert.equal(jwtBody(oldLastAccess.cookies.vv_session).exp, oldDeadline);
    assert.equal(oldLastAccess.cookies[resumeName], undefined);
    assert.equal(sessions.get(oldId).expires, oldDeadline, 'New policy never extends a previously issued 96-hour durable credential.');
    clock = oldDeadline;
    assert.equal((await request('/api/auth/me', { jar: { ...oldJar, ...oldLastAccess.cookies } })).status, 401);
    assert.equal(sessions.get(oldId).expires, oldDeadline);
    assert.equal((await request('/api/auth/me', { jar: resumeOnly })).status, 200,
      'A fresh 30-day session remains usable after the older 96-hour credential expires.');

    clock = deadline - 1;
    const before = await request('/api/auth/me', { jar: resumeOnly });
    assert.equal(before.status, 200);
    assert.equal(jwtBody(before.cookies.vv_session).exp, deadline);
    clock = deadline;
    assert.equal((await request('/api/auth/me', { jar: { ...resumeOnly, ...before.cookies } })).status, 401);
    assert.equal((await request('/', { jar: resumeOnly })).status, 200, 'At 30 days the entry page may show sign-in.');

    const signedOut = await signIn();
    const id = jwtBody(signedOut[resumeName]).jti;
    const installation = 'f636ed0e-1597-44ff-9245-4e571ef43903';
    const logout = await request('/api/auth/logout', { jar: { [resumeName]: signedOut[resumeName] }, method: 'POST',
      headers: { 'X-VV-Installation': installation, 'X-VV-Installation-Key': 'A'.repeat(43) } });
    assert.equal(logout.status, 200);
    assert.deepEqual(logout.cookies, { vv_session: '', [resumeName]: '' });
    assert.equal(sessions.get(id).revoke_reason, 'LOGOUT');
    assert.deepEqual(hooks.at(-1), { logout: user.id, session: id, all: false, installation, revoked:'LOGOUT' });
    assert.equal((await request('/api/auth/me', { jar: signedOut })).status, 401);

    const remote = await signIn();
    const other = await signIn();
    const remoteId = jwtBody(remote[resumeName]).jti;
    assert.equal((await request('/api/auth/sessions/' + remoteId, { jar: other, method: 'DELETE' })).status, 200);
    assert.equal((await request('/api/auth/me', { jar: remote })).status, 401, 'Revocation takes effect during the 15-minute access lifetime.');
    assert.equal((await request('/api/auth/me', { jar: { [resumeName]: remote[resumeName] } })).status, 401);
    user.session_version += 1;
    assert.equal((await request('/api/auth/me', { jar: other })).status, 401, 'Account security version invalidates both credentials.');

    process.env.JWT_EXPIRES_IN = '1m';
    process.env.PRIVILEGED_SESSION_EXPIRES_IN = '5m';
    const ordinaryOverride = await signIn(), ordinaryOverrideResume = jwtBody(ordinaryOverride[resumeName]);
    assert.equal(ordinaryOverrideResume.exp - ordinaryOverrideResume.iat, 30 * 86400,
      'Legacy JWT and privileged overrides do not shorten ordinary staff policy.');
    assert.equal(sessions.get(ordinaryOverrideResume.jti).expires, ordinaryOverrideResume.exp);
    process.env.PRIVILEGED_SESSION_EXPIRES_IN = '';

    // Exercise the same helper invoked after successful MFA verification. This
    // fixture starts after verification; it does not bypass or test a TOTP code.
    const completedMfa = require('../services/authSessionService').createAuthenticatedSession;
    const cookies = {};
    const cookieOptions = {};
    const previousSession = crypto.randomUUID();
    user.role = 'admin';
    user.mfa_enabled = 1;
    const adminIssuedAt = clock;
    const verified = await completedMfa({ user, assuranceLevel: 2,
      req: { headers: {}, hostname: 'app.voxelveda.com', secure: true, session: { id: previousSession },
        ip: '127.0.0.1', get: () => 'synthetic-post-MFA-fixture' },
      res: { cookie(name, value, options) { cookies[name] = value; cookieOptions[name] = options; } } });
    const privileged = jwtBody(cookies[resumeName]);
    assert.equal(verified.sessionId, privileged.jti);
    assert.notEqual(verified.sessionId, previousSession);
    assert.deepEqual(hooks.at(-1), { signIn: user.id, session: verified.sessionId, durable: true, user: user.id,
      assurance: 2, priorRequestSession: previousSession }, 'Post-MFA installation sync receives the new durable session even if req.session contains an older ID.');
    assert.equal(privileged.exp, clock + 30 * 86400, 'An enrolled administrator with completed MFA receives the default 30-day durable session.');
    assert.equal(sessions.get(verified.sessionId).expires, privileged.exp);
    assert.equal(sessions.get(verified.sessionId).session_version, user.session_version);
    assert.equal(jwtBody(cookies.vv_session).exp, clock + 900, 'The short access cookie keeps its original fifteen-minute limit.');
    assert.equal(cookieOptions[resumeName].expires.getTime(), privileged.exp * 1000);
    assert.equal(cookieOptions.vv_session.expires.getTime(), (clock + 900) * 1000);
    assert.equal(cookieOptions[resumeName].httpOnly, true);
    assert.equal(cookieOptions[resumeName].secure, true);
    assert.equal(cookieOptions[resumeName].sameSite, 'strict');
    assert.equal(cookieOptions[resumeName].domain, undefined);
    const stepUp = require('../services/stepUpService');
    assert.equal(stepUp.isStepUpFresh({ assuranceLevel: 2, stepUpVerifiedAt: new Date(adminIssuedAt * 1000) }, adminIssuedAt * 1000), false,
      'Long MFA login is not a fresh sensitive-action step-up.');
    const sensitiveSession = { assuranceLevel: 3, stepUpVerifiedAt: new Date(adminIssuedAt * 1000) };
    assert.equal(stepUp.isStepUpFresh(sensitiveSession, (adminIssuedAt + 900) * 1000), true);
    assert.equal(stepUp.isStepUpFresh(sensitiveSession, (adminIssuedAt + 901) * 1000), false,
      'Thirty-day login never extends the fifteen-minute sensitive-action window.');
    clock = adminIssuedAt + 29 * 86400;
    launch();
    const adminReturning = await request('/api/auth/me', { jar: { [resumeName]: cookies[resumeName] } });
    assert.equal(adminReturning.status, 200);
    assert.equal(adminReturning.cookies[resumeName], undefined);
    assert.equal(jwtBody(adminReturning.cookies.vv_session).exp, clock + 900);
    assert.equal(sessions.get(verified.sessionId).expires, privileged.exp, 'Administrative resume after restart preserves the original fixed expiry.');
    clock = privileged.exp - 1;
    const adminLast = await request('/api/auth/me', { jar: { [resumeName]: cookies[resumeName] } });
    assert.equal(adminLast.status, 200);
    assert.equal(jwtBody(adminLast.cookies.vv_session).exp, privileged.exp);
    clock = privileged.exp;
    assert.equal((await request('/api/auth/me', { jar: { [resumeName]: cookies[resumeName], ...adminLast.cookies } })).status, 401);

    for (const [role, enrolled, assuranceLevel, override, seconds] of [
      ['admin', 1, 1, '', 7200], ['super_admin', 1, 1, '', 7200],
      ['admin', 0, 2, '', 7200], ['super_admin', 0, 2, '', 7200],
      ['super_admin', 1, 2, '', 30 * 86400],
      ['finance_admin', 1, 2, '', 7200], ['accountant', 1, 2, '', 7200], ['hr', 1, 2, '', 7200],
      ['admin', 1, 2, '4d', 4 * 86400], ['super_admin', 1, 3, '1h', 3600],
      ['admin', 1, 2, '40d', 30 * 86400], ['admin', 0, 2, '4d', 7200],
      ['finance_admin', 1, 2, '40d', 7200], ['hr', 1, 2, '1h', 3600], ['client', 0, 1, '1h', 96 * 3600]
    ]) {
      user.role = role;
      user.mfa_enabled = enrolled;
      process.env.PRIVILEGED_SESSION_EXPIRES_IN = override;
      const issued = {};
      const result = await completedMfa({ user, assuranceLevel,
        req: { headers: {}, hostname: 'app.voxelveda.com', secure: true, ip: '127.0.0.1', get: () => 'synthetic-role-lifetime-fixture' },
        res: { cookie(name, value) { issued[name] = value; } } });
      const credential = jwtBody(issued[resumeName]);
      assert.equal(credential.exp - credential.iat, seconds, `${role}: enrollment=${enrolled}, assurance=${assuranceLevel}, override=${override || 'default'}`);
      assert.equal(sessions.get(result.sessionId).assurance_level, assuranceLevel);
      assert.equal(sessions.get(result.sessionId).expires, credential.exp);
      assert.equal(jwtBody(issued.vv_session).exp, Math.min(clock + 900, credential.exp));
      if (role === 'admin' && enrolled === 1 && assuranceLevel === 1) {
        const blocked = await request('/api/auth/me', { jar: issued });
        assert.equal(blocked.status, 403);
        assert.equal(JSON.parse(blocked.contents).code, 'MFA_REQUIRED', 'Enrolment alone does not complete MFA.');
      }
    }
  } finally {
    Module._load = originalLoad;
    Date.now = prevNow;
    for (const [key, previous] of Object.entries(oldEnv)) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
}

checkSessionHttpLifecycle().then(() => {
  console.log('Authentication lifecycle tests passed (30-day staff/enrolled-MFA-admin, legacy96h fixed expiry, explicit shorter privileged caps, 15-minute access/step-up, durable installation hooks, restart/outage, MFA guard, logout/revocation and deep-link return).');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
