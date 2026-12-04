'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomInt } = require('node:crypto');
const http = require('node:http');
const { once } = require('node:events');
const { buildDatabaseConfig } = require('../config/databaseConfig');

const { options } = buildDatabaseConfig(process.env);
if (process.env.NODE_ENV !== 'test' || process.env.REPAIR_DB_TEST !== 'true' || process.env.DATABASE_URL ||
    options.database !== 'voxelveda_repair_test' || !['127.0.0.1', 'localhost', '::1', 'mysql'].includes(options.host)) {
  throw new Error('Customer identity proof requires the disposable local voxelveda_repair_test fixture.');
}
const origin = 'https://app.voxelveda.com';
Object.assign(process.env, { ALLOW_PUBLIC_CUSTOMER_REGISTRATION: 'true', PUBLIC_APP_URL: origin, ALLOWED_ORIGINS: origin,
  JWT_SECRET: randomBytes(48).toString('hex'), RATE_LIMIT_STORE: 'memory' });
const pool = require('../config/db');
const mail = [];
require('../services/emailService').sendMail = async message => { mail.push(message); return { accepted: [message.to] }; };

function request(port, route, { method = 'GET', input, cookie = '' } = {}) {
  const headers = { Host: 'app.voxelveda.com', 'X-Forwarded-Proto': 'https', Cookie: cookie, Origin: origin };
  const body = input === undefined ? null : JSON.stringify(input);
  if (body !== null) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  return new Promise((resolve, reject) => {
    const outgoing = http.request({ hostname: '127.0.0.1', port, path: route, method, headers }, incoming => {
      let raw = '';
      incoming.setEncoding('utf8');
      incoming.on('data', chunk => { raw += chunk; });
      incoming.on('end', () => resolve({ status: incoming.statusCode, headers: incoming.headers, body: raw ? JSON.parse(raw) : null }));
      incoming.on('error', reject);
    });
    outgoing.on('error', reject);
    outgoing.end(body ?? undefined);
  });
}

