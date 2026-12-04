'use strict';

// Exercise the real MFA service/controller against isolated transactional state.
// No provider, production identity, database or email is contacted.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const environment = { MFA_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex') };
function load(file, dependencies) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), {
    module, exports: module.exports, Buffer, console, process: { env: environment },
    require(name) {
      if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    }
  }, { filename: file });
  return module.exports;
}

function fixture({ enabled = true } = {}) {
  let state = {
    user: { id: 17, email: 'mfa-fixture@example.invalid', name: 'MFA Fixture', username: 'mfa-fixture',
      role: 'admin', permissions: '[]', active: 1, deleted_at: null, account_status: enabled ? 'ACTIVE' : 'MFA_SETUP_REQUIRED',
      password_reset_required: 0, locked_until: null, session_version: 3, mfa_enabled: enabled ? 1 : 0 },
    challenges: [], totp: null, recoveryCodes: [], sessionsIssued: 0
  };
  const queries = [];
  const setupSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  function encrypt(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(environment.MFA_ENCRYPTION_KEY, 'hex'), iv);
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), encrypted].map(part => part.toString('base64url')).join('.');
  }
  if (enabled) state.totp = { secret_ciphertext: encrypt(setupSecret), last_used_step: null };
  const db = {
    async query(raw, parameters = []) {
      const sql = raw.replace(/\s+/g, ' ').trim();
      queries.push(sql);
      if (sql.startsWith('SELECT') && sql.includes('FROM users')) return [[state.user].filter(user => user?.id === parameters[0]).map(user => ({ ...user }))];
      if (sql.startsWith('SELECT') && sql.includes('FROM mfa_login_challenges')) {
        return [state.challenges.filter(row => row.token_hash === parameters[0] && !row.used_at && row.expires_at > Date.now()).map(row => ({ ...row }))];
      }
      if (sql.startsWith('INSERT INTO mfa_login_challenges')) {
        const [id, user_id, token_hash, challenge_type, , , session_version] = parameters;
        state.challenges.push({ id, user_id, token_hash, challenge_type, session_version, attempts: 0, expires_at: Date.now() + 300000, used_at: null });
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE mfa_login_challenges')) {
        for (const row of state.challenges) {
          if (sql.includes('WHERE user_id') ? row.user_id !== parameters[0] : row.id !== parameters[0]) continue;
          if (sql.includes('attempts = attempts + 1')) row.attempts += 1;
          else row.used_at = Date.now();
        }
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('SELECT') && sql.includes('FROM user_mfa_totp')) return [state.totp ? [{ ...state.totp }] : []];
      if (sql.startsWith('INSERT INTO user_mfa_totp')) {
        state.totp = { ...state.totp, pending_secret_ciphertext: parameters[1], pending_session_version: parameters[2] };
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE user_mfa_totp SET secret_ciphertext')) {
        state.totp.secret_ciphertext = state.totp.pending_secret_ciphertext;
        state.totp.pending_secret_ciphertext = null;
        state.totp.pending_session_version = null;
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE user_mfa_totp SET pending_secret_ciphertext')) {
        if (state.totp) { state.totp.pending_secret_ciphertext = null; state.totp.pending_session_version = null; }
        return [{ affectedRows: state.totp ? 1 : 0 }];
      }
      if (sql.startsWith('UPDATE user_mfa_totp SET last_used_step')) {
        state.totp.last_used_step = parameters[0];
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE users SET mfa_enabled = 1')) {
        state.user.mfa_enabled = 1;
        if (state.user.account_status === 'MFA_SETUP_REQUIRED') state.user.account_status = 'ACTIVE';
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('DELETE FROM mfa_recovery_codes')) { state.recoveryCodes = []; return [{ affectedRows: 1 }]; }
      if (sql.startsWith('INSERT INTO mfa_recovery_codes')) {
        state.recoveryCodes.push({ id: parameters[0], user_id: parameters[1], code_hash: parameters[2], used_at: null });
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('SELECT') && sql.includes('FROM mfa_recovery_codes')) return [state.recoveryCodes.filter(row => row.user_id === parameters[0] && row.code_hash === parameters[1] && !row.used_at)];
      if (sql.startsWith('UPDATE mfa_recovery_codes')) {
        state.recoveryCodes.find(row => row.id === parameters[0]).used_at = Date.now();
        return [{ affectedRows: 1 }];
      }
      if (/^UPDATE (auth_sessions|auth_action_tokens|user_api_tokens|trusted_devices) SET revoked_at/.test(sql)
        || sql.startsWith('UPDATE users SET failed_login_count')) return [{ affectedRows: 1 }];
      throw new Error(`Unhandled fixture SQL: ${sql}`);
    },
    async getConnection() {
      let snapshot;
      return {
        query: db.query,
        async beginTransaction() { snapshot = structuredClone(state); },
        async commit() { snapshot = undefined; },
        async rollback() { if (snapshot) state = snapshot; snapshot = undefined; },
        release() { assert.equal(snapshot, undefined, 'Every transaction must finish before releasing its connection.'); }
      };
    }
  };
  const mfa = load('services/mfaService.js', {
    crypto, '../config/db': db, './securitySchema': { ensureSecuritySchema: async () => {} }
  });
  const req = { body: {}, ip: '127.0.0.1', get: () => 'isolated-mfa-regression' };
  return {
    get state() { return state; }, mfa, db, req, queries,
    async issue(type = enabled ? 'MFA_VERIFY' : 'MFA_SETUP') {
      return mfa.issueLoginChallenge(state.user.id, type, req, state.user.session_version);
    },
    code(secret = setupSecret) { return mfa._test.totp(secret); }
  };
}

