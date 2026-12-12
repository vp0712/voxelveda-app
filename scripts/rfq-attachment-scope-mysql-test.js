'use strict';

const assert = require('node:assert/strict');
const { createHash, randomBytes, randomInt, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const config = require('../config/databaseConfig').buildDatabaseConfig(process.env).options;

if (process.env.NODE_ENV !== 'test' || process.env.REPAIR_DB_TEST !== 'true' ||
    config.database !== 'voxelveda_repair_test' || !['127.0.0.1', 'localhost', '::1', 'mysql'].includes(config.host)) {
  throw new Error('RFQ attachment proof requires the isolated voxelveda_repair_test database.');
}

const origin = 'https://app.voxelveda.com';
const prefix = 'rfq-proof-' + randomBytes(6).toString('hex');
const uploadDir = path.join(__dirname, '..', 'uploads', 'rfqs');
Object.assign(process.env, { PUBLIC_APP_URL: origin, ALLOWED_ORIGINS: origin,
  JWT_SECRET: randomBytes(48).toString('hex'), OBJECT_STORAGE_DOCUMENTS_ENABLED: 'false',
  MALWARE_SCANNER_PROVIDER: 'clamav', MALWARE_SCANNER_HOST: '127.0.0.1', MALWARE_SCANNER_FAIL_CLOSED: 'true' });

const pool = require('../config/db');
const { createAuthenticatedSession } = require('../services/authSessionService');
const { createApiToken } = require('../services/apiTokenService');
const identity = require('../services/customerIdentityService');

async function seedUser(label, role, permissions) {
  const name = `${prefix}-${label}`;
  const email = `${name}@example.invalid`;
  const id = randomInt(100000000, 500000000);
  await pool.query(`INSERT INTO users
    (id,name,username,email,password,role,permissions,active,account_status,session_version)
    VALUES(?,?,?,?,?,?,?,1,'ACTIVE',1)`, [id, name, name, email, 'synthetic-only', role, JSON.stringify(permissions)]);
  const cookies = [];
  const user = { id, email, role, permissions, session_version: 1 };
  const { sessionId } = await createAuthenticatedSession({ user, assuranceLevel: 2,
    req: { secure: true, ip: '127.0.0.1', headers: {}, get: () => 'RFQ attachment proof' },
    res: { cookie: (name, value) => cookies.push(`${name}=${value}`) } });
  return { ...user, sessionId, cookie: cookies.join('; ') };
}

async function seedRfq(email, archived = 0) {
  const [row] = await pool.query('INSERT INTO rfqs (customer_name,email,archived) VALUES (?,?,?)', [prefix, email, archived]);
  return row.insertId;
}

function post(port, id, actor, { contents = prefix, invalidType = false } = {}) {
  const boundary = randomUUID(), extension = invalidType ? 'bin' : 'txt';
  const fileType = invalidType ? 'application/octet-stream' : 'text/plain';
  const body = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${prefix}.${extension}"\r\n` +
    `Content-Type: ${fileType}\r\n\r\n${contents}\r\n--${boundary}--\r\n`);
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port, method: 'POST', path: `/api/upload/rfq/${id}`,
      headers: { Host: 'app.voxelveda.com', 'X-Forwarded-Proto': 'https', Origin: origin, Cookie: actor?.cookie || '',
        ...(actor?.token && { Authorization: 'Bearer ' + actor.token }),
        'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length } }, response => {
      const data = [];
      response.on('data', chunk => data.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        try { resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(data)) }); }
        catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function verifyAndLink(actor, admin) {
  const [customer] = await pool.query('INSERT INTO customers (company_name,email) VALUES (?,?)', [prefix, actor.email]);
  const proof = await identity.issueMailboxCode(actor.id, pool);
  assert.equal(await identity.verifyMailboxCode(actor.id, proof.code, pool), true);
  assert.equal(await identity.transaction(db => identity.linkCustomerAccount(db, actor.id, customer.insertId, admin.id), pool), true);
}

