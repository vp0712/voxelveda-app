'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const bcrypt = require('bcryptjs');
const { validatePassword } = require('../services/passwordPolicy');

function load(file, dependencies) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    module, exports: module.exports, console, require(name) {
      if (!(name in dependencies)) throw new Error(`Unexpected dependency ${name}`);
      return dependencies[name];
    }
  }, { filename: file });
  return module.exports;
}

function fixture(overrides = {}) {
  let state = { user: { id: 19, name: 'Lifecycle Fixture', username: 'life-fixture', email: 'lifecycle@example.invalid',
    active: 1, account_status: 'ACTIVE', deleted_at: null, session_version: 2, password: 'existing-hash', password_reset_required: 0,
    ...overrides }, tokens: [], sessionsRevoked: 0, deliveries: [] };
  let suspendDuringIssue = false;
  const db = {
    async query(raw, params = []) {
      const sql = raw.replace(/\s+/g, ' ').trim();
      if (sql.startsWith('SELECT') && sql.includes('FROM users')) {
        return [[state.user].filter(user => user && !user.deleted_at).map(user => ({ ...user }))];
      }
      if (sql.startsWith('UPDATE auth_action_tokens SET revoked_at')) {
        for (const row of state.tokens) if (row.user_id === params[0] && row.token_type === params[1] && !row.used_at) row.revoked_at = Date.now();
        // Model an admin suspension after the public request's user lookup and
        // before its new action token is inserted. No production calls occur.
        if (suspendDuringIssue) {
          state.user.active = 0;
          state.user.account_status = 'SUSPENDED';
          state.user.session_version += 1;
          suspendDuringIssue = false;
        }
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('INSERT INTO auth_action_tokens')) {
        const [id, user_id, token_type, token_hash] = params;
        state.tokens.push({ id, user_id, token_type, token_hash, used_at: null, revoked_at: null, expires_at: Date.now() + 1800000 });
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('SELECT') && sql.includes('FROM auth_action_tokens')) {
        return [state.tokens.filter(row => row.token_hash === params[0] && row.token_type === params[1]
          && !row.used_at && !row.revoked_at && row.expires_at > Date.now()).map(row => ({ ...row }))];
      }
      if (sql.startsWith('UPDATE auth_action_tokens SET used_at')) {
        state.tokens.find(row => row.id === params[0]).used_at = Date.now();
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('UPDATE users SET password =')) {
        Object.assign(state.user, { password: params[0], active: 1, account_status: 'ACTIVE', password_reset_required: 0,
          session_version: state.user.session_version + 1 });
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    async getConnection() {
      let snapshot;
      return { query: db.query,
        async beginTransaction() { snapshot = structuredClone(state); },
        async commit() { snapshot = undefined; },
        async rollback() { if (snapshot) state = snapshot; snapshot = undefined; },
        release() { assert.equal(snapshot, undefined); }
      };
    }
  };
  const tokens = load('services/authActionTokenService.js', {
    crypto, '../config/db': db, './securitySchema': { ensureSecuritySchema: async () => {} }
  });
  const controller = load('controllers/securityAuthController.js', {
    bcryptjs: bcrypt, '../config/db': db, '../services/passwordPolicy': { validatePassword },
    '../services/authActionTokenService': tokens,
    '../services/securityEmailService': { async queueSecurityLink(message) { state.deliveries.push(message); } },
    '../services/securitySchema': { ensureSecuritySchema: async () => {} },
    '../services/sessionService': { async revokeUserSessions() { state.sessionsRevoked += 1; }, logSecurityEvent: async () => {} }
  });
  return { get state() { return state; }, tokens, controller,
    suspendDuringNextIssue() { suspendDuringIssue = true; } };
}

function response() { return { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } }; }
const password = 'Hills!River8Orbits$Wave';
async function redeem(f, token, type) {
  const res = response();
  await f.controller[type === 'INVITE' ? 'acceptInvitation' : 'completePasswordReset']({ body: { token, password } }, res);
  return res;
}

async function run() {
  let rejected = 0;
  for (const type of ['INVITE', 'PASSWORD_RESET']) {
    const blocked = type === 'INVITE'
      ? ['ACTIVE', 'MFA_SETUP_REQUIRED', 'PASSWORD_RESET_REQUIRED', 'LOCKED', 'SUSPENDED', 'DISABLED', 'TERMINATED']
      : ['INVITED', 'SUSPENDED', 'DISABLED', 'TERMINATED'];
    for (const account_status of blocked) for (const active of [0, 1]) {
      const f = fixture({ account_status, active });
      const token = await f.tokens.issueToken({ userId: 19, type, minutes: 30 });
      const before = structuredClone(f.state);
      assert.equal((await redeem(f, token, type)).statusCode, 400, `${type} rejects ${account_status}/${active}`);
      assert.deepEqual(f.state, before, 'Rejected links cannot reactivate, change passwords or revoke other sessions.');
      rejected += 1;
    }
    const deleted = fixture({ deleted_at: new Date() });
    const deletedToken = await deleted.tokens.issueToken({ userId: 19, type, minutes: 30 });
    assert.equal((await redeem(deleted, deletedToken, type)).statusCode, 400);
  }
  for (const account_status of ['ACTIVE', 'MFA_SETUP_REQUIRED', 'LOCKED']) {
    const f = fixture({ active: 0, account_status });
    const token = await f.tokens.issueToken({ userId: 19, type: 'PASSWORD_RESET', minutes: 30 });
    assert.equal((await redeem(f, token, 'PASSWORD_RESET')).statusCode, 400, 'Inactive accounts require explicit admin recovery state.');
    rejected += 1;
  }

  const allowed = [
    { type: 'INVITE', active: 0, account_status: 'INVITED' },
    { type: 'PASSWORD_RESET', active: 1, account_status: 'ACTIVE' },
    { type: 'PASSWORD_RESET', active: 1, account_status: 'MFA_SETUP_REQUIRED' },
    { type: 'PASSWORD_RESET', active: 1, account_status: 'PASSWORD_RESET_REQUIRED' },
    { type: 'PASSWORD_RESET', active: 0, account_status: 'PASSWORD_RESET_REQUIRED' },
    { type: 'PASSWORD_RESET', active: 1, account_status: 'LOCKED' }
  ];
  for (const scenario of allowed) {
    const f = fixture(scenario);
    const token = await f.tokens.issueToken({ userId: 19, type: scenario.type, minutes: 30 });
    assert.equal((await redeem(f, token, scenario.type)).statusCode, 200);
    assert.equal(f.state.user.active, 1);
    assert.equal(f.state.user.account_status, 'ACTIVE');
    assert.equal(f.state.user.session_version, 3);
    assert.equal(await bcrypt.compare(password, f.state.user.password), true);
    assert.equal(f.state.sessionsRevoked, 1);
    assert.equal((await redeem(f, token, scenario.type)).statusCode, 400, 'A successful token cannot be replayed.');
  }

  const race = fixture();
  race.suspendDuringNextIssue();
  const requestResponse = response();
  await race.controller.requestPasswordReset({ body: { email: race.state.user.email } }, requestResponse);
  assert.equal(requestResponse.statusCode, 200, 'Reset request keeps its enumeration-safe response.');
  assert.equal(race.state.deliveries.length, 1, 'The isolated race produced the already-in-flight reset message.');
  assert.equal(race.state.user.account_status, 'SUSPENDED');
  const before = structuredClone(race.state.user);
  assert.equal((await redeem(race, race.state.deliveries[0].token, 'PASSWORD_RESET')).statusCode, 400,
    'A reset token inserted after suspension cannot reactivate the account.');
  assert.deepEqual(race.state.user, before);

  const disabled = fixture({ active: 0, account_status: 'DISABLED' });
  const disabledResponse = response();
  await disabled.controller.requestPasswordReset({ body: { email: disabled.state.user.email } }, disabledResponse);
  assert.equal(disabledResponse.statusCode, 200);
  assert.equal(disabled.state.tokens.length, 0);
  assert.equal(disabled.state.deliveries.length, 0);
  console.log(`Password reset lifecycle tests passed: ${rejected} blocked state cases, deleted accounts, legitimate invited/admin-recovery flows, single-use passwords, and issuance/suspension race.`);
}

run().catch(error => { console.error(error); process.exitCode = 1; });
