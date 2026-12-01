'use strict';
const assert = require('node:assert/strict');
const svc = require('../services/ownerInventoryAlerts');
const approved = { VV_INVENTORY_ALERTS_ENABLED: 'true', VV_ALERT_OWNER_USER_ID: '42' };
const event = { source:'raw_material', id:8, item:'Black\nPETG', unit:'kg', quantity:2, limit:2 };
async function main() {
  const noDb = { async query() { throw Error('unexpected database access'); } };
  assert.equal(await svc.addOwnerInventoryAlert(noDb,event,{}), null);
  assert.equal(await svc.addOwnerInventoryAlert(noDb,event,{...approved,VV_ALERT_OWNER_USER_ID:'1e2'}), null);
  assert.equal(await svc.addOwnerInventoryAlert(noDb,{...event,source:'outside'},approved), null);
  assert.equal(await svc.addOwnerInventoryAlert(noDb,{...event,previous:{quantity:1,limit:2}},approved), null);
  assert.equal(await svc.addOwnerInventoryAlert(noDb,{...event,quantity:3,previous:{quantity:1,limit:2}},approved), null);
  let owner = {id:42,role:'staff',permissions:['VIEW_INVENTORY'],active:1,account_status:'ACTIVE',deleted_at:null};
  const db = { async query(sql,args) {
    assert.match(sql,/active = 1 AND deleted_at IS NULL/);
    assert.match(sql,/role,permissions,active,account_status,deleted_at/);
    assert.deepEqual(args,[42]);
    return [[owner]];
  } };
  const captured = [];
  const write = async (tx, notice) => { assert.equal(tx,db); captured.push(notice); return captured.length; };
  assert.equal(await svc.addOwnerInventoryAlert(db,event,approved,write), 1);
  assert.equal(captured[0].title,'New item: Black PETG');
  assert.equal(captured[0].actionUrl,'/raw-material');
  assert.equal(captured[0].linkedModule,'INVENTORY');
  assert.equal(captured[0].userId,42);
  assert.equal(captured[0].type,'inventory_item_added');
  assert.equal(captured[0].category,'PRODUCTION');
  assert.equal(captured[0].priority,'HIGH');
  assert.equal(captured[0].message,'Raw Materials | 2 kg available (alert level: 2).');
  assert.equal(captured.length,1,'An initially low item produces one combined create notice.');
  assert.deepEqual(captured[0].dedupeKey,svc.notificationFor(event,42).dedupeKey);
  const crossing = {...event,previous:{quantity:'3',limit:'2'}};
  await svc.addOwnerInventoryAlert(db,crossing,approved,write);
  assert.equal(captured[1].type,'inventory_low_stock');
  assert.notDeepEqual(captured[1].dedupeKey,svc.notificationFor(crossing,42).dedupeKey);
  assert.equal(await svc.addOwnerInventoryAlert({query:async()=>[[]]},event,approved,write),null);
  assert.equal(svc.stockAlertLevel({}),0);
  assert.equal(svc.stockAlertLevel({VV_STOCK_BATCH_ALERT_LEVEL:'5'}),5);
  for(const value of ['', '0', '-1', '1e2', '42.0', ' 42', '42 ', '2147483648', '9'.repeat(30), [42], {}, true, 42]) {
    assert.equal(svc.configuredOwner({...approved,VV_ALERT_OWNER_USER_ID:value}),null,'Only a canonical internal INT user ID enables alerts.');
  }
  assert.equal(svc.configuredOwner({...approved,VV_ALERT_OWNER_USER_ID:'2147483647'}),2147483647);
  for(const value of ['TRUE',true,'1','false',undefined])assert.equal(svc.configuredOwner({...approved,VV_INVENTORY_ALERTS_ENABLED:value}),null);
  for(const value of ['-1','1.5','1e2','1000000000',[],{}])assert.equal(svc.stockAlertLevel({VV_STOCK_BATCH_ALERT_LEVEL:value}),0);

  assert.equal(svc.canReceiveInventoryAlerts(owner,approved),true);
  assert.equal(svc.canReceiveInventoryAlerts({id:42,role:'admin',permissions:[]},approved),true,'Permanent original role grants remain usable in the authenticated projection.');
  for(const denied of [
    {...owner,id:43}, {...owner,active:0}, {...owner,deleted_at:'2026-12-01'},
    ...['LOCKED','SUSPENDED','DISABLED','TERMINATED'].map(account_status=>({...owner,account_status})),
    ...['client','customer','viewer','view_only',' Customer '].map(role=>({...owner,role})),
    {...owner,permissions:[],temporary_permissions:['VIEW_INVENTORY']},
    {...owner,permissions:[],break_glass_permissions:['VIEW_INVENTORY']},
    {...owner,permission_boundary:['VIEW_DASHBOARD']}, {...owner,role:''}
  ]) {
    assert.equal(svc.canReceiveInventoryAlerts(denied,approved),false);
    owner=denied;
    const before=captured.length;
    assert.equal(await svc.addOwnerInventoryAlert(db,event,approved,write),null,'Stored account changes are enforced at insertion, independently of the actor.');
    assert.equal(captured.length,before);
  }
  owner={id:42,role:'staff',permissions:'["VIEW_INVENTORY"]',active:1,account_status:'ACTIVE',deleted_at:null};
  assert.equal(svc.canReceiveInventoryAlerts(owner,{}),false);

  for(const invalid of [
    null, {...event,id:0}, {...event,id:'1e2'}, {...event,id:2147483648}, {...event,source:'__proto__'},
    {...event,quantity:NaN}, {...event,limit:Infinity}, {...event,item:'\n\u200e'},
    {...event,previous:{quantity:null,limit:2}}, {...event,previous:{quantity:'bad',limit:2}},
    {...event,previous:{quantity:3,limit:undefined}},
    {...event,quantity:3,limit:2,previous:{quantity:3,limit:1}},
    {...event,quantity:4,limit:2,previous:{quantity:3,limit:1}}
  ])assert.equal(await svc.addOwnerInventoryAlert(noDb,invalid,approved),null,'Invalid and still-healthy balances must not read accounts or emit a crossing.');
  assert.equal(svc.notificationFor({...event,quantity:3,limit:4,previous:{quantity:3,limit:1}},42).type,'inventory_low_stock','A saved per-item reorder change from healthy to low is a real transition.');
  assert.equal(svc.notificationFor({...event,quantity:4,limit:5,previous:{quantity:3,limit:1}},42).type,'inventory_low_stock','Use the authoritative before/after quantity and each saved reorder level.');
  assert.equal(svc.notificationFor({...event,quantity:3,limit:4,previous:{quantity:3,limit:4}},42),null,'An unchanged low threshold does not repeat a notice.');
  assert.equal(svc.notificationFor({...event,quantity:0.3,limit:0.3,previous:{quantity:'0.301',limit:'0.300'}},42).type,'inventory_low_stock');
  assert.equal(svc.notificationFor({...event,quantity:0.301,limit:0.3,previous:{quantity:'0.302',limit:'0.300'}},42),null);
  for(const source of ['raw_material','packaging']) {
    const precise=svc.notificationFor({...event,source,quantity:0.1+0.2,limit:0.3,previous:{quantity:0.301,limit:0.3}},42);
    assert.equal(precise.type,'inventory_low_stock');
    assert.match(precise.message,/\| 0\.3 kg available \(alert level: 0\.3\)\./,'Display and comparison use the persisted three-decimal quantity.');
    assert.equal(svc.notificationFor({...event,source,quantity:0.3,limit:0.1+0.2,previous:{quantity:0.1+0.2,limit:'0.300'}},42),null,'Previous and current quantities and thresholds share the same persisted precision.');
  }
  const stable={...crossing,eventId:'saved-audit-integrity-1'};
  const first=svc.notificationFor(stable,42),replay=svc.notificationFor(stable,42);
  assert.deepEqual(first.dedupeKey,replay.dedupeKey,'A persisted source write gives retries one identity.');
  assert.notDeepEqual(first.dedupeKey,svc.notificationFor({...stable,eventId:'saved-audit-integrity-2'},42).dedupeKey,'A later recrossing after replenishment remains a distinct event.');
  assert.equal(svc.notificationFor({...event,quantity:3,previous:{quantity:2,limit:2}},42),null,'Replenishment rearms without producing an alert.');
  assert.deepEqual(svc.notificationFor({...event,eventId:'other-audit'},42).dedupeKey,svc.notificationFor(event,42).dedupeKey,'Creation identity is tied to its persisted source, not its HTTP attempt.');
  for(const [source,actionUrl] of [['stock','/stock'],['raw_material','/raw-material'],['packaging','/packaging']]) {
    const notice=svc.notificationFor({...event,source},42);assert.equal(notice.actionUrl,actionUrl);assert.equal(notice.linkedRecordId,'8');
  }

  const sensitive=Object.assign(new Error('INSERT INTO notifications private-item quantity=123'),{code:'ER_BAD_FIELD_ERROR',sql:'private SQL',sqlMessage:'private SQL message'});
  for(const failing of [()=>svc.addOwnerInventoryAlert({query:async()=>{throw sensitive;}},event,approved,write),()=>svc.addOwnerInventoryAlert(db,event,approved,async()=>{throw sensitive;})]) {
    await assert.rejects(failing,error=>{
      assert.equal(error.code,'OWNER_INVENTORY_ALERT_UNAVAILABLE');assert.equal(error.message,'The inventory alert could not be recorded.');
      assert(!Object.hasOwn(error,'sql'));assert(!Object.hasOwn(error,'sqlMessage'));assert(!Object.hasOwn(error,'cause'));return true;
    });
  }
  await assert.rejects(()=>svc.addOwnerInventoryAlert(db,event,approved,async()=>{throw Object.assign(new Error('private SQL'),{code:'ER_LOCK_DEADLOCK'});}),error=>error.code==='ER_LOCK_DEADLOCK'&&!error.message.includes('private'));
  console.log('Owner inventory alerts: starter behavior, strict configuration, current permanent owner authority, exact decimal crossings/rearming, durable retry identities, fixed links and sanitized failures passed.');
}
main().catch(error => { console.error(error); process.exitCode=1; });