async function run() {
  assert.equal((await pool.query('SELECT DATABASE() AS name'))[0][0].name, config.database);
  await require('../services/rfqSchema').ensureRfqSchema();
  const requested = ['VIEW_RFQS', 'EDIT_RFQS'];
  const owner = await seedUser('owner', 'customer', requested);
  const foreign = await seedUser('foreign', 'customer', requested);
  const unverified = await seedUser('unverified', 'customer', requested);
  const staff = await seedUser('staff', 'sales', []);
  const staffEditor = await seedUser('assigned-permission', 'staff', requested);
  const admin = await seedUser('admin', 'admin', []);
  const readOnly = await seedUser('read-only', 'staff', ['VIEW_RFQS']);
  const credential = scopes => createApiToken({ user: staff, name: prefix, scopes,
    expiresAt: new Date(Date.now() + 3600000), createdBy: admin.id });
  const apiEditor = await credential(['EDIT_RFQS']);
  const apiReader = await credential(['VIEW_RFQS']);
  const apiActor = { id: staff.id, token: apiEditor.token };
  await verifyAndLink(owner, admin);
  await verifyAndLink(foreign, admin);
  const ownRfq = await seedRfq(owner.email);
  const foreignRfq = await seedRfq(foreign.email);
  const unverifiedRfq = await seedRfq(unverified.email);
  const archivedRfq = await seedRfq(owner.email, 1);
  const racingRfq = await seedRfq(owner.email);
  const revokingRfq = await seedRfq(owner.email);
  let scanCount = 0;
  let duringScan = null;
  const scanner = net.createServer({ allowHalfOpen: true }, socket => {
    socket.on('error', () => socket.destroy());
    socket.resume();
    socket.on('end', () => {
      scanCount++;
      Promise.resolve(duringScan?.()).then(() => socket.end('stream: OK\0'), error => socket.destroy(error));
    });
  }).listen(0, '127.0.0.1');
  await once(scanner, 'listening');
  process.env.MALWARE_SCANNER_PORT = String(scanner.address().port);
  const server = require('../app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const upload = (id, actor, options) => post(port, id, actor, options);
  const rows = async () => (await pool.query(`SELECT * FROM secure_documents WHERE module='rfq' AND original_name=? ORDER BY id`, [prefix + '.txt']))[0];
  const files = async () => (await fs.readdir(uploadDir)).filter(name => name.endsWith(prefix + '.txt'));
  try {
    // An unsupported type would fail at Multer. An exact scope error proves
    // these requests never reached file intake or the scanner.
    assert.equal((await upload(ownRfq, null)).status, 401);
    assert.equal((await upload(ownRfq, readOnly, { invalidType: true })).status, 403);
    assert.equal((await upload(ownRfq, { id: staff.id, token: apiReader.token }, { invalidType: true })).status, 403);
    assert.equal((await upload(unverifiedRfq, unverified, { invalidType: true })).status, 403);
    assert.equal((await upload('1e3', admin, { invalidType: true })).status, 400);
    for (const [id, actor] of [[foreignRfq, owner], [ownRfq, foreign], [archivedRfq, owner], [2147483647, admin]]) {
      assert.deepEqual(await upload(id, actor, { invalidType: true }), { status: 404, body: { message: 'RFQ not found', code: 'RFQ_NOT_FOUND' } });
    }
    assert.equal((await upload(foreignRfq, owner)).status, 404);
    assert.equal(scanCount, 0);
    assert.deepEqual(await rows(), []);
    assert.deepEqual(await files(), []);

    for (const [id, actor] of [[ownRfq, owner], [foreignRfq, staff], [foreignRfq, admin], [foreignRfq, apiActor]]) {
      const result = await upload(id, actor);
      assert.equal(result.status, 200);
      assert.equal(result.body.file.classification, 'CONFIDENTIAL');
      assert.equal(result.body.file.scan_status, 'CLEAN');
      assert.equal(result.body.file.download_url, `/api/documents/${result.body.file.id}/download`);
      const [[row]] = await pool.query('SELECT uploaded_by,record_id FROM secure_documents WHERE id=?', [result.body.file.id]);
      assert.equal(Number(row.uploaded_by), actor.id);
      assert.equal(row.record_id, String(id));
    }

    const contents = ['First immutable fixture file', 'Second immutable fixture file'];
    const concurrent = await Promise.all(contents.map(contents => upload(ownRfq, owner, { contents })));
    assert(concurrent.every(result => result.status === 200));
    const newIds = new Set(concurrent.map(result => result.body.file.id));
    const inserted = (await rows()).filter(row => newIds.has(row.id));
    assert.equal(new Set(inserted.map(row => row.storage_path)).size, 2);
    assert.deepEqual(new Set(await Promise.all(inserted.map(row => fs.readFile(row.storage_path, 'utf8')))), new Set(contents));
    assert.deepEqual(new Set(inserted.map(row => row.content_sha256)), new Set(contents.map(value => createHash('sha256').update(value).digest('hex'))));

    duringScan = () => pool.query('UPDATE rfqs SET archived=1 WHERE id=?', [racingRfq]);
    assert.equal((await upload(racingRfq, owner)).status, 404);
    duringScan = () => identity.transaction(db => identity.invalidateCustomerMailbox(db, owner.id), pool);
    assert.equal((await upload(revokingRfq, owner)).status, 404);
    duringScan = () => pool.query(`UPDATE users SET permissions=JSON_ARRAY('VIEW_RFQS') WHERE id=?`, [staffEditor.id]);
    assert.equal((await upload(foreignRfq, staffEditor)).status, 403);
    duringScan = () => pool.query('UPDATE auth_sessions SET revoked_at=NOW() WHERE id=?', [staff.sessionId]);
    assert.equal((await upload(foreignRfq, staff)).status, 401);
    duringScan = () => pool.query("UPDATE users SET account_status='SUSPENDED' WHERE id=?", [admin.id]);
    assert.equal((await upload(foreignRfq, admin)).status, 401);
    duringScan = () => pool.query('UPDATE user_api_tokens SET revoked_at=NOW() WHERE id=?', [apiEditor.id]);
    assert.equal((await upload(foreignRfq, apiActor)).status, 401);
    assert.equal(scanCount, 12);
    assert.equal((await rows()).length, 6, 'Rejected attachments cannot create secure document references.');
    assert.equal((await files()).length, 6, 'Rejected attachment staging files are removed.');
    console.log('RFQ_ATTACHMENT_SCOPE_MYSQL_OK authenticated multipart, customer scope, staff/admin access, token boundaries, pre-intake denial, concurrent immutable bytes, and post-scan record and credential rechecks; scanner emulated.');
  } finally {
    await Promise.all([server, scanner].map(server => new Promise(resolve => server.close(resolve))));
    await Promise.all((await files()).map(name => fs.unlink(path.join(uploadDir, name))));
  }
}

run().catch(error => { console.error(error.code || error.name, error.message); process.exitCode = 1; }).finally(() => pool.end());
