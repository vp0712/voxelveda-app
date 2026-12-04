'use strict';

const assert = require('node:assert/strict');
const { createHmac, createECDH, generateKeyPairSync, randomBytes, verify } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { join } = require('node:path');
const { normalizeDestination, verifyProducer, releaseRecord, updateApplies, noticePayload } = require('../services/deviceNoticePolicy');
const { publishRelease } = require('./publish-device-release-notice');

function subscription() {
  const key = createECDH('prime256v1');
  key.generateKeys();
  return { endpoint:'https://fcm.googleapis.com/fcm/send/fixture', keys:{
    p256dh:key.getPublicKey().toString('base64url'), auth:randomBytes(16).toString('base64url') } };
}

async function policyChecks() {
  const good = subscription();
  assert.deepEqual(normalizeDestination('web', good),good);
  for (const endpoint of ['http://fcm.googleapis.com/a', 'https://127.0.0.1/a', 'https://user@fcm.googleapis.com/a',
    'https://fcm.googleapis.com.example.invalid/a', 'https://fcm.googleapis.com:777/a','https://voxelveda.com/a']) {
    assert.equal(normalizeDestination('web',{...good,endpoint}),null);
  }
  assert.equal(normalizeDestination('web',{...good,keys:{...good.keys,auth:'invalid'}}),null);
  assert.equal(normalizeDestination('android',{token:'fixture:token_'+'x'.repeat(80)}).token.length,94);
  assert.equal(normalizeDestination('ios',{token:'AB'.repeat(32)}).token,'ab'.repeat(32));
  const secret = 'a'.repeat(64), ts = '1782000000', body = Buffer.from('{"version":"fixture"}');
  const signature = createHmac('sha256',secret).update(ts+'.').update(body).digest('hex');
  assert(verifyProducer(secret,ts,signature,body,Number(ts)*1000));
  assert(!verifyProducer(secret,ts,signature,body,Number(ts)*1000+301000));
  assert(!verifyProducer(secret,ts,signature,Buffer.from('{}'),Number(ts)*1000));
  assert.equal(releaseRecord('android','52').action,'https://play.google.com/store/apps/details?id=com.voxelveda.app');
  assert.equal(releaseRecord('ios','2.8.10','12345678').action,'https://apps.apple.com/app/id12345678');
  assert(!releaseRecord('ios','2.8.10','redirect.invalid'));
  assert(updateApplies('ios','2.8.9','2.8.10'));
  assert(!updateApplies('ios','2.10.0','2.9'));
  assert(!updateApplies('android','52','52'));
  assert.deepEqual(noticePayload('team',7),{kind:'team',title:'Voxel Veda',body:'Voxel Veda activity is ready',tag:'vv-team-7'});
  assert.deepEqual(noticePayload('attendance',7),{kind:'attendance',title:'Voxel Veda',body:'Attendance activity',tag:'vv-attendance-7'});
  for (const [type,label] of Object.entries({TIMESHEET_REVIEW_NEEDED:'Timesheet needs review',TIMESHEET_REVIEW_REMINDER:'Timesheet review still pending',TIMESHEET_WEEK_ENDING:'Timesheet week ends soon'})) {
    assert.deepEqual(noticePayload('attendance',7,type),{kind:'attendance',title:'Voxel Veda',body:label,tag:'vv-attendance-7'});
  }
  const preview = 'New stock added · PLA by Admin';
  assert.deepEqual(noticePayload('inventory',7,preview),{kind:'inventory',title:'Voxel Veda',body:preview,tag:'vv-inventory-7'});
  assert.equal(noticePayload('inventory',7,'Stock updated · PLA\nBlue by Warehouse Operator').body,'Stock updated · PLA Blue by Warehouse Operator');
  for (const title of ['New item: PLA (batch 12)', 'Low stock: PLA', 'Stock updated · PLA', 'Unknown · PLA by Admin', 'Stock updated · ' + 'x'.repeat(180) + ' by Admin']) {
    assert.equal(noticePayload('inventory',7,title).body,'New Voxel Veda alert');
  }
  assert.equal(noticePayload('attendance',7,preview).body,'Attendance activity');
  assert.equal(noticePayload('team',7,preview).body,'Voxel Veda activity is ready');
  const liveRevision = 'b'.repeat(40);
  let sent = 0;
  const fetcher = async (url, options) => {
    if (url.endsWith('/api/ready')) return Response.json({ready:true,deployment_sha:liveRevision});
    assert.equal(url,'https://app.voxelveda.com/api/device-notices/verified-release');
    assert(verifyProducer(secret,options.headers['X-VV-Release-Time'],options.headers['X-VV-Release-Signature'],Buffer.from(options.body)));
    assert.deepEqual(JSON.parse(options.body),{platform:'web',version:liveRevision,proof:'production-readiness'});
    sent++;
    return Response.json({recorded:true});
  };
  await assert.rejects(publishRelease('web','a'.repeat(40),{DEVICE_RELEASE_WEBHOOK_SECRET:secret}, fetcher), /does not serve/);
  assert.equal(sent,0);
  assert.deepEqual(await publishRelease('web',liveRevision,{DEVICE_RELEASE_WEBHOOK_SECRET:secret},fetcher),{recorded:true});
  assert.equal(sent,1);
}

