'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const mysql = require('mysql2/promise');

const stock = 'quotation_stock';
const payment = 'payment_reminders';
const shortage = 'automation_quotation_stock_shortage';
const review = 'automation_quotation_stock_review';
const customerDue = 'automation_customer_payment_due';
const supplierDue = 'automation_supplier_payment_due';
const groups = {
  [stock]: {
    id: 'fixture-stock-group', language: 'en_AU', members: { 7: '15550001111', 11: 'AU.100000002' },
    templates: { [shortage]: 'stock_shortage', [review]: 'stock_review' }
  },
  [payment]: {
    id: 'fixture-payment-group', language: 'en_AU', members: { 23: '15550002222' },
    templates: { [customerDue]: 'customer_due', [supplierDue]: 'supplier_due' }
  }
};
const env = {
  VV_OPERATIONS_AUTOMATION_ENABLED: 'true',
  VV_OPERATIONS_WHATSAPP_ENABLED: 'true',
  VV_OPERATIONS_WHATSAPP_PHONE_NUMBER_ID: '990000000000001',
  VV_OPERATIONS_WHATSAPP_GRAPH_VERSION: 'v24.0',
  VV_OPERATIONS_WHATSAPP_ACCESS_TOKEN: 'synthetic-token-for-socket-only-proof',
  VV_OPERATIONS_WHATSAPP_GROUPS: JSON.stringify(groups),
  TIMESHEET_TIMEZONE: 'Australia/Sydney'
};

function response(status, data) {
  return { ok: status < 400, status, async json() { return data; } };
}

