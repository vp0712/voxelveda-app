'use strict';

// Exercise the real admin, password and Google account writers through the same
// named-lock helper. In-memory connections model database serialization only.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const authorization = require('../services/authorizationService');
const catalog = require('../config/permissionCatalog');
const { validatePassword } = require('../services/passwordPolicy');
const noop = async () => {};
const quietConsole = { ...console, error() {} };

function load(file, dependencies) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    module, exports: module.exports, console: quietConsole,
    process: { env: { ALLOW_PUBLIC_CUSTOMER_REGISTRATION: 'true', ALLOW_PUBLIC_GOOGLE_REGISTRATION: 'true' } },
    require(name) {
      if (!(name in dependencies)) throw new Error(`Unexpected dependency ${name}`);
      return dependencies[name];
    }
  }, { filename: file });
  return module.exports;
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Account lock fixture timed out')), 3000); })]); }
  finally { clearTimeout(timer); }
}
function response() { return { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } }; }

function fixture({ pauseFirstLookup = false, auditFailure = false, emailFailure = false } = {}) {
  const state = { users: [], identities: [], deliveries: [], audits: [], connections: [], events: [], lockKeys: [] };
  const firstLookup = deferred(), continueLookup = deferred(), waiting = deferred();
  const locks = new Map();
  let paused = false;
  const db = {
    async query(sql) {
      if (sql.startsWith('CREATE TABLE IF NOT EXISTS auth_google_')) return [{ affectedRows: 0 }];
      throw new Error('Account reads/writes must use the locked connection: ' + sql);
    },
    async getConnection() {
      const connection = { id: state.connections.length + 1, released: false, transaction: false, key: null };
      state.connections.push(connection);
      let snapshot;
      Object.assign(connection, {
        async beginTransaction() {
          assert(connection.key, 'Acquire the identity lock before starting the account transaction.');
          connection.transaction = true;
          snapshot = structuredClone({ users: state.users, identities: state.identities, audits: state.audits });
        },
        async commit() { connection.transaction = false; snapshot = undefined; state.events.push('commit:' + connection.id); },
        async rollback() {
          if (snapshot) Object.assign(state, snapshot);
          connection.transaction = false; snapshot = undefined;
          state.events.push('rollback:' + connection.id);
        },
        release() { assert(!connection.key && !connection.transaction); connection.released = true; state.events.push('release:' + connection.id); },
        destroy() { throw new Error('Unexpected connection destruction'); },
        async query(raw, params = []) {
          const sql = raw.replace(/\s+/g, ' ').trim();
          if (sql.startsWith('SELECT GET_LOCK')) {
            const key = params[0]; state.lockKeys.push(key);
            if (locks.has(key)) {
              const held = locks.get(key);
              const gate = deferred(); held.waiters.push({ connection, gate }); waiting.resolve();
              await gate.promise;
            } else locks.set(key, { owner: connection, waiters: [] });
            connection.key = key;
            return [[{ acquired: 1 }]];
          }
          if (sql.startsWith('SELECT RELEASE_LOCK')) {
            const held = locks.get(params[0]); assert.equal(held.owner, connection); assert(!connection.transaction);
            connection.key = null;
            const next = held.waiters.shift();
            if (next) { held.owner = next.connection; next.gate.resolve(); } else locks.delete(params[0]);
            return [[{ released: 1 }]];
          }
          assert(connection.key, 'Every account lookup/write must occur while the shared email lock is held.');
          if (sql.startsWith('SELECT id FROM users WHERE LOWER(email)')) {
            if (pauseFirstLookup && !paused) { paused = true; firstLookup.resolve(); await continueLookup.promise; }
            return [state.users.filter(user => user.email.toLowerCase() === params[0] || (params[1] && user.username.toLowerCase() === params[1])).map(user => ({ id: user.id }))];
          }
          if (sql.includes('FROM auth_google_identities gi JOIN users u')) {
            const identity = state.identities.find(row => row.subject === params[0]);
            return [[state.users.find(user => user.id === identity?.user_id)].filter(Boolean)];
          }
          if (sql.startsWith('INSERT INTO users')) {
            const google = sql.includes("'viewer'");
            const admin = sql.includes('timesheet_delivery_email');
            if (admin) assert(connection.transaction, 'An invitation and its audit must share a transaction.');
            const [name, username, email, password] = params;
            const user = { id: state.users.length + 1, name, username, email, password,
              role: google ? 'viewer' : params[4], permissions: google ? '[]' : params[5],
              active: admin ? 0 : 1, account_status: 'ACTIVE', session_version: 1,
              created_connection: connection.id };
            state.users.push(user);
            return [{ insertId: user.id, affectedRows: 1 }];
          }
          if (sql.startsWith("UPDATE users SET account_status = 'INVITED'")) {
            state.users.find(user => user.id === params[0]).account_status = 'INVITED';
            return [{ affectedRows: 1 }];
          }
          if (sql.startsWith('INSERT INTO auth_google_identities')) {
            state.identities.push({ subject: params[0], user_id: params[1] }); return [{ affectedRows: 1 }];
          }
          if (sql.includes('FROM users u WHERE u.id')) return [state.users.filter(user => user.id === params[0]).map(user => ({ ...user }))];
          throw new Error('Unexpected account fixture query: ' + sql);
        }
      });
      return connection;
    }
  };
  const identity = load('services/identityRegistrationService.js', { 'node:crypto': crypto, '../config/db': db });
  function assertReleased(userId) {
    const user = state.users.find(row => row.id === userId);
    assert(state.connections.find(connection => connection.id === user.created_connection).released,
      'The account connection must be released before invitation tokens or email delivery.');
  }
  const dependencies = {
    '../config/db': db, bcryptjs: { hash: async () => 'isolated-password-hash' }, crypto, 'node:crypto': crypto,
    '../services/userLifecycleService': { ensureUserLifecycleSchema: noop },
    '../services/hrAdministrationSchema': { ensureHrAdministrationSchema: noop },
    '../services/coreAuditSchema': { ensureCoreAuditSchema: noop },
    '../services/securityGovernanceSchema': { ensureSecurityGovernanceSchema: noop },
    '../services/timesheetDeliveryPreferenceService': require('../services/timesheetDeliveryPreferenceService'),
    '../services/auditService': { async logAudit(connection, entry) {
      assert(connection.transaction); if (auditFailure) throw new Error('Synthetic audit failure'); state.audits.push(entry);
    } },
    '../services/securitySchema': { ensureSecuritySchema: noop },
    '../services/sessionService': { logSecurityEvent: noop },
    '../services/authActionTokenService': { async issueToken({ userId }) { assertReleased(userId); return 'synthetic-invitation'; } },
    '../services/securityEmailService': { async queueSecurityLink(entry) {
      assertReleased(entry.user.id); if (emailFailure) throw new Error('Synthetic delivery failure'); state.deliveries.push(entry);
    } },
    '../services/identityRegistrationService': identity,
    '../config/permissionCatalog': catalog, '../services/authorizationService': authorization,
    '../services/segregationPolicyService': { assertNoSegregationConflicts: noop }, '../services/userSecurityService': {},
    '../utils/session': {}, '../services/passwordPolicy': { validatePassword }, '../services/authSessionService': {},
    '../services/mfaService': {}, '../services/deviceNoticeService': {}
  };
  const admin = load('controllers/userController.js', dependencies);
  const password = load('controllers/authController.js', dependencies);
  const google = load('services/googleIdentityService.js', {
    'node:crypto': crypto, bcryptjs: dependencies.bcryptjs, 'google-auth-library': { OAuth2Client: class {} }, '../config/db': db,
    './userLifecycleService': { ensureUserLifecycleSchema: noop }, './securitySchema': { ensureSecuritySchema: noop }, './identityRegistrationService': identity
  });
  return { state, firstLookup, continueLookup, waiting,
    async create(kind, overrides = {}) {
      const email = overrides.email || 'same-address@gmail.com';
      if (kind === 'google') {
        try { await google.loadLinkedUser({ subject: 'synthetic-google-subject', email, name: 'Buyer', authoritativeEmail: true }, 'signup'); return { statusCode: 200 }; }
        catch (error) { return { statusCode: error.statusCode, body: { message: error.message } }; }
      }
      const res = response();
      const req = { user: { id: 90, role: 'super_admin' }, body: { name: 'Buyer', email: ' SAME-ADDRESS@gmail.com ',
        password: 'Hills!River8Orbits$Wave', confirm_privacy: true, ...overrides }, ip: '127.0.0.1', get: () => 'isolated-account-test' };
      await (kind === 'admin' ? admin.createUser : password.customerRegister)(req, res);
      return res;
    }
  };
}