async function main() {
  assert.equal((await pool.query('SELECT DATABASE() db'))[0][0].db, options.database);
  await require('../services/userLifecycleService').ensureUserLifecycleSchema();
  await require('../services/securitySchema').ensureSecuritySchema();
  await require('../services/rfqSchema').ensureRfqSchema();
  await require('../services/retainedMigrationRunner').runRetainedMigrations({ pool, logger: { info() {} } });
  const [[column]] = await pool.query("SELECT EXTRA FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='users' AND column_name='id'");
  // The earlier retention fixture creates a deliberately minimal users table.
  // Restore the normal account-creation ID behavior in this disposable fixture.
  if (!column.EXTRA.includes('auto_increment')) await pool.query('ALTER TABLE users MODIFY COLUMN id INT NOT NULL AUTO_INCREMENT');
  const [[resetColumn]] = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='users' AND column_name='password_reset_required'");
  if (!resetColumn) await pool.query('ALTER TABLE users ADD COLUMN password_reset_required TINYINT(1) NOT NULL DEFAULT 0');

  const fixture = 'customer-proof-' + randomBytes(6).toString('hex');
  const email = fixture + '@example.invalid', otherEmail = 'other-' + email;
  const password = 'Deer!March82-River.Ferns';
  const ownerId = randomInt(1300000, 1500000);
  const [customer, other] = await Promise.all([email, otherEmail].map(address => pool.query(
    'INSERT INTO customers(company_name,email) VALUES (?,?)', [fixture, address]
  ).then(([result]) => result.insertId)));
  await pool.query(`INSERT INTO users(id,name,username,email,password,role,permissions,active,account_status,mfa_enabled)
    VALUES(?,?,?,?,?,'super_admin',JSON_ARRAY(),1,'ACTIVE',1)`, [ownerId, 'Synthetic owner', fixture + '-owner', 'owner-' + email, 'fixture-hash']);
  const cookies = [];
  const admin = await require('../services/authSessionService').createAuthenticatedSession({
    user: { id: ownerId, role: 'super_admin', email: 'owner-' + email, session_version: 1, mfa_enabled: 1 }, assuranceLevel: 3,
    req: { secure: true, headers: {}, ip: '127.0.0.1', get: () => 'Customer identity SQL fixture' },
    res: { cookie: (key, value) => cookies.push(key + '=' + value) }
  });
  await pool.query("UPDATE auth_sessions SET step_up_verified_at=UTC_TIMESTAMP(),step_up_method='TOTP' WHERE id=?", [admin.sessionId]);

  const [ownRfq] = await pool.query('INSERT INTO rfqs (customer_name,email,status) VALUES (?, ?,\'pending\')', [fixture, email]);
  const [foreignRfq] = await pool.query('INSERT INTO rfqs (customer_name,email,status) VALUES (?, ?,\'pending\')', [fixture, otherEmail]);
  const ownInvoice = randomInt(1800000, 1900000), foreignInvoice = ownInvoice + 1;
  await pool.query("INSERT INTO invoices(id,invoice_no,customer_name,customer_email,total,status) VALUES(?,?,?,?,20,'sent'),(?,?,?,?,40,'sent')",
    [ownInvoice, fixture + '-own', fixture, email, foreignInvoice, fixture + '-foreign', fixture, otherEmail]);

  const server = require('../app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port, adminCookie = cookies.join('; ');
  const call = (route, input, cookie, method = input === undefined ? 'GET' : 'POST') => request(port, route, { method, input, cookie });
  const success = (result, status = 200) => { assert.equal(result.status, status, result.body?.message); return result.body; };
  try {
    const signup = { name: 'Synthetic customer', email, password, confirm_privacy: true };
    const raced = await Promise.all([call('/api/auth/customer-register', signup), call('/api/auth/customer-register', { ...signup, email: email.toUpperCase() })]);
    assert.deepEqual(raced.map(response => response.status).sort(), [200, 409]);
    const [accounts] = await pool.query('SELECT id,role,permissions FROM users WHERE email=?', [email]);
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].role, 'viewer');
    assert.deepEqual(JSON.parse(typeof accounts[0].permissions === 'string' ? accounts[0].permissions : JSON.stringify(accounts[0].permissions)), []);

    const accountRoute = '/api/users/' + accounts[0].id;
    success(await call(accountRoute + '/access', { role: 'viewer', active: true,
      permissions: ['VIEW_RFQS', 'VIEW_FINANCE'], reason: 'Scoped verification fixture' }, adminCookie));
    const login = await call('/api/auth/login', { email, password });
    success(login);
    const customerCookie = login.headers['set-cookie'].map(header => header.split(';')[0]).join('; ');
    const ownRfqRoute = '/api/rfq/' + ownRfq.insertId, ownInvoiceRoute = '/api/invoice/' + ownInvoice;
    const proofRoute = '/api/auth/customer-email', linkRoute = accountRoute + '/customer-account';
    assert.equal((await call(ownRfqRoute, undefined, customerCookie)).status, 403);
    assert.equal((await call(ownInvoiceRoute, undefined, customerCookie)).status, 403);
    assert.equal((await call(linkRoute, { customer_id: customer, reason: 'Link verified customer' }, adminCookie)).body.code, 'CUSTOMER_EMAIL_VERIFICATION_REQUIRED');
    assert.equal((await call(linkRoute, { customer_id: customer, reason: 'Self grant' }, customerCookie)).status, 403);

    success(await call(proofRoute + '/request', {}, customerCookie), 202);
    const code = mail.at(-1).text.match(/code is ([A-Za-z0-9_-]{24})/)[1];
    assert.equal(mail.at(-1).to, email);
    assert.equal((await call(proofRoute + '/verify', { code: 'a'.repeat(24) }, customerCookie)).status, 400);
    const proofRace = await Promise.all([call(proofRoute + '/verify', { code }, customerCookie), call(proofRoute + '/verify', { code }, customerCookie)]);
    assert.deepEqual(proofRace.map(response => response.status).sort(), [200, 400]);
    assert.deepEqual(success(await call(proofRoute, undefined, customerCookie)), { customer_account: true, email_verified: true, customer_id: null });
    assert.equal((await call(ownRfqRoute, undefined, customerCookie)).status, 403);

    assert.equal((await call(linkRoute, { customer_id: other, reason: 'Wrong owner fixture' }, adminCookie)).body.code, 'CUSTOMER_LINK_EMAIL_MISMATCH');
    const [duplicate] = await pool.query('INSERT INTO customers(company_name,email) VALUES(?,?)', [fixture + ' duplicate', email]);
    assert.equal((await call(linkRoute, { customer_id: customer, reason: 'Ambiguous owner fixture' }, adminCookie)).body.code, 'CUSTOMER_EMAIL_AMBIGUOUS');
    await pool.query('UPDATE customers SET deleted=1 WHERE id=?', [duplicate.insertId]);
    await Promise.all([0, 1].map(async () => success(await call(linkRoute, { customer_id: customer, reason: 'Verified customer fixture' }, adminCookie))));
    assert.equal((await pool.query('SELECT COUNT(*) n FROM customer_account_links WHERE customer_id=?', [customer]))[0][0].n, 1);
    success(await call(ownRfqRoute, undefined, customerCookie));
    success(await call(ownInvoiceRoute, undefined, customerCookie));
    assert.equal((await call('/api/rfq/' + foreignRfq.insertId, undefined, customerCookie)).status, 404);
    assert.equal((await call('/api/invoice/' + foreignInvoice, undefined, customerCookie)).status, 404);
    await pool.query('UPDATE customers SET deleted=0 WHERE id=?', [duplicate.insertId]);
    assert.equal((await call(ownInvoiceRoute, undefined, customerCookie)).status, 403);
    await pool.query('UPDATE customers SET deleted=1 WHERE id=?', [duplicate.insertId]);
    success(await call(linkRoute, { reason: 'Remove customer access fixture' }, adminCookie, 'DELETE'));
    assert.equal((await call(ownInvoiceRoute, undefined, customerCookie)).status, 403);

    const inviteEmail = 'invite-' + email;
    const invited = success(await call('/api/users', { name: 'Invited customer', email: inviteEmail, role: 'viewer', permissions: ['VIEW_RFQS'] }, adminCookie));
    assert.equal(mail.at(-1).to, inviteEmail);
    const inviteToken = new URL(mail.at(-1).text.match(/https:\/\/[^\s]+/)[0]).hash.slice(7);
    success(await call('/api/auth/invitation/accept', { token: decodeURIComponent(inviteToken), password }));
    const [[invitationProof]] = await pool.query('SELECT email,method FROM customer_email_verifications WHERE user_id=?', [invited.user_id]);
    assert.deepEqual(invitationProof, { email: inviteEmail, method: 'INVITE' });
    assert.equal((await pool.query('SELECT COUNT(*) n FROM customer_account_links WHERE user_id=?', [invited.user_id]))[0][0].n, 0);
    console.log('CUSTOMER_IDENTITY_MYSQL_OK authenticated signup and invitation, concurrent duplicate and code protection, verified and unlinked denial, exact RFQ and invoice scope, explicit audited link, ambiguous/email mismatch and release. Email provider simulated.');
  } finally { await new Promise(resolve => server.close(resolve)); }
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => pool.end());