async function run() {
  const socketPath = process.argv[2];
  assert.match(socketPath || '', /^\/tmp\/vv-payment-reminders-proof\.[a-zA-Z0-9]+\/mysql\.sock$/);
  const connection = { socketPath, user: 'root', dateStrings: true };
  const database = 'vv_automation_whatsapp_synthetic';
  const admin = await mysql.createConnection(connection);
  try {
    const [[server]] = await admin.query('SELECT @@skip_networking AS local_only');
    assert.equal(Number(server.local_only), 1);
    await admin.query('CREATE DATABASE vv_automation_whatsapp_synthetic');
  } finally { await admin.end(); }

  const db = mysql.createPool({ ...connection, database });
  const dbPath = require.resolve('../config/db');
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: db };
  const { ensureAutomationWhatsAppSchema, queueAutomationWhatsApp, processAutomationWhatsApp } = require('../services/automationWhatsAppOutbox');
  const calls = [];
  const now = new Date('2026-12-08T13:05:00Z');
  let onGroupCheck = async () => {};
  let onSend = () => response(200, { messaging_product: 'whatsapp', messages: [{ id: `wamid.fixture${calls.length}` }] });

  async function mockProvider(url, options) {
    const target = new URL(url);
    assert.equal(target.origin, 'https://graph.facebook.com');
    assert.equal(options.headers.Authorization, `Bearer ${env.VV_OPERATIONS_WHATSAPP_ACCESS_TOKEN}`);
    if (options.method === 'GET') {
      const group = Object.values(groups).find(entry => target.pathname === `/v24.0/${entry.id}`);
      assert.ok(group);
      calls.push({ method: 'GET', group: group.id });
      await onGroupCheck();
      const participants = Object.values(group.members).map(identity => /^\d/.test(identity)
        ? { wa_id: identity } : { user_id: identity });
      return response(200, { id: group.id, join_approval_mode: 'approval_required', suspended: false,
        total_participant_count: participants.length, participants });
    }
    assert.equal(options.method, 'POST');
    assert.equal(target.pathname, `/v24.0/${env.VV_OPERATIONS_WHATSAPP_PHONE_NUMBER_ID}/messages`);
    const body = JSON.parse(options.body);
    assert.equal(body.messaging_product, 'whatsapp');
    assert.equal(body.recipient_type, 'group');
    assert.equal(body.type, 'template');
    assert.equal(body.template.components, undefined);
    calls.push({ method: 'POST', group: body.to, template: body.template.name });
    return onSend();
  }

  const work = (config = env) => processAutomationWhatsApp({ db, env: config, now, fetchImpl: mockProvider });
  const key = (group, type, event) => createHash('sha256').update(JSON.stringify([group, group === stock ? null : type, event])).digest('hex');
  const queue = (group, type, event, expiresAt) => queueAutomationWhatsApp(db, { group, type, eventKey: event, expiresAt }, env);
  const posted = () => calls.filter(call => call.method === 'POST');
  async function rowFor(eventKey) {
    const [[row]] = await db.query(`SELECT *, TIMESTAMPDIFF(SECOND,UTC_TIMESTAMP(3),next_attempt_at) AS seconds_until_retry
      FROM operations_whatsapp_outbox WHERE event_key=?`, [eventKey]);
    assert.ok(row, 'The outbox contains the expected hashed event key');
    return row;
  }
  async function makeDue(eventKey) {
    await db.query('UPDATE operations_whatsapp_outbox SET next_attempt_at=UTC_TIMESTAMP(3) WHERE event_key=?', [eventKey]);
  }

  try {
    await db.query(`CREATE TABLE users (id INT PRIMARY KEY, role VARCHAR(30), permissions JSON,
      active TINYINT, account_status VARCHAR(30), deleted_at DATETIME)`);
    await db.query('CREATE TABLE app_settings (setting_key VARCHAR(90) PRIMARY KEY, setting_value TEXT)');
    await db.query(`INSERT INTO users (id,role,permissions,active,account_status) VALUES
      (7,'staff','["VIEW_RFQS","VIEW_INVENTORY"]',1,'ACTIVE'),(11,'staff','["VIEW_RFQS","VIEW_INVENTORY"]',1,'ACTIVE'),
      (23,'staff','["VIEW_FINANCE"]',1,'ACTIVE'),(24,'customer','["VIEW_FINANCE"]',1,'ACTIVE'),(33,'admin','[]',0,'SUSPENDED')`);
    await db.query('INSERT INTO app_settings VALUES ?', [[
      ['automation_quotation_stock_members', '[7,11,33]'],
      ['automation_payment_reminders_members', '[23,24]']
    ]]);
    await db.query(`CREATE TABLE invoices (id INT PRIMARY KEY, status VARCHAR(30), due_date DATE, deleted TINYINT, total DECIMAL(12,2))`);
    await db.query('CREATE TABLE invoice_payments (invoice_id INT, amount DECIMAL(12,2), voided_at DATETIME)');
    await db.query(`CREATE TABLE expenses (id INT PRIMARY KEY, status VARCHAR(30), due_date DATE, deleted TINYINT, total_amount DECIMAL(12,2))`);
    await db.query('CREATE TABLE expense_payments (expense_id INT, amount DECIMAL(12,2), voided_at DATETIME)');
    await db.query("INSERT INTO invoices VALUES (1,'sent','2026-12-08',0,100)");
    await db.query("INSERT INTO expenses VALUES (1,'unpaid','2026-12-08',0,100)");

    Object.assign(process.env, env, { VV_OPERATIONS_WHATSAPP_ENABLED: 'false' });
    await ensureAutomationWhatsAppSchema();
    const [before] = await db.query("SHOW TABLES LIKE 'operations_whatsapp_outbox'");
    assert.equal(before.length, 0);
    Object.assign(process.env, env);
    await ensureAutomationWhatsAppSchema();
    assert.deepEqual(await work({}), { processed: 0, failed: 0 });

    const event = 'private-fixture-rfq-id';
    const stockKey = key(stock, shortage, event);
    await Promise.all([queue(stock, shortage, event), queue(stock, shortage, event)]);
    await queue(stock, review, event);
    await queue(stock, customerDue, 'mismatched-group');
    const [[{ count }]] = await db.query('SELECT COUNT(*) AS count FROM operations_whatsapp_outbox');
    assert.equal(count, 1);
    assert.equal((await rowFor(stockKey)).notice_type, shortage);
    await Promise.all([work(), work()]);
    assert.deepEqual(posted(), [{ method: 'POST', group: groups[stock].id, template: 'stock_shortage' }]);
    const accepted = await rowFor(stockKey);
    assert.equal(accepted.state, 'ACCEPTED');
    assert.equal(accepted.attempts, 1);
    assert.match(accepted.provider_message_id, /^wamid\.fixture/);
    assert.equal(accepted.lease_token, null);
    assert.equal(JSON.stringify(accepted).includes(event), false);
    await queue(stock, shortage, event);
    assert.deepEqual(await work(), { processed: 0, failed: 0 });
    assert.equal(posted().length, 1);

    await queue(payment, customerDue, '2026-12-09');
    await queue(payment, supplierDue, '2026-12-09');
    assert.deepEqual(await work(), { processed: 2, failed: 0 });
    assert.deepEqual(posted().slice(-2).map(call => [call.group, call.template]).sort(),
      [[groups[payment].id, 'customer_due'], [groups[payment].id, 'supplier_due']]);
    assert.equal((await rowFor(key(payment, customerDue, '2026-12-09'))).state, 'ACCEPTED');
    assert.equal((await rowFor(key(payment, supplierDue, '2026-12-09'))).state, 'ACCEPTED');

    await queue(payment, customerDue, 'due-before-payment');
    await db.query('INSERT INTO invoice_payments VALUES (1,100,NULL)');
    const beforePaymentCheck = posted().length;
    await work();
    const paid = await rowFor(key(payment, customerDue, 'due-before-payment'));
    assert.equal(paid.state, 'CANCELLED');
    assert.equal(paid.last_error_code, 'WHATSAPP_PAYMENT_NO_LONGER_DUE');
    assert.equal(posted().length, beforePaymentCheck);

    const changed = key(stock, review, 'permissions-changed');
    await queue(stock, review, 'permissions-changed');
    onGroupCheck = async () => { await db.query("UPDATE users SET permissions=JSON_ARRAY('VIEW_RFQS') WHERE id=11"); };
    assert.deepEqual(await work(), { processed: 1, failed: 1 });
    assert.equal((await rowFor(changed)).last_error_code, 'WHATSAPP_HUB_MEMBERSHIP_MISMATCH');
    assert.equal(posted().length, beforePaymentCheck);
    onGroupCheck = async () => {};
    const callsBeforeDenied = calls.length;
    await makeDue(changed);
    assert.deepEqual(await work(), { processed: 1, failed: 1 });
    assert.equal(calls.length, callsBeforeDenied);
    await db.query("UPDATE users SET permissions=JSON_ARRAY('VIEW_RFQS','VIEW_INVENTORY') WHERE id=11");
    await makeDue(changed);
    await work();
    assert.equal((await rowFor(changed)).state, 'ACCEPTED');

    const throttle = key(stock, review, 'provider-throttle');
    await queue(stock, review, 'provider-throttle');
    onSend = () => response(429, { error: { code: 4, message: 'private-fixture-provider-error' } });
    await work();
    const retry = await rowFor(throttle);
    assert.equal(retry.state, 'PENDING');
    assert.equal(retry.attempts, 1);
    assert.equal(retry.last_error_code, 'WHATSAPP_PROVIDER_REJECTED');
    assert.ok(retry.seconds_until_retry > 0 && retry.seconds_until_retry <= 30);
    const beforeRetry = calls.length;
    assert.deepEqual(await work(), { processed: 0, failed: 0 });
    assert.equal(calls.length, beforeRetry);
    onSend = () => response(200, { messaging_product: 'whatsapp', messages: [{ id: 'wamid.fixtureRetry' }] });
    await makeDue(throttle);
    await work();
    assert.equal((await rowFor(throttle)).attempts, 2);
    assert.equal((await rowFor(throttle)).state, 'ACCEPTED');

    const uncertain = key(stock, review, 'ambiguous-send');
    await queue(stock, review, 'ambiguous-send');
    onSend = () => { throw new Error(`private-fixture-provider-error ${env.VV_OPERATIONS_WHATSAPP_ACCESS_TOKEN}`); };
    await work();
    const unknown = await rowFor(uncertain);
    assert.equal(unknown.state, 'UNKNOWN');
    assert.equal(unknown.last_error_code, 'WHATSAPP_TRANSPORT_UNCONFIRMED');
    assert.equal(unknown.provider_message_id, null);
    assert.doesNotMatch(JSON.stringify(unknown), /private-fixture-provider-error|synthetic-token/);

    const crashed = key(stock, review, 'interrupted-send');
    await queue(stock, review, 'interrupted-send');
    await db.query(`UPDATE operations_whatsapp_outbox SET state='SENDING', attempts=1,
      lease_token='90c51c55-f886-4b56-8180-4d8282c91269',lease_expires_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3))
      WHERE event_key=?`, [crashed]);
    const beforeUnknown = calls.length;
    assert.deepEqual(await work(), { processed: 0, failed: 1 });
    assert.equal((await rowFor(crashed)).state, 'UNKNOWN');
    assert.equal((await rowFor(crashed)).last_error_code, 'WHATSAPP_SEND_INTERRUPTED');
    await queue(stock, review, 'interrupted-send');
    await queue(stock, review, 'ambiguous-send');
    await work();
    assert.equal(calls.length, beforeUnknown);

    const rotated = key(stock, review, 'route-changed');
    await queue(stock, review, 'route-changed');
    const rotatedGroups = { ...groups, [stock]: { ...groups[stock], id: 'fixture-other-group' } };
    await work({ ...env, VV_OPERATIONS_WHATSAPP_GROUPS: JSON.stringify(rotatedGroups) });
    assert.equal((await rowFor(rotated)).last_error_code, 'WHATSAPP_ROUTE_CHANGED');
    const expired = key(stock, review, 'expired');
    await queue(stock, review, 'expired', '2000-01-01 00:00:00');
    await work();
    assert.equal((await rowFor(expired)).last_error_code, 'WHATSAPP_EXPIRED');
    assert.equal(calls.length, beforeUnknown);

    console.log('WhatsApp outbox MySQL passed: deduplicated claims, routing, payment and member rechecks, throttling, expiry, and ambiguous send fencing.');
  } finally { await db.end(); }
}

run().catch(error => { console.error(error.message); process.exitCode = 1; });
