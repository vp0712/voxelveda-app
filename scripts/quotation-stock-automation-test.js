'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
const previousSwitch = process.env.VV_OPERATIONS_AUTOMATION_ENABLED;
const records = new Map();
const notices = [];
const groupAlerts = [];
const stockQueries = [];
const groupReads = [];
let members = [7, 11];
let stock;
let snapshot;
let nextId = 1;
let failDeliveryFor;
let failGroupAlert = false;

const db = {
  async getConnection() { return db; },
  async beginTransaction() {
    snapshot = { records: new Map(records), notices: notices.length, groupAlerts: groupAlerts.length };
  },
  async commit() { snapshot = null; },
  async rollback() {
    records.clear();
    for (const [key, row] of snapshot.records) records.set(key, row);
    notices.length = snapshot.notices;
    groupAlerts.length = snapshot.groupAlerts;
    snapshot = null;
  },
  release() {},
  async query(sql, params) {
    if (/SELECT id, request_hash FROM rfqs WHERE request_key/.test(sql)) {
      return [[...records.values()].filter(row => row.request_key === params[0])];
    }
    if (/INSERT INTO rfqs/.test(sql)) {
      const id = nextId++;
      records.set(id, { id, request_key: params[6], request_hash: params[7] });
      return [{ insertId: id }];
    }
    assert.match(sql, /FROM stock_batches/);
    assert.match(sql, /expiry_date IS NULL OR expiry_date >= \?/);
    assert.match(sql, /IFNULL\(deleted, 0\) = 0/);
    assert.match(sql, /CAST\(LOWER\(TRIM\(product_name\)\) AS BINARY\) = CAST\(LOWER\(\?\) AS BINARY\)/);
    assert.match(params[0], /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(params[1], 'Synthetic Product');
    stockQueries.push(params);
    return [[stock]];
  }
};

Module._load = function (name, parent, main) {
  if (name === '../config/db') return db;
  if (name === '../services/auditService') return { logAudit: async () => {} };
  if (name === '../services/rfqSchema') return { ensureRfqSchema: async () => {} };
  if (name === './automationNoticeAccess' && parent.filename.endsWith('/quotationStockAutomation.js')) {
    return { listAutomationRecipients: async (connection, group) => {
      assert.equal(connection, db);
      assert.ok(snapshot, 'The group is resolved inside the RFQ transaction');
      assert.equal(group, 'quotation_stock');
      groupReads.push(group);
      return members;
    } };
  }
  if (name === './notificationService' && parent.filename.endsWith('/quotationStockAutomation.js')) {
    return { createNotification: async (connection, notice) => {
      assert.equal(connection, db);
      assert.ok(snapshot, 'The notice and RFQ use the same transaction');
      if (notice.userId === failDeliveryFor) throw new Error('Synthetic notification write failure');
      notices.push(notice);
    } };
  }
  if (name === './automationWhatsAppOutbox' && parent.filename.endsWith('/quotationStockAutomation.js')) {
    return { queueAutomationWhatsApp: async (connection, alert) => {
      assert.equal(connection, db);
      assert.ok(snapshot, 'The group alert uses the RFQ transaction');
      groupAlerts.push(alert);
      if (failGroupAlert) throw new Error('Synthetic outbox write failure');
    } };
  }
  return originalLoad.call(this, name, parent, main);
};

const { createRFQ } = require('../controllers/rfqController');
const body = {
  customer_name: 'Private Fixture Contact', email: 'private-fixture@example.invalid',
  phone: 'Private Fixture Phone', material: 'Synthetic Product', quantity: 4, application: 'Private Fixture Application'
};

async function create(key, fields = {}) {
  const req = { body: { ...body, ...fields }, get: name => name === 'Idempotency-Key' ? 'synthetic-' + key : undefined };
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
  await createRFQ(req, res);
  return res;
}

async function run() {
  process.env.VV_OPERATIONS_AUTOMATION_ENABLED = 'false';
  assert.equal((await create('disabled')).statusCode, 201);
  assert.equal(groupReads.length, 0);
  assert.equal(stockQueries.length, 0);

  process.env.VV_OPERATIONS_AUTOMATION_ENABLED = 'true';
  stock = { matched_batches: '2', matched_categories: '1', invalid_balances: '0', available_units: '0' };
  const first = await create('shortage');
  assert.equal(first.statusCode, 201);
  assert.deepEqual(notices.map(notice => notice.userId), members);
  assert.ok(notices.every(notice => notice.type === 'automation_quotation_stock_shortage' &&
    notice.linkedModule === 'RFQ' && notice.category === 'PRODUCTION' && notice.linkedRecordId === String(first.body.rfq_id) &&
    !JSON.stringify(notice).includes('Private Fixture') && !JSON.stringify(notice).includes(body.email)));
  const retry = await create('shortage');
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.rfq_id, first.body.rfq_id);
  assert.equal((await create('shortage', { quantity: 5 })).statusCode, 409);
  assert.equal(stockQueries.length, 1);
  assert.equal(notices.length, 2);
  assert.deepEqual(groupAlerts, [{
    group: 'quotation_stock', type: 'automation_quotation_stock_shortage', eventKey: String(first.body.rfq_id)
  }]);

  stock.available_units = '4';
  assert.equal((await create('covered')).statusCode, 201);
  assert.equal(notices.length, 2);
  stock.matched_categories = '2';
  assert.equal((await create('ambiguous')).statusCode, 201);
  stock.matched_batches = '0';
  stock.matched_categories = '0';
  assert.equal((await create('unmatched')).statusCode, 201);
  const queriesBeforeFraction = stockQueries.length;
  assert.equal((await create('fraction', { quantity: 1.5 })).statusCode, 201);
  assert.equal(stockQueries.length, queriesBeforeFraction);
  assert.equal(notices.length, 8);
  assert.ok(notices.slice(2).every(notice => notice.type === 'automation_quotation_stock_review'));
  assert.equal(groupAlerts.length, 4);
  assert.ok(groupAlerts.slice(1).every(alert => alert.type === 'automation_quotation_stock_review'));

  failDeliveryFor = 11;
  const beforeFailure = { records: records.size, notices: notices.length };
  assert.equal((await create('rollback')).statusCode, 500);
  assert.equal(records.size, beforeFailure.records);
  assert.equal(notices.length, beforeFailure.notices);
  failDeliveryFor = undefined;
  failGroupAlert = true;
  assert.equal((await create('rollback-outbox')).statusCode, 500);
  assert.equal(records.size, beforeFailure.records);
  assert.equal(notices.length, beforeFailure.notices);
  assert.equal(groupAlerts.length, 4);
  failGroupAlert = false;
  members = [];
  const queriesBeforeEmptyGroup = stockQueries.length;
  assert.equal((await create('empty-group')).statusCode, 201);
  assert.equal(stockQueries.length, queriesBeforeEmptyGroup);
  assert.equal(notices.length, beforeFailure.notices);
  assert.equal(groupAlerts.length, 4);

  console.log('Quotation stock automation passed: feature switch, group delivery, RFQ retries, stock coverage, manual review, and rollback.');
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  Module._load = originalLoad;
  if (previousSwitch === undefined) delete process.env.VV_OPERATIONS_AUTOMATION_ENABLED;
  else process.env.VV_OPERATIONS_AUTOMATION_ENABLED = previousSwitch;
});
