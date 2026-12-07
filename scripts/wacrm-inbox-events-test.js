'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const express = require('express');
const events = require('../services/wacrmInboxEvents');

const root = path.join(__dirname, '..');
const account = '6201fc4f-8c13-43c1-8793-1de4acc6a866';
const endpoint = '6362b191-dfe2-43a9-92a1-ddcb2fabb4f1';
const event = { id: crypto.randomUUID(), event: 'message.received', occurred_at: new Date().toISOString(),
  account_id: account, data: { conversation_id: crypto.randomUUID(), contact_id: crypto.randomUUID(),
    whatsapp_message_id: 'wamid.USE_THIS_FIXTURE_ONLY', content_type: 'text', text: 'Private customer message 🏁' } };
const secret = 'whsec_' + crypto.randomBytes(32).toString('base64url');
const env = { VV_WACRM_EVENTS_ENABLED: 'true', VV_WACRM_ACCOUNT_ID: account, VV_WACRM_WEBHOOK_ID: endpoint,
  VV_WACRM_WEBHOOK_SECRET: secret, VV_WACRM_RECIPIENT_ID: '7' };
function isolated(file, deps) {
  const filename = path.join(root, file), fallback = createRequire(filename);
  const output = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename,'utf8'), { module: output, process: { env }, Buffer, URL, console,
    require: (name) => Object.hasOwn(deps, name) ? deps[name] : fallback(name) }, { filename });
  return output.exports;
}