async function workerChecks() {
  const handlers = new Map(), calls = [], windows = [];
  const self = { location: {origin:'https://app.voxelveda.com'}, addEventListener:(name,handler) => handlers.set(name,handler),
    registration:{showNotification:(...args) => { calls.push(['show', ...args]); }},
    clients:{matchAll:async () => windows,openWindow:async path => calls.push(['open',path])} };
  runInNewContext(readFileSync(join(__dirname,'../public/device-notices-sw.js'),'utf8'),{self,URL});
  assert(!handlers.has('fetch'),'The notification-only worker must never serve cached private HTML.');
  async function event(name, input) {
    let operation;
    handlers.get(name)({...input,waitUntil:value => { operation = value; }});
    await operation;
  }
  await event('push',{data:{json:() => ({kind:'team',title:'private label',body:'sensitive detail',path:'/private/path',tag:'vv-team-7'})}});
  assert.equal(calls[0][2].body,'Voxel Veda activity is ready');
  assert.equal(calls[0][2].data.kind,'team');
  assert.deepEqual(Object.keys(calls[0][2].data),['kind']);
  await event('notificationclick',{notification:{close(){},data:{kind:'team',path:'https://malicious.invalid/'}}});
  assert.deepEqual(calls.at(-1),['open','/dashboard?team_activity=1']);
  await event('notificationclick',{notification:{close(){},data:{kind:'release'}}});
  assert.deepEqual(calls.at(-1),['open','/updates']);
  windows.push({url:'https://app.voxelveda.com/invoices',focus:async () => calls.push(['focus']),postMessage:message => calls.push(['message',message])});
  await event('notificationclick',{notification:{close(){},data:{kind:'team'}}});
  assert.equal(calls.at(-1)[1].kind,'team');
  assert.deepEqual(calls.at(-2),['focus']);
}

