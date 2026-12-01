'use strict';
const assert = require('node:assert/strict');
const { configuration, queueInventoryChange, sendTemplate, dispatch, stockThreshold } = require('../services/whatsappInventoryAlerts');
const env = {
  WHATSAPP_INVENTORY_ENABLED: 'true', WHATSAPP_PHONE_NUMBER_ID: '1000000000',
  WHATSAPP_INVENTORY_RECIPIENT: '+12025550199', WHATSAPP_ACCESS_TOKEN: 'fixture-no-provider-access',
  WHATSAPP_GRAPH_VERSION: 'v27.0', WHATSAPP_INVENTORY_TEMPLATE: 'voxel_inventory_event'
};
async function main() {
  const writes = [];
  const db = { query: async (sql, data) => writes.push(data) };
  const source = { source: 'operations-hub', item: 'PETG\nBlack', unit: 'kg', quantity: 2, limit: 2 };
  assert.equal(configuration({}), null);
  assert.equal(configuration({ ...env, WHATSAPP_PHONE_NUMBER_ID: '1/other' }), null);
  assert.equal(stockThreshold({}), 0);
  assert.equal(stockThreshold({ WHATSAPP_STOCK_BATCH_ALERT_LEVEL: '5' }), 5);
  assert.equal(await queueInventoryChange(db, source, {}), 0);
  assert.equal(await queueInventoryChange(db, { ...source, source: 'unknown-site' }, env), 0);
  assert.equal(await queueInventoryChange(db, source, env), 1);
  assert.deepEqual(writes[0].slice(1), ['operations-hub', 'item_added', 'PETG Black', '2 kg available (low stock: alert level 2)']);
  assert.equal(await queueInventoryChange(db, { ...source, previous: { quantity: '3', limit: '2' } }, env), 1);
  assert.equal(writes[1][2], 'low_stock');
  assert.equal(await queueInventoryChange(db, { ...source, previous: { quantity: '1', limit: '2' } }, env), 0);
  assert.equal(await queueInventoryChange(db, { ...source, quantity: 3, previous: { quantity: 2, limit: 2 } }, env), 0);
  assert.equal(await queueInventoryChange(db, { ...source, quantity: 0, previous: { quantity: 3, limit: 2 } }, env), 1);
  const row = { id: 3, source_key: 'operations-hub', event_kind: 'low_stock', item_label: 'PETG Black', event_detail: '2 kg available' };
  const cfg = configuration(env);
  assert.notEqual(cfg.binding, configuration({ ...env, WHATSAPP_INVENTORY_RECIPIENT: '+12025550198' }).binding);
  const mocked = await sendTemplate(row, cfg, async (url, request) => {
    assert.equal(url, 'https://graph.facebook.com/v27.0/1000000000/messages');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.Authorization, 'Bearer fixture-no-provider-access');
    const payload = JSON.parse(request.body);
    assert.equal(payload.to, '12025550199');
    assert.deepEqual(payload.template.components[0].parameters.map(x => x.text), ['Voxel Veda Operations Hub', 'Low stock', 'PETG Black', '2 kg available']);
    return { ok: true, json: async () => ({ messages: [{ id: 'wamid.test' }] }) };
  });
  assert.equal(mocked.status, 'accepted');
  assert.equal((await sendTemplate(row, cfg, async () => { throw Error('network'); })).status, 'uncertain');
  assert.equal((await sendTemplate(row, cfg, async () => ({ ok: false, status: 400, json: async () => ({ error: { code: 132001, message: 'private' } }) }))).code, 'META_132001');
  const results = [];
  let claimed = false;
  const raceDb = { query: async (sql, data) => {
    if (sql.includes('SELECT id,source_key')) return [[row]];
    if (sql.includes("SET status='sending'")) {
      const updated = !claimed; claimed = true;
      assert.equal(data[2], cfg.binding);
      return [{ affectedRows: updated ? 1 : 0 }];
    }
    if (sql.includes('SET status=?,outcome_code')) results.push(data);
    return [{}];
  } };
  const sent = await Promise.all([dispatch(raceDb, env, async () => mocked), dispatch(raceDb, env, async () => mocked)]);
  assert.equal(sent[0] + sent[1], 1);
  assert.deepEqual(results[0].slice(0, 4), ['accepted', 'META_ACCEPTED', 'wamid.test', 3]);
  console.log('WhatsApp inventory alerts: opt-in, event rules, Meta envelope and single claim passed.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