async function test() {
  const notifications = isolated('services/notificationService.js', {
    './notificationSchema': { ensureNotificationSchema: async () => {} },
    './ownerInventoryAlerts': { canReceiveInventoryAlerts: () => false },
    './wacrmInboxEvents': events
  });
  let active = true, permitted = true, role = 'staff', failNext = false, selections = 0, rollbacks = 0;
  const rows = new Set();
  const connection = { async beginTransaction(){}, async commit(){}, async rollback(){ rollbacks++; }, release(){},
    async query(sql, params) {
      if (sql.startsWith('SELECT id, role, permissions FROM users')) {
        assert.match(sql, /active=1 AND deleted_at IS NULL AND UPPER\(account_status\)='ACTIVE' FOR UPDATE/);
        assert.equal(params[0], 7);
        selections++;
        return [active ? [{id:7, role, permissions: permitted ? ['EDIT_CUSTOMERS'] : []}] : []];
      }
      assert.match(sql, /ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID\(id\)/);
      assert.equal(params[0], 7);
      assert.equal(params[6], 'WACRM');
      assert.equal(params[7], account);
      assert.equal(params[8], null);
      assert.doesNotMatch(JSON.stringify(params), /Private customer message|wamid|whsec_|USE_THIS_FIXTURE_ONLY/);
      if (failNext) { failNext = false; throw new Error('private fixture failure'); }
      rows.add(params.at(-1));
      return [{insertId:1}];
    } };
  const route = isolated('routes/wacrmInboxEvents.js', {
    '../config/db': {getConnection:async()=>connection},
    '../middleware/securityMiddleware': {rateLimit: () => (req,res,next)=>next()},
    '../services/notificationService': notifications,
    '../services/wacrmInboxEvents': { ...events, receive: (body, headers, options) =>
      events.receive(body, headers, { ...options, env }) }
  });
  const app = express(), routePath = '/api/integrations/wacrm/events';
  const application = fs.readFileSync(path.join(root,'app.js'),'utf8');
  const mount = application.indexOf("app.post('" + routePath + "'");
  assert.ok(mount > 0 && mount < application.indexOf('app.use(express.json('));
  app.post(routePath, ...route);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + routePath;
  async function post(payload=event, {modifier, headers = {}, seconds = 0, contentType = 'application/json'} = {}) {
    const t = Math.floor(Date.now()/1000) + seconds, original = JSON.stringify(payload);
    const signature = crypto.createHmac('sha256', secret).update(String(t)+'.'+original).digest('hex');
    return (await fetch(url, {method:'POST', body: modifier ? modifier(original) : original,
      headers:{ 'Content-Type':contentType, 'X-Wacrm-Event':payload.event, 'X-Wacrm-Webhook-Id':endpoint,
        'X-Wacrm-Signature':'t='+t+',v1='+signature, ...headers }})).status;
  }
  try {
    assert.equal(await post(), 204);
    assert.equal(await post(), 204);
    assert.equal(await post({...event, id:crypto.randomUUID()}), 204);
    assert.deepEqual(await Promise.all([post(), post({...event, id:crypto.randomUUID()})]), [204,204]);
    assert.equal(rows.size, 1);
    assert.equal(await post({...event, data:{...event.data, whatsapp_message_id:'wamid.unique2'}}), 204);
    assert.equal(rows.size, 2);
    const reads = selections;
    assert.equal(await post(event,{modifier:body=>body+' '}), 401);
    for (const seconds of [-600,600]) assert.equal(await post(event,{seconds}),401);
    assert.equal(await post(event,{headers:{'X-Wacrm-Webhook-Id':crypto.randomUUID()}}),403);
    assert.equal(await post({...event, account_id:crypto.randomUUID()}),403);
    assert.equal(await post({...event, event:'message.status_updated'}),400);
    assert.equal(await post({...event, id:[event.id]}),400);
    assert.equal(await post({...event, occurred_at:'not a timestamp'}),400);
    assert.equal(await post({...event, data:{text:'no message id'}}),400);
    assert.equal(await post({...event, data:{...event.data, contact_id:[event.data.contact_id]}}),400);
    assert.equal(await post({...event, data:{...event.data, content_type:'unknown'}}),400);
    assert.equal(await post({...event, data:{...event.data, text:{body:'invalid text shape'}}}),400);
    assert.equal(await post({...event, data:{...event.data, alternate_url:'/accounts'}}),400);
    assert.equal(await post(event,{contentType:'text/plain'}),415);
    assert.equal(await post({...event, data:{...event.data, text:'x'.repeat(70000)}}),413);
    assert.equal(selections,reads);
    assert.equal(await post({...event, data:{...event.data, content_type:'audio', text:null}}),204);
    assert.equal(rows.size,2);
    permitted = false; assert.equal(await post(),403);
    permitted = true; role = 'customer'; assert.equal(await post(),403);
    role = 'staff';
    permitted = true; active = false; assert.equal(await post(),403);
    active = true; failNext = true; assert.equal(await post(),503);
    assert.ok(rollbacks >= 3);
    const user = { id:7, role:'staff', permissions:['EDIT_CUSTOMERS'] };
    const row = {linked_module:'WACRM', linked_record_id:account};
    const visibility = notifications.visibleNotificationWhere(user);
    assert.ok(visibility.params.includes(account));
    assert.match(visibility.sql, /notifications\.linked_record_id=\?/);
    assert.equal((await notifications.resolveNotificationTarget(null,{...row,linked_record_id:crypto.randomUUID()},user)).target_status,'UNAVAILABLE');
    assert.equal((await notifications.resolveNotificationTarget(null,row,user)).target_status,'NONE');
    env.VV_WHATSAPP_CRM_ENABLED='true';
    assert.equal((await notifications.resolveNotificationTarget(null,row,user)).action_url,'/whatsapp-crm');
    env.COOKIE_DOMAIN = '.voxelveda.com';
    assert.equal((await notifications.resolveNotificationTarget(null,row,user)).target_status,'NONE');
    delete env.COOKIE_DOMAIN;
    for (const denied of [{...user,id:8}, {...user,role:'customer'}, {...user,active:0}, {...user,account_status:'SUSPENDED'},
      {...user,permission_boundary:['VIEW_CUSTOMERS']}, {...user,permissions:[],temporary_permissions:['EDIT_CUSTOMERS']}]) {
      assert.equal((await notifications.resolveNotificationTarget(null,row,denied)).target_status,'UNAVAILABLE');
      assert.match(notifications.visibleNotificationWhere(denied).sql,/NOT IN \('WACRM'\)\)/);
    }
    env.VV_WACRM_EVENTS_ENABLED='false';
    assert.equal(await post(),404);
    assert.equal((await notifications.resolveNotificationTarget(null,row,user)).target_status,'UNAVAILABLE');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
  console.log('PASS wacrm signed HTTP, raw parser bounds, recipient permission, semantic dedupe, privacy and read boundaries');
}
test().catch(error=>{ console.error(error); process.exitCode=1; });
