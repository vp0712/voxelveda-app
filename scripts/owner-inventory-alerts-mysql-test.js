'use strict';

// Actual authenticated HTTP against the database initialized by the retained
// MySQL gate. Never use a production URL, provider or inherited remote DB.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const config = require('../config/databaseConfig').buildDatabaseConfig(process.env).options;
if (process.env.NODE_ENV !== 'test' || process.env.REPAIR_DB_TEST !== 'true' ||
    config.database !== 'voxelveda_repair_test' || !['127.0.0.1','localhost','::1','mysql'].includes(config.host)) {
  throw new Error('Owner inventory proof requires the guarded disposable local voxelveda_repair_test database.');
}
const pool = require('../config/db');
const prefix = 'OWNER-INVENTORY-' + crypto.randomBytes(5).toString('hex');
const appOrigin = 'https://app.voxelveda.com';
Object.assign(process.env, { PUBLIC_APP_URL: appOrigin, ALLOWED_ORIGINS: appOrigin,
  JWT_SECRET: crypto.randomBytes(48).toString('hex'), VV_INVENTORY_ALERTS_ENABLED: 'true', VV_STOCK_BATCH_ALERT_LEVEL: '0' });
const processSheet = { received_date: '2026-12-01', po_number: prefix, supplier_batch: prefix,
  received_by: 'Synthetic receiver', inspected_by: 'Synthetic inspector', visual_condition: 'pass', dimension_check: 'pass',
  contamination_check: 'pass', storage_condition: 'pass', coa_available: 'yes', sds_available: 'yes', quarantine_status: 'released',
  final_disposition: 'accepted', approved_by: 'Synthetic authorised reviewer' };