async function nativeBridgeChecks() {
  for (const nativePlatform of ['android','ios']) {
  const hooks = new Map();
  const plugin = {
    addListener: async (name, fn) => hooks.set(name,fn),
    checkPermissions: async () => ({receive:'denied'}),
    requestPermissions: async () => ({receive:'granted'}),
    register: async () => hooks.get('registration')({value:'fixture-device-token'}),
    unregister: async () => {}
  };
  const window = { Capacitor: { isNativePlatform:() => true, getPlatform:() => nativePlatform, isPluginAvailable:() => true,
    Plugins:{ PushNotifications:plugin,VoxelVedaApp:{getAppInfo:async () => ({versionName:'2.1',versionCode:40,pushConfigured:true})} } } };
  runInNewContext(readFileSync(join(__dirname,'../public/native-device-push.js'),'utf8'),{
    window,location:{origin:'https://app.voxelveda.com'},setTimeout,clearTimeout });
  const bridge = window.VVNativeDevicePush;
  assert.equal((await bridge.info()).build,40);
  assert.equal(await bridge.permission(),'denied');
  assert.equal(await bridge.request(),'granted');
  assert.equal((await bridge.register()).token,'fixture-device-token');
  hooks.get('pushNotificationActionPerformed')({actionId:'tap',notification:{data:{kind:'team',url:'https://example.invalid'}}});
  const seen = [];
  const detach = bridge.onTap(notice => seen.push(notice.kind));
  hooks.get('pushNotificationActionPerformed')({actionId:'tap',notification:{data:{kind:'release'}}});
  hooks.get('pushNotificationActionPerformed')({actionId:'tap',notification:{data:{kind:'attendance'}}});
  hooks.get('pushNotificationActionPerformed')({actionId:'dismiss',notification:{data:{kind:'team'}}});
  hooks.get('pushNotificationActionPerformed')({actionId:'tap',notification:{data:{kind:'unsafe'}}});
  assert.deepEqual(seen,['team','release','attendance']);
  detach();
  hooks.get('pushNotificationActionPerformed')({actionId:'tap',notification:{data:{kind:'attendance',url:'https://example.invalid'}}});
  const cold = [];
  bridge.onTap(notice => cold.push({kind:notice.kind,tapped:notice.tapped}));
  assert.deepEqual(cold,[{kind:'attendance',tapped:true}]);
  const previews=[];
  bridge.onTap(notice => previews.push(JSON.parse(JSON.stringify(notice))));
  for (const body of ['Timesheet needs review','Timesheet review still pending','Timesheet week ends soon']) {
    hooks.get('pushNotificationReceived')({body,data:{kind:'attendance',staff_id:42,hours:99,url:'https://private.invalid'}});
    assert.deepEqual(previews.at(-1),{kind:'attendance',tapped:false,body},nativePlatform+' keeps only exact generic foreground timesheet phrases');
  }
  for (const body of ['Employee Alice worked 12 hours','Timesheet needs review · Alice','<b>Timesheet needs review</b>',null,{}]) {
    hooks.get('pushNotificationReceived')({body,data:{kind:'attendance',body:'Timesheet needs review',staff_id:42}});
    assert.deepEqual(previews.at(-1),{kind:'attendance',tapped:false,body:'Attendance activity'},nativePlatform+' never forwards arbitrary or nested private preview text');
  }
  hooks.get('pushNotificationActionPerformed')({actionId:'tap',notification:{body:'Timesheet needs review',data:{kind:'attendance',staff_id:42}}});
  assert.deepEqual(previews.at(-1),{kind:'attendance',tapped:true},nativePlatform+' tap routing remains kind-only');
  }
  console.log('Device-notice policy, browser worker, and native bridge fixtures passed: production gate, signature, private content, permission, registration, and cold/warm routing.');
}