async function run() {
  for (const provider of ['password', 'google']) for (const adminFirst of [false, true]) {
    const f = fixture({ pauseFirstLookup: true });
    const first = f.create(adminFirst ? 'admin' : provider);
    await bounded(f.firstLookup.promise);
    const second = f.create(adminFirst ? provider : 'admin');
    await bounded(f.waiting.promise);
    f.continueLookup.resolve();
    const [winner, duplicate] = await bounded(Promise.all([first, second]));
    assert.equal(winner.statusCode, 200);
    assert.equal(duplicate.statusCode, adminFirst ? 409 : 400);
    assert.equal(f.state.users.length, 1, 'Concurrent admin/public registration creates exactly one normalized email identity.');
    assert.equal(new Set(f.state.lockKeys).size, 1, 'All writers contend on the same normalized email lock.');
    assert.equal(f.state.users[0].role, adminFirst ? 'staff' : 'viewer');
    assert.equal(f.state.deliveries.length, adminFirst ? 1 : 0);
    assert(f.state.connections.every(connection => connection.released && !connection.transaction));
  }
  const failed = fixture({ auditFailure: true });
  assert.equal((await failed.create('admin')).statusCode, 500);
  assert.equal(failed.state.users.length, 0, 'Audit failure rolls the account insertion back.');
  assert.equal(failed.state.deliveries.length, 0);
  assert(failed.state.connections.every(connection => connection.released));
  const undelivered = fixture({ emailFailure: true });
  const result = await undelivered.create('admin');
  assert.equal(result.statusCode, 202);
  assert.equal(result.body.invitation_delivered, false);
  assert.equal(undelivered.state.users.length, 1, 'Delivery failure retains the committed invitation for resend.');
  assert.equal(undelivered.state.users[0].account_status, 'INVITED');
  console.log('Admin registration lock tests passed: both orderings against password/Google signup, normalized identity serialization, roles, rollback, and connection release before invitation delivery.');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