function request(port, route, { cookie = '', method = 'GET', input, headers = {} } = {}) {
  const body = input === undefined ? null : JSON.stringify(input);
  const outgoing = { Host: 'app.voxelveda.com', 'X-Forwarded-Proto': 'https', Cookie: cookie, ...headers };
  if (!['GET','HEAD'].includes(method)) outgoing.Origin = appOrigin;
  if (body !== null) outgoing['Content-Type'] = 'application/json';
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method, headers: outgoing }, res => {
      let text = '';
      res.setEncoding('utf8'); res.on('data', value => { text += value; }); res.on('error', reject);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, headers: res.headers, data: res.headers['content-type']?.includes('json') ? JSON.parse(text) : null }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject); req.end(body);
  });
}
function ok(result) {
  assert.equal(result.status, 200, 'HTTP ' + result.status + ': ' + (result.data?.code || result.data?.message || 'non-JSON response'));
  assert(result.data); return result.data;
}
async function prepareInventoryHttpCompatibility() {
  // The retained gate intentionally starts with historical table subsets. Its
  // checks do not require all fields of the current stock HTTP workflow. Add
  // those fixture fields here, without changing migrations or original values.
  await require('../controllers/stockController').ensureStockTable();
  const definitions = {
    stock_batches: {
      category: 'VARCHAR(120) NULL', manufacture_date: 'DATE NULL', expiry_date: 'DATE NULL',
      box_qty: 'INT NOT NULL DEFAULT 0', box_price: 'DECIMAL(10,2) NOT NULL DEFAULT 0',
      unit_price: 'DECIMAL(10,2) NOT NULL DEFAULT 0', created_by: 'INT NULL', updated_by: 'INT NULL',
      created_at: 'DATETIME NULL DEFAULT NULL', updated_at: 'DATETIME NULL ON UPDATE CURRENT_TIMESTAMP'
    },
    stock_movements: {
      movement_type: "VARCHAR(40) NOT NULL DEFAULT 'issue'", issued_to: 'VARCHAR(180) NULL', notes: 'TEXT NULL',
      created_at: 'DATETIME NULL DEFAULT NULL'
    }
  };
  for (const [table, fields] of Object.entries(definitions)) {
    const [columns] = await pool.query('SHOW COLUMNS FROM ' + table);
    const names = columns.map(column => column.Field), selection = names.map(name => '`' + name + '`').join(',');
    const [original] = await pool.query('SELECT ' + selection + ' FROM ' + table + ' ORDER BY id');
    for (const [name, definition] of Object.entries(fields)) {
      if (!names.includes(name)) await pool.query('ALTER TABLE ' + table + ' ADD COLUMN `' + name + '` ' + definition);
    }
    if (!String(columns.find(column => column.Field === 'id')?.Extra).includes('auto_increment')) {
      await pool.query('ALTER TABLE ' + table + ' MODIFY COLUMN id INT NOT NULL AUTO_INCREMENT');
    }
    // Unknown legacy creation times stay NULL; new HTTP-created rows use the
    // current controller's normal database creation timestamp.
    if (!names.includes('created_at')) {
      await pool.query('ALTER TABLE ' + table + ' MODIFY COLUMN created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP');
      if (original.length) {
        const [creationTimes] = await pool.query('SELECT id,created_at FROM ' + table + ' WHERE id IN (' + original.map(() => '?').join(',') + ') ORDER BY id', original.map(row => row.id));
        assert.equal(creationTimes.length, original.length);
        assert(creationTimes.every(row => row.created_at === null), 'A future timestamp default must not invent creation times for the historical ' + table + ' fixtures.');
      }
    }
    assert.deepEqual((await pool.query('SELECT ' + selection + ' FROM ' + table + ' ORDER BY id'))[0], original,
      'Disposable compatibility setup preserves every pre-existing ' + table + ' value and ID.');
  }
}
async function main() {
  const [[identity]] = await pool.query('SELECT DATABASE() name'); assert.equal(identity.name, config.database);
  await prepareInventoryHttpCompatibility();
  const [[highest]] = await pool.query('SELECT COALESCE(MAX(id),0) id FROM users');
  const ownerId = Number(highest.id) + 10; assert(Number.isSafeInteger(ownerId) && ownerId + 3 < 2147483647);
  const permissions = ['VIEW_INVENTORY','EDIT_INVENTORY'];
  const actors = {
    owner: { id: ownerId, role: 'integration_fixture', permissions },
    foreign: { id: ownerId + 1, role: 'integration_fixture', permissions },
    readonly: { id: ownerId + 2, role: 'integration_fixture', permissions: ['VIEW_INVENTORY'] }
  };
  process.env.VV_ALERT_OWNER_USER_ID = String(ownerId);
  const { createAuthenticatedSession } = require('../services/authSessionService');
  for (const [label, user] of Object.entries(actors)) {
    Object.assign(user, { name: prefix + ' ' + label, username: prefix + '-' + label, email: label + '-' + prefix + '@example.invalid', session_version: 1 });
    await pool.query(`INSERT INTO users(id,name,username,email,password,role,permissions,active,account_status,session_version)
      VALUES(?,?,?,?,?,?,?,1,'ACTIVE',1)`, [user.id,user.name,user.username,user.email,'not-a-login-hash',user.role,JSON.stringify(user.permissions)]);
    const cookies = [];
    const session = await createAuthenticatedSession({ user, assuranceLevel: 2,
      req: { secure: true, ip: '127.0.0.1', headers: {}, get: () => 'Synthetic owner inventory proof' },
      res: { cookie: (name, value) => cookies.push(name + '=' + value) } });
    user.cookie = cookies.join('; '); user.sessionId = session.sessionId;
  }
  // Names changed after session issuance prove notification identity comes
  // from the actual users row, rather than a stale session or request body.
  for (const [actor, name] of [[actors.owner,'Synthetic Owner Reviewer'],[actors.foreign,'Synthetic Stock Writer']]) {
    await pool.query('UPDATE users SET name=? WHERE id=?', [name,actor.id]); actor.name = name;
  }
  const { createNotification, normaliseActionUrl } = require('../services/notificationService');
  const app = require('../app'), server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port;
  const api = (route, options = {}) => request(port, route, { cookie: actors.owner.cookie, ...options });
  const write = (route, input, cookie = actors.foreign.cookie, headers = {}) => api(route, { method: 'POST', input, cookie, headers });
  const inventoryList = cookie => api('/api/notifications?view=inventory&limit=100&page=1', { cookie });
  const events = async (route, id) => (await pool.query("SELECT * FROM notifications WHERE user_id=? AND linked_module='INVENTORY' AND action_url=? AND linked_record_id=? ORDER BY id", [ownerId,route,String(id)]))[0];
  const allEvents = async () => (await pool.query("SELECT * FROM notifications WHERE linked_module='INVENTORY' AND title LIKE ? ORDER BY id", ['%' + prefix + '%']))[0];
  const stockBody = (name, quantity, extra = {}) => ({ product_name: name, batch_code: name + '-PRIVATE-BATCH-947', category: 'Synthetic proof', unit_qty: quantity, unit_price: 2.5, ...extra });
  const materialBody = (type, name, quantity, extra = {}) => ({ inventory_type: type, item_name: name, reference_code: name,
    unit_label: type === 'packaging' ? 'pcs' : 'kg', input_qty: 10, current_qty: quantity, unit_price: 2.5, reorder_level: 2,
    process_sheet: { ...processSheet }, notes: 'Synthetic private notes', ...extra });
  const proof = { fixture_only: true, real_authenticated_http: true, local_mysql_only: true, no_real_email: true, no_real_push: true };
  const titleFor = (action,item,actor) => action + ' · ' + item + ' by ' + actor.name;
  const assertLatest = async (route,id,type,action,item,actor) => {
    const rows = await events(route,id), row = rows.at(-1);
    assert.equal(row.type,type); assert.equal(row.title,titleFor(action,item,actor)); assert.equal(row.user_id,ownerId); assert.equal(row.category,'PRODUCTION');
    return rows;
  };
  try {
    assert.equal((await api('/api/stock', { cookie: '' })).status, 401);
    assert.equal((await api('/api/notifications?view=inventory', { cookie: '' })).status, 401);
    assert.equal(ok(await inventoryList(actors.owner.cookie)).notifications.length, 0);
    ok(await api('/api/stock?limit=1&page=1')); ok(await api('/api/materials?limit=1&page=1'));
    assert.equal((await allEvents()).length, 0, 'Listing existing records cannot generate historical inventory alerts.');
    const denied = await write('/api/stock', stockBody(prefix + '-DENIED', 3), actors.readonly.cookie);
    assert.equal(denied.status, 403); assert.equal(denied.data.code, 'PERMISSION_DENIED');
    assert.equal((await pool.query('SELECT COUNT(*) n FROM stock_batches WHERE product_name=?', [prefix + '-DENIED']))[0][0].n, 0);

    const stockName = prefix + '-STOCK', savedStock = ok(await write('/api/stock', stockBody(stockName, 5, { actor_name:'Forged request actor', actor:'Forged request actor' }))), stockId = Number(savedStock.stock_id);
    let stockEvents = await events('/stock', stockId);
    assert.deepEqual(stockEvents.map(row => row.type), ['inventory_item_added']);
    await assertLatest('/stock',stockId,'inventory_item_added','New stock added',stockName,actors.foreign);
    assert.ok(!stockEvents[0].title.includes('PRIVATE-BATCH') && !stockEvents[0].title.includes('Forged request actor'));
    assert.equal(Number((await pool.query('SELECT current_unit_qty FROM stock_batches WHERE id=?', [stockId]))[0][0].current_unit_qty), 5);
    const issue = { stock_id: stockId, quantity: 5, issued_to: 'Synthetic work order', notes: 'Synthetic stock issue' }, issueKey = crypto.randomUUID();
    const issued = await Promise.all([0,1].map(() => write('/api/stock/issue', issue, actors.foreign.cookie, { 'Idempotency-Key': issueKey })));
    for (const result of issued) ok(result);
    assert.equal(issued[0].data.movement_id, issued[1].data.movement_id);
    stockEvents = await events('/stock', stockId);
    assert.deepEqual(stockEvents.map(row => row.type), ['inventory_item_added','inventory_low_stock'], 'Concurrent issue retries persist one actual downward crossing.');
    await assertLatest('/stock',stockId,'inventory_low_stock','Low stock',stockName,actors.foreign);
    assert.equal((await pool.query('SELECT COUNT(*) n FROM stock_movements WHERE stock_id=? AND voided_at IS NULL', [stockId]))[0][0].n, 1);
    const conflict = await write('/api/stock/issue', { ...issue, quantity: 1 }, actors.foreign.cookie, { 'Idempotency-Key': issueKey });
    assert.equal(conflict.status, 409); assert.equal((await events('/stock', stockId)).length, 2);
    ok(await write('/api/stock', stockBody(stockName, 8, { id: stockId }),actors.owner.cookie));
    assert.equal((await assertLatest('/stock',stockId,'inventory_item_updated','Stock updated',stockName,actors.owner)).length, 3, 'A real restock emits one update rather than a low-stock event.');
    const secondIssue = ok(await write('/api/stock/issue', { ...issue, quantity: 3 }, actors.foreign.cookie, { 'Idempotency-Key': crypto.randomUUID() }));
    assert.equal((await assertLatest('/stock',stockId,'inventory_low_stock','Low stock',stockName,actors.foreign)).length, 4, 'A new crossing emits one new low event, without an additional update copy.');
    ok(await write('/api/stock/movement/update', { ...issue, id: secondIssue.movement_id, quantity: 2 },actors.owner.cookie));
    const beforeUnchangedCorrection = await assertLatest('/stock',stockId,'inventory_item_updated','Stock updated',stockName,actors.owner);
    assert.equal(beforeUnchangedCorrection.length, 5);
    ok(await write('/api/stock/movement/update', { ...issue, id: secondIssue.movement_id, quantity: 2, notes:'Notes changed without changing quantity' }));
    assert.deepEqual(await events('/stock',stockId),beforeUnchangedCorrection, 'An unchanged same-batch correction never reports its temporary restore-and-deduct as two changes.');
    ok(await write('/api/stock/movement/update', { ...issue, id: secondIssue.movement_id, quantity: 3 }));
    assert.equal((await assertLatest('/stock',stockId,'inventory_low_stock','Low stock',stockName,actors.foreign)).length, 6, 'A correction is evaluated from its net committed balance.');
    ok(await write('/api/stock/movement/delete',{id:secondIssue.movement_id},actors.owner.cookie));
    const afterVoid = await assertLatest('/stock',stockId,'inventory_item_updated','Stock updated',stockName,actors.owner);
    assert.equal(afterVoid.length,7); assert.equal(Number((await pool.query('SELECT current_unit_qty FROM stock_batches WHERE id=?',[stockId]))[0][0].current_unit_qty),3);
    assert.equal(ok(await write('/api/stock/movement/delete',{id:secondIssue.movement_id},actors.owner.cookie)).replayed,true);
    assert.deepEqual(await events('/stock',stockId),afterVoid,'A repeated void does not restore quantity or publish another update.');
    const thirdIssue = ok(await write('/api/stock/issue',{...issue,quantity:3},actors.foreign.cookie,{'Idempotency-Key':crypto.randomUUID()}));
    assert.equal((await assertLatest('/stock',stockId,'inventory_low_stock','Low stock',stockName,actors.foreign)).length,8);
    const otherStockName = prefix + '-OTHER-STOCK', otherStockId = Number(ok(await write('/api/stock',stockBody(otherStockName,4),actors.owner.cookie)).stock_id);
    await assertLatest('/stock',otherStockId,'inventory_item_added','New stock added',otherStockName,actors.owner);
    ok(await write('/api/stock/movement/update',{...issue,id:thirdIssue.movement_id,stock_id:otherStockId,quantity:3}));
    assert.equal((await assertLatest('/stock',stockId,'inventory_item_updated','Stock updated',stockName,actors.foreign)).length,9);
    assert.equal((await assertLatest('/stock',otherStockId,'inventory_item_updated','Stock updated',otherStockName,actors.foreign)).length,2);
    const acrossBeforeRepeat = [await events('/stock',stockId),await events('/stock',otherStockId)];
    ok(await write('/api/stock/movement/update',{...issue,id:thirdIssue.movement_id,stock_id:otherStockId,quantity:3}));
    assert.deepEqual([await events('/stock',stockId),await events('/stock',otherStockId)],acrossBeforeRepeat,'Retrying an already-applied cross-batch correction emits no extra source or target event.');
    ok(await write('/api/stock/movement/update',{...issue,id:thirdIssue.movement_id,stock_id:stockId,quantity:3},actors.owner.cookie));
    assert.equal((await assertLatest('/stock',stockId,'inventory_low_stock','Low stock',stockName,actors.owner)).length,10);
    assert.equal((await assertLatest('/stock',otherStockId,'inventory_item_updated','Stock updated',otherStockName,actors.owner)).length,3);
    assert.equal(Number((await pool.query('SELECT current_unit_qty FROM stock_batches WHERE id=?',[stockId]))[0][0].current_unit_qty),0);
    assert.equal(Number((await pool.query('SELECT current_unit_qty FROM stock_batches WHERE id=?',[otherStockId]))[0][0].current_unit_qty),4);
    const invalidIssue = await write('/api/stock/issue', { ...issue, quantity: 999 }); assert.equal(invalidIssue.status, 400);
    assert.equal((await events('/stock', stockId)).length, 10);

    const materialIds = [];
    for (const type of ['raw_material','packaging']) {
      const route = type === 'packaging' ? '/packaging' : '/raw-material', name = prefix + '-' + type;
      const body = materialBody(type, name, 2), created = ok(await write('/api/materials', body)), id = Number(created.material_id);
      materialIds.push(id);
      const noun=type==='packaging'?'packaging':'raw material', capital=type==='packaging'?'Packaging':'Raw material';
      let savedBody={...body,id};
      const save=async(patch,cookie=actors.foreign.cookie)=>{savedBody={...savedBody,...patch};return ok(await write('/api/materials',savedBody,cookie));};
      let rows = await events(route, id);
      assert.deepEqual(rows.map(row => row.type), ['inventory_item_added'], 'An initially low item emits one combined creation notice.');
      await assertLatest(route,id,'inventory_item_added','New '+noun+' added',name,actors.foreign); assert.ok(['HIGH','CRITICAL'].includes(rows[0].priority));
      await save({current_qty:1});
      const beforeMaterialNotes=await assertLatest(route,id,'inventory_item_updated',capital+' updated',name,actors.foreign);assert.equal(beforeMaterialNotes.length,2);
      await save({notes:'Synthetic changed private note'});
      assert.deepEqual(await events(route,id),beforeMaterialNotes,'A real change while low produces one update; notes-only changes produce none.');
      await save({current_qty:4},actors.owner.cookie);
      assert.equal((await assertLatest(route,id,'inventory_item_updated',capital+' updated',name,actors.owner)).length,3);
      await save({reorder_level:5},actors.owner.cookie);
      assert.equal((await assertLatest(route,id,'inventory_low_stock','Low '+noun,name,actors.owner)).length,4,'A saved threshold identifying a new shortage still emits one low event.');
      await save({reorder_level:5});assert.equal((await events(route,id)).length,4);
      await save({reorder_level:2});assert.equal((await events(route,id)).length,4,'Returning to a healthy threshold without changing quantity emits no update.');
      await save({current_qty:2});
      assert.equal((await assertLatest(route,id,'inventory_low_stock','Low '+noun,name,actors.foreign)).length,5);
      await save({input_qty:11},actors.owner.cookie);
      assert.equal((await assertLatest(route,id,'inventory_item_updated',capital+' updated',name,actors.owner)).length,6,'Input-only changes emit one update even when available quantity stays the same.');
      const inputMovement=(await pool.query('SELECT * FROM material_movements WHERE material_id=? ORDER BY id DESC LIMIT 1',[id]))[0][0];
      assert.equal(Number(inputMovement.input_qty_before),10);assert.equal(Number(inputMovement.input_qty_after),11);assert.equal(Number(inputMovement.current_qty_before),2);assert.equal(Number(inputMovement.current_qty_after),2);
      await save({notes:'Another private note without a quantity change'});assert.equal((await events(route,id)).length,6);
      await save({current_qty:1.5});
      rows=await assertLatest(route,id,'inventory_item_updated',capital+' updated',name,actors.foreign);assert.equal(rows.length,7);
      await save({input_qty:'11.000',current_qty:'1.500'});assert.deepEqual(await events(route,id),rows,'Equivalent stored decimal quantities do not create duplicate updates.');
      assert.deepEqual(rows.map(row=>row.type),['inventory_item_added','inventory_item_updated','inventory_item_updated','inventory_low_stock','inventory_low_stock','inventory_item_updated','inventory_item_updated']);
      const movement = (await pool.query('SELECT * FROM material_movements WHERE material_id=? ORDER BY id DESC LIMIT 1', [id]))[0][0];
      assert.equal(Number(movement.current_qty_after), 1.5, 'Notification balances agree with the committed material movement.');
    }
    const all = await allEvents(); assert.equal(all.length, 27); assert.ok(all.every(row => row.user_id === ownerId));
    for (const row of all) assert.equal(normaliseActionUrl(row.action_url), row.action_url);
    const list = ok(await inventoryList(actors.owner.cookie));
    assert.equal(list.inventory_view_available, true); assert.equal(list.total, all.length);
    assert.equal(ok(await api('/api/notifications?view=inventory&limit=1')).inventory_unread, all.length);
    assert.deepEqual(list.notifications.map(row => Number(row.id)).sort((a,b) => a-b), all.map(row => Number(row.id)).sort((a,b) => a-b));
    assert.equal(ok(await inventoryList(actors.foreign.cookie)).notifications.length, 0);
    assert.equal(ok(await inventoryList(actors.foreign.cookie)).inventory_view_available, false);
    const notice = all[0];
    const target = ok(await api('/api/notifications/' + notice.id + '/target'));
    assert.equal(target.target_status, 'AVAILABLE'); assert.equal(target.action_url, '/stock');
    assert.equal((await api('/api/notifications/' + notice.id + '/target', { cookie: actors.foreign.cookie })).status, 404);
    const opened = ok(await api('/api/notifications/' + notice.id + '/open', { method: 'POST', input: {} }));
    assert.equal(opened.notification.is_read, 1); assert.equal((await pool.query('SELECT is_read FROM notifications WHERE id=?', [notice.id]))[0][0].is_read, 1);
    assert.equal((await api('/api/notifications/' + notice.id + '/unread', { method: 'PATCH', input: {}, cookie: actors.foreign.cookie })).status, 404);
    assert.equal((await pool.query('SELECT is_read FROM notifications WHERE id=?', [notice.id]))[0][0].is_read, 1, 'A foreign unread request preserves the owner\'s committed read state.');
    const unread = ok(await api('/api/notifications/' + notice.id + '/unread', { method: 'PATCH', input: {} }));
    assert.equal(unread.is_read, false); assert.equal((await pool.query('SELECT is_read FROM notifications WHERE id=?', [notice.id]))[0][0].is_read, 0);
    ok(await write('/api/stock/delete', { id: stockId }));
    assert.equal((await api('/api/notifications/' + notice.id + '/target')).status, 404, 'Archived stock cannot remain actionable through an old alert.');
    assert.equal(ok(await inventoryList(actors.owner.cookie)).total, 17);
    ok(await write('/api/stock/restore', { id: stockId }));
    assert.equal(ok(await api('/api/notifications/' + notice.id + '/target')).action_url, '/stock');
    assert.equal((await events('/stock', stockId)).length, 10, 'Archive/restore preserves original alerts without creating a new item or quantity-change event.');
    for (const [index, type] of ['raw_material','packaging'].entries()) {
      const id = materialIds[index], route = type === 'packaging' ? '/packaging' : '/raw-material';
      const materialNotice = (await events(route,id))[0];
      ok(await write('/api/materials/delete', { id, inventory_type: type }));
      assert.equal((await api('/api/notifications/' + materialNotice.id + '/target')).status, 404);
      ok(await write('/api/materials/restore', { id, inventory_type: type }));
      assert.equal(ok(await api('/api/notifications/' + materialNotice.id + '/target')).action_url, route);
      assert.equal((await events(route,id)).length, 7);
    }

    const generalId = Number(await createNotification(pool, { userId: ownerId, type: 'inventory_fixture_general', category: 'SYSTEM', title: prefix + ' general activity', message: 'Synthetic unrelated event', linkedModule: 'SYSTEM', dedupeKey: prefix + '-general' }));
    const globalUnread = ok(await api('/api/notifications/unread-count')).unread;
    assert.equal(ok(await inventoryList(actors.owner.cookie)).unread, globalUnread, 'Inventory view does not substitute its filtered total for the global unread badge.');
    ok(await api('/api/notifications/mark-all-read?view=inventory', { method: 'POST', input: {} }));
    assert.equal((await pool.query('SELECT is_read FROM notifications WHERE id=?', [generalId]))[0][0].is_read, 0, 'Inventory read-all never consumes unrelated activity.');
    assert.equal(ok(await api('/api/notifications/unread-count')).unread, 1);

    const rawBefore = (await pool.query("SELECT * FROM notifications WHERE user_id=? AND linked_module='INVENTORY' ORDER BY id", [ownerId]))[0];
    for (const change of [{ role: 'integration_fixture', permissions: [] }, { role: 'client', permissions }]) {
      await pool.query('UPDATE users SET role=?,permissions=? WHERE id=?', [change.role,JSON.stringify(change.permissions),ownerId]);
      const hidden = ok(await inventoryList(actors.owner.cookie)); assert.equal(hidden.inventory_view_available, false); assert.equal(hidden.notifications.length, 0);
      assert.equal((await api('/api/notifications/' + notice.id + '/target')).status, 404);
      const suppressedName = prefix + '-SUPPRESSED-' + change.role + '-' + change.permissions.length;
      ok(await write('/api/stock', stockBody(suppressedName, 1)));
      assert.equal((await allEvents()).length, all.length, 'A configured ID without permanent source authority cannot receive new alerts.');
    }
    await pool.query('UPDATE users SET role=?,permissions=? WHERE id=?', [actors.owner.role,JSON.stringify(permissions),ownerId]);
    for (const state of [{ active: 0, status: 'ACTIVE' }, { active: 1, status: 'SUSPENDED' }]) {
      await pool.query('UPDATE users SET active=?,account_status=? WHERE id=?', [state.active,state.status,ownerId]);
      assert.equal((await inventoryList(actors.owner.cookie)).status, 401);
      ok(await write('/api/stock', stockBody(prefix + '-BLOCKED-' + state.active, 1)));
      assert.equal((await allEvents()).length, all.length, 'Inactive or blocked owners do not receive new alerts.');
    }
    await pool.query("UPDATE users SET active=1,account_status='ACTIVE' WHERE id=?", [ownerId]);
    assert.deepEqual((await pool.query("SELECT * FROM notifications WHERE user_id=? AND linked_module='INVENTORY' ORDER BY id", [ownerId]))[0], rawBefore, 'Permission/status checks preserve existing notification history.');

    // Fail after the real INSERT inside the source transaction, not in a mock
    // controller. HTTP error logging outside that transaction may still persist.
    const originalGetConnection = pool.getConnection; let inserted = false;
    // The rearm is a committed quantity update. Preserve that event, then
    // require the subsequent failed downward crossing to roll back completely.
    ok(await write('/api/stock', stockBody(stockName, 9, { id: stockId }),actors.owner.cookie));
    assert.equal((await assertLatest('/stock',stockId,'inventory_item_updated','Stock updated',stockName,actors.owner)).length,11);
    const beforeFailure = { moves: (await pool.query('SELECT * FROM stock_movements WHERE stock_id=? ORDER BY id', [stockId]))[0], events: await events('/stock', stockId) };
    const beforeFailedIssue = (await pool.query('SELECT * FROM stock_batches WHERE id=?', [stockId]))[0][0];
    const beforeFailedAudits = (await pool.query("SELECT * FROM audit_logs WHERE module='Inventory' AND actor_id=? ORDER BY id", [actors.foreign.id]))[0];
    pool.getConnection = async function () {
      const connection = await originalGetConnection.call(pool), query = connection.query, release = connection.release;
      connection.release = function () { connection.query = query; connection.release = release; return release.call(connection); };
      connection.query = async function (sql, params) {
        const result = await query.call(connection, sql, params);
        if (!inserted && /^\s*INSERT INTO notifications\b/i.test(String(sql))) { inserted = true; throw Object.assign(new Error('Synthetic notification INSERT failure'), { code: 'FIXTURE_OWNER_NOTICE_FAILED' }); }
        return result;
      };
      return connection;
    };
    try { assert.equal((await write('/api/stock/issue', { ...issue, quantity: 1 }, actors.foreign.cookie, { 'Idempotency-Key': crypto.randomUUID() })).status, 500); }
    finally { pool.getConnection = originalGetConnection; }
    assert.equal(inserted, true); assert.deepEqual((await pool.query('SELECT * FROM stock_batches WHERE id=?', [stockId]))[0][0], beforeFailedIssue);
    assert.deepEqual((await pool.query('SELECT * FROM stock_movements WHERE stock_id=? ORDER BY id', [stockId]))[0], beforeFailure.moves);
    assert.deepEqual(await events('/stock', stockId), beforeFailure.events, 'Notification failure rolls back the stock balance, movement and partial event.');
    assert.deepEqual((await pool.query("SELECT * FROM audit_logs WHERE module='Inventory' AND actor_id=? ORDER BY id", [actors.foreign.id]))[0], beforeFailedAudits, 'The failed source write cannot leave a successful business audit transition.');

    const inventoryPush = require('../services/inventoryDeviceNoticeService');
    Object.assign(process.env, { DEVICE_PUSH_WORKER_ENABLED: 'true', DEVICE_PUSH_FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
      project_id: 'synthetic-owner-inventory', client_email: 'synthetic@example.invalid', private_key: 'fixture-never-signed' }) });
    const installation = { id: crypto.randomUUID(), secret: crypto.randomBytes(32).toString('base64url'), token: crypto.randomBytes(48).toString('base64url') };
    const deviceHeaders = { 'X-VV-Installation': installation.id, 'X-VV-Installation-Key': installation.secret };
    const deviceApi = (method, suffix, input, cookie = actors.owner.cookie) => api('/api/device-notices/installation' + suffix,
      { method, input, cookie, headers: deviceHeaders });
    const registration = { platform: 'android', installed_version: '1', destination: { token: installation.token } };
    ok(await deviceApi('PUT','',registration));
    const beforeOverview = ok(await deviceApi('GET','/inventory'));
    assert.equal(beforeOverview.eligible, true); assert.equal(beforeOverview.enabled, false); assert.equal(beforeOverview.last_delivery, null);
    const lowItem = ok(await write('/api/stock', stockBody(prefix + '-SUMMARY-LOW', 0)));
    assert.deepEqual(ok(await deviceApi('GET','/inventory')).low_stock, { ...beforeOverview.low_stock, batches: beforeOverview.low_stock.batches + 1 });
    ok(await write('/api/stock/delete', { id: lowItem.stock_id }));
    assert.deepEqual(ok(await deviceApi('GET','/inventory')).low_stock, beforeOverview.low_stock);
    assert.equal((await deviceApi('PUT','/inventory',{})).status, 422);
    assert.deepEqual(ok(await deviceApi('PUT','/inventory',{ enabled: true })), { eligible: true, enabled: true });
    assert.deepEqual(ok(await deviceApi('GET','/inventory',undefined,actors.foreign.cookie)), { eligible: false, enabled: false, last_delivery: null, low_stock: null });
    assert.equal((await deviceApi('PUT','/inventory',{ enabled: true },actors.foreign.cookie)).status, 403);
    assert.equal(ok(await deviceApi('GET','/inventory')).enabled, true, 'A foreign account cannot consume or replace the owner\'s consent.');
    const [[bound]] = await pool.query('SELECT * FROM notice_inventory_bindings WHERE installation_id=?', [installation.id]);
    const newPushSource = async label => {
      const source = ok(await write('/api/stock', stockBody(prefix + '-PUSH-' + label, 3)));
      return { sourceId: Number(source.stock_id), notice: (await events('/stock',source.stock_id))[0] };
    };
    const delivery = async id => (await pool.query('SELECT * FROM notice_inventory_deliveries WHERE installation_id=? AND notification_id=?', [installation.id,id]))[0][0];
    const pushed = [], acceptPush = async (platform,destination,payload) => {
      pushed.push({platform,destination,payload}); return { status: 'accepted', code: 'FIXTURE_INVENTORY_ACCEPTED' };
    };
    assert.equal(ok(await deviceApi('GET','/inventory')).last_delivery, null, 'No delivery history is read from before the current consent.');
    const missedSource = await newPushSource('OUTAGE');
    await pool.query('UPDATE notifications SET created_at=NOW()-INTERVAL 11 MINUTE WHERE id=?', [missedSource.notice.id]);
    assert.deepEqual(ok(await deviceApi('GET','/inventory')).last_delivery, { status: 'missed' });
    await inventoryPush.dispatchInventoryNotices(process.env,acceptPush);
    assert.equal(pushed.length, 0); assert.equal(await delivery(missedSource.notice.id), undefined);
    assert(ok(await inventoryList(actors.owner.cookie)).notifications.some(notice => String(notice.id) === String(missedSource.notice.id)));
    const wrongInstallation = await api('/api/device-notices/installation/inventory', { headers: { ...deviceHeaders,
      'X-VV-Installation-Key': crypto.randomBytes(32).toString('base64url') } });
    assert.equal(ok(wrongInstallation).last_delivery, null, 'Delivery state requires the current installation credential.');
    // No sleep or timestamp rewriting: a genuine immediate post-consent HTTP
    // write must survive the legacy second-precision notification timestamp.
    const firstPush = await newPushSource('IMMEDIATE');
    assert.deepEqual(ok(await deviceApi('GET','/inventory')).last_delivery, { status: 'queued' });
    ok(await deviceApi('PUT','/inventory',{ enabled: true }));
    assert.deepEqual((await pool.query('SELECT * FROM notice_inventory_bindings WHERE installation_id=?', [installation.id]))[0][0], bound);
    await Promise.all([inventoryPush.dispatchInventoryNotices(process.env,acceptPush),inventoryPush.dispatchInventoryNotices(process.env,acceptPush)]);
    assert.equal(pushed.length, 1); assert.equal(pushed[0].platform, 'android'); assert.equal(pushed[0].destination.token, installation.token);
    assert.deepEqual(pushed[0].payload, { kind: 'inventory', title: 'Voxel Veda', body: firstPush.notice.title, tag: 'vv-inventory-' + firstPush.notice.id });
    assert.equal(pushed[0].payload.body,titleFor('New stock added',prefix+'-PUSH-IMMEDIATE',actors.foreign));
    assert.ok(!JSON.stringify(pushed[0].payload).includes('PRIVATE-BATCH') && !JSON.stringify(pushed[0].payload).includes('Synthetic private notes'));
    assert.equal((await delivery(firstPush.notice.id)).status, 'accepted'); assert.equal((await delivery(firstPush.notice.id)).attempts, 1);
    assert.deepEqual(ok(await deviceApi('GET','/inventory')).last_delivery, { status: 'accepted' });
    assert.equal((await pool.query('SELECT COUNT(*) n FROM notice_inventory_deliveries WHERE installation_id=?', [installation.id]))[0][0].n, 1, 'Consent never backfills previously saved inventory notices.');
    await inventoryPush.dispatchInventoryNotices(process.env,acceptPush); assert.equal(pushed.length, 1, 'Accepted owner pushes do not repeat after dispatch restart.');
    const legacyPush=await newPushSource('LEGACY');
    await pool.query('UPDATE notifications SET title=?,message=? WHERE id=?',[
      'New item: '+prefix+'-PUSH-LEGACY (batch PRIVATE-BATCH-947)',
      'Stock | 947 units available; private source notes and batch fields',legacyPush.notice.id]);
    await inventoryPush.dispatchInventoryNotices(process.env,acceptPush);
    assert.equal(pushed.length,2);assert.deepEqual(pushed[1].payload,{kind:'inventory',title:'Voxel Veda',body:'New Voxel Veda alert',tag:'vv-inventory-'+legacyPush.notice.id},'A genuine old-format source notice remains generic instead of exposing its legacy detail text.');
    await inventoryPush.dispatchInventoryNotices(process.env,acceptPush);assert.equal(pushed.length,2);
    assert.equal((await pool.query('SELECT release_opt_in,owner_id FROM notice_installations WHERE id=?', [installation.id]))[0][0].release_opt_in, 0);
    assert.equal((await pool.query('SELECT COUNT(*) n FROM notice_attendance_bindings WHERE installation_id=?', [installation.id]))[0][0].n, 0, 'Inventory consent never enrolls attendance or public release channels.');

    const retrySource = await newPushSource('RETRY'); let retryCalls = 0;
    const retryPush = async () => { retryCalls++; return retryCalls === 1 ? { status:'retry',code:'FIXTURE_RATE_LIMIT' } : { status:'accepted',code:'FIXTURE_RETRY_ACCEPTED' }; };
    await inventoryPush.dispatchInventoryNotices(process.env,retryPush);
    assert.equal((await delivery(retrySource.notice.id)).status, 'queued');
    await inventoryPush.dispatchInventoryNotices(process.env,retryPush); assert.equal(retryCalls, 1);
    await pool.query("UPDATE notice_inventory_deliveries SET next_attempt_at=DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 1 SECOND) WHERE installation_id=? AND notification_id=? AND status='queued'", [installation.id,retrySource.notice.id]);
    await inventoryPush.dispatchInventoryNotices(process.env,retryPush);
    assert.equal(retryCalls, 2); assert.equal((await delivery(retrySource.notice.id)).status, 'accepted'); assert.equal((await delivery(retrySource.notice.id)).attempts, 2);
    const expiredQueue = await newPushSource('EXPIRED-QUEUE');
    await inventoryPush.dispatchInventoryNotices(process.env,async () => ({ status:'retry',code:'FIXTURE_RATE_LIMIT' }));
    assert.equal((await delivery(expiredQueue.notice.id)).status, 'queued');
    await pool.query('UPDATE notifications SET created_at=NOW()-INTERVAL 11 MINUTE WHERE id=?', [expiredQueue.notice.id]);
    await pool.query('UPDATE notice_inventory_deliveries SET next_attempt_at=UTC_TIMESTAMP(3) WHERE installation_id=? AND notification_id=?', [installation.id,expiredQueue.notice.id]);
    assert.deepEqual(ok(await deviceApi('GET','/inventory')).last_delivery, { status:'missed' });
    await inventoryPush.dispatchInventoryNotices(process.env,async () => { throw new Error('An expired retry reached the push provider'); });
    assert.deepEqual(ok(await deviceApi('GET','/inventory')).last_delivery, { status:'skipped' });
    const permissionSource = await newPushSource('REVOKED'); let revokedCalls = 0;
    await inventoryPush.dispatchInventoryNotices(process.env,async () => { revokedCalls++; return { status:'retry',code:'FIXTURE_PENDING_PERMISSION_RECHECK' }; });
    await pool.query('UPDATE users SET permissions=JSON_ARRAY() WHERE id=?', [ownerId]);
    await pool.query("UPDATE notice_inventory_deliveries SET next_attempt_at=DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 1 SECOND) WHERE installation_id=? AND notification_id=? AND status='queued'", [installation.id,permissionSource.notice.id]);
    await inventoryPush.dispatchInventoryNotices(process.env,async () => { throw new Error('Revoked authority reached the push transport'); });
    assert.equal(revokedCalls, 1); assert.equal((await delivery(permissionSource.notice.id)).status, 'skipped');
    assert.equal(ok(await deviceApi('GET','/inventory')).eligible, false);
    await pool.query('UPDATE users SET permissions=? WHERE id=?', [JSON.stringify(permissions),ownerId]);
    ok(await deviceApi('PUT','/inventory',{ enabled: true }));
    const unknownSource = await newPushSource('UNCERTAIN'); let unknownCalls = 0;
    const unknownPush = async () => { unknownCalls++; return { status:'uncertain',code:'FIXTURE_PROVIDER_OUTCOME_UNKNOWN' }; };
    await inventoryPush.dispatchInventoryNotices(process.env,unknownPush);
    assert.equal((await delivery(unknownSource.notice.id)).status, 'uncertain');
    await inventoryPush.dispatchInventoryNotices(process.env,unknownPush); assert.equal(unknownCalls, 1, 'Unknown provider acceptance is held rather than automatically resent.');
    const archivedPush = await newPushSource('ARCHIVED');
    ok(await write('/api/stock/delete', { id: archivedPush.sourceId }));
    await inventoryPush.dispatchInventoryNotices(process.env,unknownPush); assert.equal(unknownCalls, 1, 'Source archival blocks a pending push.');
    assert.notEqual((await delivery(archivedPush.notice.id))?.status, 'accepted');
    const optedOutSource = await newPushSource('OPTED-OUT');
    assert.equal(ok(await deviceApi('DELETE','/inventory')).enabled, false);
    await inventoryPush.dispatchInventoryNotices(process.env,unknownPush); assert.equal(unknownCalls, 1);
    assert.notEqual((await delivery(optedOutSource.notice.id))?.status, 'accepted');
    ok(await deviceApi('PUT','',registration)); ok(await deviceApi('PUT','/inventory',{ enabled: true }));
    const logoutSource = await newPushSource('LOGOUT');
    ok(await api('/api/auth/logout', { method: 'POST', input: {}, headers: deviceHeaders }));
    assert.equal((await pool.query('SELECT COUNT(*) n FROM notice_inventory_bindings WHERE installation_id=?', [installation.id]))[0][0].n, 0);
    await inventoryPush.dispatchInventoryNotices(process.env,unknownPush); assert.equal(unknownCalls, 1);
    assert.notEqual((await delivery(logoutSource.notice.id))?.status, 'accepted', 'Explicit logout cancels the actual session\'s owner push consent.');
    Object.assign(proof, { stock_create: true, initial_low_combined: true, stock_and_material_crossing_rearm: true,
      all_quantity_changes_once:true,input_only_material_changes:true,decimal_quantity_equivalence:true,stock_void_retry:true,
      same_and_cross_batch_corrections:true,fresh_database_actor_names:true,untrusted_actor_fields_ignored:true,
      movement_correction_crossing: true, concurrent_issue_retry: true, owner_only_events: all.length, scoped_notification_http: true,
      global_unread_preserved: true, foreign_permission_customer_inactive_blocked_denied: true, transactional_notification_failure: true,
      no_historical_backfill: true, compatibility_originals_preserved: true, own_unread_foreign_denied: true,
      safe_first_party_targets: true, native_push_http_opt_in: true, push_sender_simulated: true,
      exact_owner_device_only: true, concurrent_push_claim_once: true, safe_actor_item_push_preview: true, legacy_preview_generic:true,push_retry_and_uncertainty: true,
      push_source_permission_optout_logout_rechecks: true, missed_push_status_preserves_in_app: true,
      owner_low_stock_summary: true, native_device_receipt_unverified: true });
    if (process.env.OWNER_INVENTORY_PROOF_DIR) { await fs.mkdir(process.env.OWNER_INVENTORY_PROOF_DIR, { recursive: true }); await fs.writeFile(path.join(process.env.OWNER_INVENTORY_PROOF_DIR, 'owner-inventory-mysql.json'), JSON.stringify(proof,null,2)); }
    console.log('OWNER_INVENTORY_MYSQL_OK: authenticated stock/material quantity changes, fresh actor/item snapshots, same/cross-batch corrections and void retries, scoped owner visibility, safe push previews with legacy fallback, global unread, permission/status isolation and atomic notification rollback. Disposable fixtures only.');
  } finally { await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => pool.end());