async function attendanceApnsCheck() {
  const {createRequire} = require('node:module');
  const servicePath = join(__dirname,'../services/devicePushTransport.js');
  const local = createRequire(servicePath), service = {exports:{}};
  const {privateKey,publicKey} = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const deviceToken = randomBytes(32).toString('hex');
  const keyId = 'FIXTUREKEY', teamId = 'FIXTUREIOS';
  const pem=privateKey.export({format:'pem',type:'pkcs8'}),der=privateKey.export({format:'der',type:'pkcs8'});
  const baseEnv={DEVICE_PUSH_APNS_KEY_ID:keyId,DEVICE_PUSH_APNS_TEAM_ID:teamId,DEVICE_PUSH_APNS_PRIVATE_KEY:pem};
  let observed=0,expectedPublicKey=publicKey,expectedHost='https://api.push.apple.com',clock=Date.now(),lastClaims,lastBearer;
  let simulation={status:200};
  let payload=noticePayload('attendance',7);
  const pendingReplies=[];
  class FixtureDate extends Date { static now(){return clock;} }
  const fakeHttp2 = {connect(host){
    assert.equal(host,expectedHost);
    if(simulation.connectError)throw new Error('Synthetic connection setup failure');
    const client = new EventEmitter();
    client.destroy = () => {};
    client.request = headers => {
      assert.equal(headers[':method'],'POST');
      assert.equal(headers[':path'],'/3/device/'+deviceToken);
      assert.equal(headers['apns-topic'],'com.voxelveda.app');
      assert.equal(headers['apns-push-type'],'alert');
      assert.equal(headers['apns-priority'],'10');
      assert.equal(headers['apns-collapse-id'],payload.tag);
      const [header,claims,signature] = headers.authorization.replace(/^bearer /,'').split('.');
      assert.deepEqual(JSON.parse(Buffer.from(header,'base64url')),{alg:'ES256',kid:keyId});
      lastClaims=JSON.parse(Buffer.from(claims,'base64url'));lastBearer=headers.authorization;
      assert.equal(lastClaims.iss,teamId);
      assert(verify('sha256',Buffer.from(`${header}.${claims}`),{key:expectedPublicKey,dsaEncoding:'ieee-p1363'},Buffer.from(signature,'base64url')));
      const request = new EventEmitter();
      request.end = content => {
        const reply={...simulation};
        assert.deepEqual(JSON.parse(content),{aps:{alert:{title:'Voxel Veda',body:payload.body},sound:'default'},kind:payload.kind});
        observed++;
        if(reply.endError)throw new Error('Synthetic write outcome unknown');
        const respond=()=>{
          if(reply.streamError){request.emit('error',new Error('Synthetic private network error'));return;}
          request.emit('response',{':status':reply.status});
          if(reply.body!==undefined)request.emit('data',reply.body);
          else if(reply.reason!==undefined)request.emit('data',JSON.stringify({reason:reply.reason}));
          request.emit('end');
        };
        if(reply.deferred)pendingReplies.push(respond);else queueMicrotask(respond);
      };
      return request;
    };
    return client;
  }};
  runInNewContext(readFileSync(servicePath,'utf8'),{
    module:service,require:name=>name==='node:http2'?fakeHttp2:local(name),Buffer,setTimeout,clearTimeout,
    Date:FixtureDate,
    fetch:()=>{throw new Error('The APNs fixture cannot contact a real provider.');}
  });
  const transport=service.exports,send=(env=baseEnv)=>transport.sendDeviceNotice('ios',{token:deviceToken},payload,env);
  for(const key of [pem,pem.replaceAll('\n','\\n'),pem.replaceAll('\n','\\r\\n'),JSON.stringify(pem),
    Buffer.from(pem).toString('base64'),Buffer.from(pem.replaceAll('\n','\\n')).toString('base64'),der.toString('base64'),der.toString('base64').replace(/=+$/,'')]){
    const env={...baseEnv,DEVICE_PUSH_APNS_KEY_ID:' '+keyId+'\n',DEVICE_PUSH_APNS_TEAM_ID:'\t'+teamId+' ',DEVICE_PUSH_APNS_PRIVATE_KEY:key};
    assert.equal(transport.apnsReadiness(env),'READY');assert.equal(transport.configured('ios',env),true);
    assert.equal((await send(env)).status,'accepted');
  }
  assert.equal(observed,8);
  const beforeInvalid=observed;
  const rsa=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs8'});
  const wrongCurve=generateKeyPairSync('ec',{namedCurve:'secp384r1'}).privateKey.export({format:'pem',type:'pkcs8'});
  const edKey=generateKeyPairSync('ed25519').privateKey.export({format:'pem',type:'pkcs8'});
  for(const key of ['not-a-private-key','@@@',Buffer.from('bad DER').toString('base64'),rsa,wrongCurve,edKey,publicKey.export({format:'pem',type:'spki'}),23,{}]){
    const env={...baseEnv,DEVICE_PUSH_APNS_PRIVATE_KEY:key};assert.equal(transport.apnsReadiness(env),'INVALID_KEY');assert.equal(transport.configured('ios',env),false);
    const result=await send(env);assert.equal(result.code,'APNS_KEY_INVALID');assert.equal(result.status,'failed');assert.equal(result.dead,false);
  }
  for(const value of [null,'','  '])assert.equal(transport.apnsReadiness({...baseEnv,DEVICE_PUSH_APNS_PRIVATE_KEY:value}),'MISSING');
  assert.equal(transport.apnsReadiness({}),'MISSING');assert.equal((await send({})).code,'APNS_NOT_CONFIGURED');
  for(const field of ['DEVICE_PUSH_APNS_KEY_ID','DEVICE_PUSH_APNS_TEAM_ID'])for(const value of [123,{},'invalid\nidentifier','invalid identifier']){
    const env={...baseEnv,[field]:value};assert.equal(transport.apnsReadiness(env),'INVALID_IDS');assert.equal((await send(env)).code,'APNS_INVALID_IDS');
  }
  assert.equal(observed,beforeInvalid,'Invalid configuration cannot initiate any APNs request.');
  const outcomes=[
    [200,undefined,'accepted','HTTP_200',false],
    [400,'BadDeviceToken','failed','APNS_BAD_DEVICE_TOKEN',false],
    [400,'DeviceTokenNotForTopic','failed','APNS_DEVICE_TOKEN_NOT_FOR_TOPIC',false],
    [403,'TopicDisallowed','failed','APNS_TOPIC_DISALLOWED',false],
    [403,'InvalidProviderToken','failed','APNS_INVALID_PROVIDER_TOKEN',false],
    [403,'MissingProviderToken','failed','APNS_MISSING_PROVIDER_TOKEN',false],
    [403,'ExpiredProviderToken','retry','APNS_EXPIRED_PROVIDER_TOKEN',false],
    [429,'TooManyRequests','retry','APNS_TOO_MANY_REQUESTS',false],
    [429,'TooManyProviderTokenUpdates','retry','APNS_TOO_MANY_PROVIDER_TOKEN_UPDATES',false],
    [500,'InternalServerError','retry','APNS_INTERNAL_SERVER_ERROR',false],
    [503,'ServiceUnavailable','retry','APNS_SERVICE_UNAVAILABLE',false],
    [503,'Shutdown','retry','APNS_SHUTDOWN',false],
    [400,'IdleTimeout','retry','APNS_IDLE_TIMEOUT',false],
    [410,'Unregistered','failed','APNS_UNREGISTERED',true],
    [410,undefined,'failed','APNS_HTTP_410',false],
    [400,'Synthetic private provider detail','failed','APNS_HTTP_400',false]
  ];
  for(const [status,reason,resultStatus,code,dead]of outcomes){simulation={status,reason};const result=await send();assert.equal(result.status,resultStatus);assert.equal(result.code,code);assert.equal(Boolean(result.dead),dead);assert.ok(!JSON.stringify(result).includes('Synthetic private'));}
  simulation={status:403,reason:'ExpiredProviderToken'};await send();const oldIssuedAt=lastClaims.iat;clock+=1000;
  simulation={status:200};await send();assert.equal(lastClaims.iat,oldIssuedAt+1,'A definite expired-provider-token rejection invalidates only the cached bearer for safe bounded retry.');
  simulation={status:403,reason:'ExpiredProviderToken',deferred:true};const lateRejection=send();
  simulation={status:403,reason:'ExpiredProviderToken'};await send();clock+=1000;
  simulation={status:200};await send();const refreshedBearer=lastBearer;
  pendingReplies.shift()();await lateRejection;clock+=1000;await send();
  assert.equal(lastBearer,refreshedBearer,'A late rejection for an older bearer cannot evict a newer valid bearer and churn concurrent provider tokens.');
  const oldBearer=lastBearer,rotated=generateKeyPairSync('ec',{namedCurve:'prime256v1'});expectedPublicKey=rotated.publicKey;
  await send({...baseEnv,DEVICE_PUSH_APNS_PRIVATE_KEY:rotated.privateKey.export({format:'pem',type:'pkcs8'})});assert.notEqual(lastBearer,oldBearer,'Corrected private material under the same IDs cannot reuse a bearer signed by the previous key.');expectedPublicKey=publicKey;
  expectedHost='https://api.sandbox.push.apple.com';assert.equal((await send({...baseEnv,DEVICE_PUSH_APNS_SANDBOX:'true'})).status,'accepted');expectedHost='https://api.push.apple.com';
  for(const fault of ['streamError','connectError','endError']){simulation={[fault]:true};const result=await send();assert.equal(result.status,'uncertain');assert.equal(result.code,'APNS_TRANSPORT_UNKNOWN');assert.equal(Boolean(result.dead),false);}
  simulation={status:400,body:'not JSON private provider body'};assert.equal((await send()).code,'APNS_HTTP_400');
  simulation={status:200};
  payload=noticePayload('inventory',8,'Stock updated · PLA by Admin');
  assert.equal(payload.body,'Stock updated · PLA by Admin');
  assert.equal((await send()).status,'accepted');
  console.log('Attendance APNs fixtures passed: validated EC P-256 PEM/escaped/base64/DER, safe readiness, no-network config rejection, trimmed IDs, priority10, real JWT verification/key rotation, allowlisted provider outcomes and uncertainty without consent loss. No external request.');
}