function response() {
  return { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(body) { this.body = body; return this; } };
}

function controllerFor(f, { afterVerification } = {}) {
  return load('controllers/mfaController.js', {
    bcryptjs: { compare: async () => true }, qrcode: { toDataURL: async () => 'data:image/png;base64,fixture' },
    '../config/db': f.db,
    '../services/authSessionService': { async createAuthenticatedSession({ user }) {
      f.state.sessionsIssued += 1;
      return { user, sessionId: 'isolated-session' };
    } },
    '../services/sessionService': { logSecurityEvent: async () => {}, revokeUserSessions: async () => {} },
    '../services/mfaService': {
      ...f.mfa,
      async verifyLoginChallenge(...args) {
        const result = await f.mfa.verifyLoginChallenge(...args);
        if (result && !result.invalid) afterVerification?.(f.state.user);
        return result;
      }
    }
  });
}

async function run() {
  const checks = [];
  const mutations = [
    ...['INVITED', 'PASSWORD_RESET_REQUIRED', 'LOCKED', 'SUSPENDED', 'DISABLED', 'TERMINATED'].map(account_status => ({ account_status })),
    { active: 0 }, { deleted_at: new Date() }, { password_reset_required: 1 },
    { locked_until: new Date(Date.now() + 60000) }, { session_version: 4 }
  ];
  for (const enabled of [false, true]) {
    for (const mutation of mutations) {
      const f = fixture({ enabled });
      const token = await f.issue();
      const pending = enabled ? null : await f.mfa.beginChallengeSetup(token);
      Object.assign(f.state.user, mutation);
      const before = structuredClone(f.state);
      const result = enabled
        ? await f.mfa.verifyLoginChallenge(token, f.code())
        : await f.mfa.completeChallengeSetup(token, f.code(pending.secret));
      assert.equal(result, null, `Reject ${enabled ? 'verification' : 'setup'} after ${JSON.stringify(mutation)}`);
      assert.deepEqual(f.state, before, 'Rejected challenges must not modify account, enrollment or recovery codes.');
      if (!enabled) assert.equal(await f.mfa.beginChallengeSetup(token), null, 'Blocked challenge cannot create a new enrollment secret.');
      checks.push('blocked challenge');
    }
  }

  const setup = fixture({ enabled: false });
  const setupToken = await setup.issue();
  const pending = await setup.mfa.beginChallengeSetup(setupToken);
  const completed = await setup.mfa.completeChallengeSetup(setupToken, setup.code(pending.secret));
  assert.equal(completed.userId, 17);
  assert.equal(completed.sessionVersion, 3);
  assert.equal(completed.recoveryCodes.length, 10);
  assert.equal(setup.state.user.account_status, 'ACTIVE', 'Legitimate MFA_SETUP_REQUIRED accounts can complete setup.');
  assert.equal(await setup.mfa.completeChallengeSetup(setupToken, setup.code(pending.secret)), null, 'Setup challenge is single-use.');

  const active = fixture();
  const activeToken = await active.issue();
  const activeResult = await active.mfa.verifyLoginChallenge(activeToken, active.code());
  assert.equal(activeResult.sessionVersion, 3);
  assert.equal(await active.mfa.verifyLoginChallenge(activeToken, active.code()), null, 'Verification challenge is single-use.');

  const legacy = fixture();
  const legacyToken = await legacy.issue();
  legacy.state.challenges[0].session_version = null;
  assert.equal(await legacy.mfa.verifyLoginChallenge(legacyToken, legacy.code()), null, 'Legacy challenges without an issuance version must restart.');

  const changed = fixture();
  await assert.rejects(changed.mfa.issueLoginChallenge(17, 'MFA_VERIFY', changed.req, 2), error => error.statusCode === 401);
  assert.equal(changed.state.challenges.length, 0, 'A password proof from before a reset cannot issue a fresh-version challenge.');

  for (const mutation of [...mutations, { account_status: 'ACTIVE', session_version: 4 }]) {
    const f = fixture({ enabled: false });
    const secret = await f.mfa.beginAuthenticatedSetup(17, 3);
    Object.assign(f.state.user, mutation);
    const before = structuredClone(f.state);
    assert.equal(await f.mfa.completeAuthenticatedSetup(17, f.code(secret)), null, 'Old authenticated enrollment cannot resurrect or replace a changed account.');
    assert.deepEqual(f.state, before);
    checks.push('blocked enrollment');
  }
  const enrollment = fixture({ enabled: false });
  const enrollmentSecret = await enrollment.mfa.beginAuthenticatedSetup(17, 3);
  assert.equal((await enrollment.mfa.completeAuthenticatedSetup(17, enrollment.code(enrollmentSecret))).length, 10);

  const revoked = fixture({ enabled: false });
  const revokedToken = await revoked.issue();
  const revokedSecret = await revoked.mfa.beginChallengeSetup(revokedToken);
  const accountSecurity = load('services/userSecurityService.js', {
    crypto, '../config/db': revoked.db, './securitySchema': {}, './securityGovernanceSchema': {}
  });
  await accountSecurity.revokeEveryCredential(revoked.db, 17, 'ADMIN_FORCED_RESET');
  assert(revoked.state.challenges[0].used_at);
  assert.equal(revoked.state.totp.pending_secret_ciphertext, null);
  assert.equal(await revoked.mfa.completeChallengeSetup(revokedToken, revoked.code(revokedSecret.secret)), null);

  for (const afterVerification of [null, user => { user.session_version += 1; }, user => { user.account_status = 'PASSWORD_RESET_REQUIRED'; user.password_reset_required = 1; }]) {
    const f = fixture();
    const token = await f.issue();
    const res = response();
    await controllerFor(f, { afterVerification }).verifyLogin({ ...f.req, body: { challenge_token: token, code: f.code() } }, res);
    assert.equal(res.statusCode, afterVerification ? 401 : 200);
    assert.equal(f.state.sessionsIssued, afterVerification ? 0 : 1, 'Session issuance rechecks changes after MFA proof consumption.');
  }

  console.log(`MFA lifecycle revocation tests passed: ${checks.length} blocked lifecycle cases, version-bound issuance/enrollment, single-use proof, legacy invalidation, credential revocation, and session-issuance race checks.`);
}

run().catch(error => { console.error(error); process.exitCode = 1; });