async function attendanceRouteCheck() {
  const {createRequire} = require('node:module');
  const routePath = join(__dirname,'../routes/deviceNoticeRoutes.js');
  const local = createRequire(routePath), fixture = {exports:{}}, endpoints = new Map();
  const router = {use(){}};
  for (const method of ['get','post','put','patch','delete']) {
    router[method] = (path,...handlers) => endpoints.set(method+path,handlers);
  }
  let platform = 'ios', calls = 0, canUnlink = false, readiness='READY';
  let inventoryAvailable=false, inventoryEnabled=false;
  const inventoryEligible=async request=>inventoryAvailable && request.user?.id===4;
  const lastDelivery={status:'failed',reason:'server_configuration',provider_accepted:false,recipient_verified:false};
  const stub = {
    express:{Router:()=>router},
    '../middleware/auth':(request,response,next)=>request.user?next():response.status(401).json({}),
    '../services/deviceNoticeService':{
      latestRelease:async()=>null,
      findDevice:async()=>({platform,destination_hash:'synthetic-destination'}),
      attendanceStatus:async()=>false,
      latestAttendanceDelivery:async()=>lastDelivery,
      bindAttendance:async()=>{calls++;return true;},
      unlinkAttendance:async()=>canUnlink,
      inventoryFeatureAvailable:()=>inventoryAvailable,inventoryEligible,
      inventoryDeliveryOverview:async(_key,request)=>{
        const eligible=await inventoryEligible(request);
        return {eligible, enabled:eligible && inventoryEnabled, last_delivery:eligible && inventoryEnabled?{status:'missed'}:null,
          low_stock:eligible?{batches:2,raw_materials:1,packaging:3}:null};
      },
      bindInventory:async()=>{inventoryEnabled=true;return true;},
      unlinkInventory:async()=>{inventoryEnabled=false;return true;}
    },
    '../services/devicePushTransport':{configured:provider=>provider!=='ios'||readiness==='READY',apnsReadiness:()=>readiness}
  };
  runInNewContext(readFileSync(routePath,'utf8'),{
    module:fixture,require:name=>Object.hasOwn(stub,name)?stub[name]:local(name),
    process:{env:{DEVICE_PUSH_WORKER_ENABLED:'true'}}
  });
  function call(method,path,request) {
    return new Promise((resolve,reject)=>{
      const handlers = endpoints.get(method+path);
      const response = {statusCode:200,status(code){this.statusCode=code;return this;},json(body){this.body=body;resolve(this);return this;}};
      let index = 0;
      function next(error) {
        if(error)return reject(error);
        Promise.resolve(handlers[index++](request,response,next)).catch(reject);
      }
      next();
    });
  }
  const path = '/installation/attendance';
  const session = {user:{id:4,role:'staff'},session:{id:'fixture-session'},deviceKey:{id:'synthetic-installation'},body:{enabled:true}};
  assert.equal((await call('put',path,{})).statusCode,401);
  assert.equal((await call('put',path,{...session,authType:'api_token'})).statusCode,403);
  assert.equal((await call('put',path,{...session,securityContext:{impersonation:true}})).statusCode,403);
  assert.equal((await call('put',path,{...session,user:{role:'client',temporary_permissions:['VIEW_ATTENDANCE']}})).statusCode,403);
  assert.equal((await call('put',path,{...session,body:{}})).statusCode,422);
  platform = 'web';
  assert.equal((await call('put',path,session)).statusCode,503);
  assert.equal(calls,0);
  platform = 'ios';
  assert.equal((await call('put',path,session)).body.enabled,true);
  assert.equal(calls,1);
  assert.equal((await call('delete',path,session)).statusCode,409);
  canUnlink = true;
  assert.equal((await call('delete',path,session)).body.enabled,false);
  const ownStatus=await call('get',path,session);assert.equal(ownStatus.body.eligible,true);assert.deepEqual(ownStatus.body.last_delivery,lastDelivery);
  assert.equal((await call('get',path,{})).statusCode,401);
  assert.equal((await call('get','/configuration',{query:{platform:'ios'}})).body.attendance_push_available,true);
  readiness='INVALID_KEY';const badIos=await call('get','/configuration',{query:{platform:'ios'}});assert.equal(badIos.body.attendance_push_available,false);assert.equal(badIos.body.attendance_push_issue,'server_configuration');
  assert.equal((await call('get','/configuration',{query:{platform:'web'}})).body.attendance_push_issue,null);
  assert.equal((await call('get','/configuration',{query:{platform:'web'}})).body.attendance_push_available,false);
  const inventoryPath='/installation/inventory';
  assert.equal((await call('get','/configuration',{query:{platform:'web'}})).body.inventory_push_available,false);
  assert.equal((await call('get',inventoryPath,{})).statusCode,401);
  assert.equal((await call('put',inventoryPath,session)).statusCode,403);
  inventoryAvailable=true;
  assert.equal((await call('put',inventoryPath,{...session,user:{...session.user,id:5}})).statusCode,403);
  assert.equal((await call('put',inventoryPath,{...session,authType:'api_token'})).statusCode,403);
  assert.equal((await call('put',inventoryPath,{...session,body:{}})).statusCode,422);
  assert.equal((await call('put',inventoryPath,session)).statusCode,503,'Invalid APNs credentials cannot enable iOS inventory push.');
  platform='web';
  assert.equal((await call('get','/configuration',{query:{platform:'web'}})).body.inventory_push_available,true);
  assert.equal((await call('put',inventoryPath,session)).body.enabled,true);
  const inventoryOverview=(await call('get',inventoryPath,session)).body;
  assert.equal(inventoryOverview.enabled,true);
  assert.deepEqual(inventoryOverview.last_delivery,{status:'missed'});
  assert.deepEqual(inventoryOverview.low_stock,{batches:2,raw_materials:1,packaging:3});
  assert.equal((await call('get',inventoryPath,{...session,user:{id:5}})).body.last_delivery,null);
  assert.equal((await call('get',inventoryPath,{...session,user:{id:5}})).body.low_stock,null);
  assert.equal((await call('delete',inventoryPath,session)).body.enabled,false);
  console.log('Attendance push route fixture passed: cookie-session scope, explicit consent and native-only availability.');
  console.log('Inventory consent route fixture passed: fail-closed flag, owner session, provider availability, Web Push enrollment and opt-out.');
}

policyChecks().then(workerChecks).then(nativeBridgeChecks).then(attendanceApnsCheck).then(attendanceRouteCheck)
  .catch(error => { console.error(error); process.exitCode = 1; });
