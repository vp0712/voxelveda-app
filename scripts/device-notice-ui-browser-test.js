'use strict';

const assert = require('node:assert/strict');
const { createHash, createECDH, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const fixtures = require('./staff-mobile-browser-test');
const { chromium } = require(process.env.VV_BROWSER_MODULE_PATH || 'playwright');

const publicDirectory = path.resolve(__dirname, '..', 'public');
const output = process.env.UI_PROOF_DIR || '/tmp/voxelveda-device-notices-ui';
const owner = { id: 9410, name: 'Synthetic Account Owner', username: 'fixture-owner', role: 'super_admin',
  email: 'owner@example.invalid', active: 1, account_status: 'ACTIVE', session_version: 1, mfa_enabled: 0, permissions: [] };
const events = [
  { id: '3', source: 'CODEX_CLI', title: 'AI Team run finished', summary: 'A Codex run completed.', is_read: 0 },
  { id: '2', source: 'GITHUB_PULL_REQUESTS', title: 'Pull request is ready for review', summary: 'Notification layout review fixture', is_read: 0 },
  { id: '1', source: 'GITHUB_ACTIONS', title: 'Workflow run finished', summary: 'Browser checks · success', is_read: 1 }
].map((item, i) => ({ ...item, created_at: new Date(Date.now() - (i + 1) * 60000).toISOString() }));

function session(id) {
  const token = jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: '1h', jwtid: randomUUID() });
  fixtures.sessions.set(createHash('sha256').update(token).digest('hex'), { id: randomUUID(), user_id: id, session_version: 1, assurance_level: 2 });
  return token;
}

async function view(browser, fixture, viewport, theme, id, action) {
  const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
  try {
    if (id) await context.addCookies([{ name:'vv_session', value:session(id), url:fixture.origin, httpOnly:true }]);
    await context.addInitScript(mode => localStorage.setItem('voxelveda:color-mode', mode), theme);
    const page = await context.newPage();
    const responses = [];
    page.on('response', async response => {
      const pathname = new URL(response.url()).pathname;
      if (pathname.startsWith('/api/ai-team')) responses.push([pathname,response.status(),await response.json().catch(() => null)]);
      if (pathname === '/api/auth/me') responses.push([pathname,response.status()]);
    });
    try { await action(page); }
    catch (error) {
      await page.screenshot({path:path.join(output,`failure-${viewport.width}-${theme}.png`),animations:'disabled'}).catch(() => {});
      console.error('Fixture authentication/activity responses:', responses);
      console.error('Fixture AI Team trigger:', await page.locator('[data-ai-team-toggle]').evaluateAll(nodes => nodes.map(node => node.outerHTML)));
      throw error;
    }
  } finally { await context.close(); }
}

async function foregroundNativeNotices(browser,fixture) {
  // Native capabilities and receipt events are emulated. The current product
  // scripts, cookie-authenticated bell and HTTP requests remain real; no OS
  // banner or physical push receipt is claimed by this browser fixture.
  for(const scenario of [{name:'old-ios',platform:'ios',kinds:[],suppressed:false},
    {name:'selective-ios',platform:'ios',kinds:['inventory'],suppressed:true},
    {name:'android-unaffected',platform:'android',kinds:['inventory'],suppressed:false}]){
    await view(browser,fixture,{width:390,height:844},'light',owner.id,async page=>{
      await page.addInitScript(scenario=>{
        const proof=window.__foregroundNative={scenario};
        window.VVNativeDevicePush={available:true,info:async()=>({platform:scenario.platform,version:'1.1.0',build:4,pushConfigured:true,foregroundSystemNoticeKinds:scenario.kinds}),
          onTap:listener=>{proof.receive=listener;},onToken(){}};
      },scenario);
      await page.goto(fixture.origin+'/admin');
      await page.waitForFunction(()=>typeof window.__foregroundNative?.receive==='function'&&window.VoxelNotificationCenter?.ready);
      const originalUrl=page.url(),card=page.locator('[data-vv-notice-tap]');
      const countRequest=scenario.suppressed?page.waitForResponse(response=>new URL(response.url()).pathname==='/api/notifications/unread-count'):null;
      await page.evaluate(()=>window.__foregroundNative.receive({kind:'inventory',tapped:false,foregroundSystemNoticeKinds:['inventory'],body:'Never show private fixture stock details'}));
      if(scenario.suppressed){
        assert.equal((await countRequest).status(),200);
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        assert.equal(await card.count(),0,'A supported new iOS shell requests system presentation without a duplicate foreground card.');
        assert.equal(await page.getByRole('dialog',{name:'Notifications',exact:true}).isVisible(),false,'A foreground receipt refreshes counts without opening private details.');
      }else{
        await card.getByText('New Voxel Veda alert',{exact:true}).waitFor();
        assert.equal((await card.textContent()).includes('Never show private fixture'),false);
        await card.getByRole('button',{name:'Dismiss',exact:true}).click();
      }
      assert.equal(page.url(),originalUrl,'Receiving an inventory notification never navigates away from current work.');
      const preview='New stock added · <b>Synthetic powder</b> by Alice by Night shift';
      const previewRefresh=scenario.suppressed?page.waitForResponse(response=>new URL(response.url()).pathname==='/api/notifications/unread-count'):null;
      await page.evaluate(body=>window.__foregroundNative.receive({kind:'inventory',tapped:false,body,record_id:'never-forward',recipient:'never-forward@example.invalid'}),preview);
      if(scenario.suppressed){assert.equal((await previewRefresh).status(),200);assert.equal(await card.count(),0,'A detailed preview does not bypass selective iOS duplicate-card suppression.');}
      else{
        await card.getByText(preview,{exact:true}).waitFor();assert.equal(await card.locator('b,img,script').count(),0,'Inventory preview text cannot create markup or handlers.');
        assert.equal((await card.textContent()).includes('never-forward'),false);
        await page.screenshot({path:path.join(output,'inventory-preview-'+scenario.name+'.png'),animations:'disabled'});
        await card.getByRole('button',{name:'Dismiss',exact:true}).click();
        await page.evaluate(()=>window.__foregroundNative.receive({kind:'inventory',tapped:false,body:'Unrecognised private notes and quantities'}));
        await card.getByText('New Voxel Veda alert',{exact:true}).waitFor();await card.getByRole('button',{name:'Dismiss',exact:true}).click();
      }
      if(scenario.suppressed){
        for(const [kind,label]of [['attendance','Attendance activity'],['team','Voxel Veda activity is ready'],['release','An app update is available']]){
          await page.evaluate(kind=>window.__foregroundNative.receive({kind,tapped:false}),kind);
          await card.getByText(label,{exact:true}).waitFor();await card.getByRole('button',{name:'Dismiss',exact:true}).click();
        }
        await page.evaluate(()=>navigator.serviceWorker.dispatchEvent(new MessageEvent('message',{data:{type:'vv-notice-tap',kind:'inventory'}})));
        await card.getByText('New Voxel Veda alert',{exact:true}).waitFor();await card.getByRole('button',{name:'Dismiss',exact:true}).click();
      }
      await page.evaluate(()=>window.__foregroundNative.receive({kind:'inventory',tapped:true,body:'New stock added · Never render tap preview by Actor'}));
      const bell=page.getByRole('dialog',{name:'Notifications',exact:true});await bell.getByText('Synthetic authorised inventory work',{exact:true}).waitFor();
      assert.equal(await bell.getByText('Other original account work',{exact:true}).count(),0,'System taps still open only the protected inventory Bell view.');
      assert.equal(await card.count(),0);assert.equal((await bell.textContent()).includes('Never render tap preview'),false,'A native tap gets current authorised Bell data rather than displaying provider text.');
      await page.keyboard.press('Escape');
    });
  }
}

async function attendanceForegroundPreviews(browser,fixture) {
  // Keep the real remote-origin bridge and page scripts. Only the operating
  // system plugin callbacks and loopback HTTP transport are fixtures.
  const canonical='https://app.voxelveda.com';
  for (const platform of ['ios','android']) {
    await view(browser,fixture,{width:390,height:844},platform==='ios'?'light':'dark',owner.id,async page=>{
      await page.context().addCookies([{name:'vv_session',value:session(owner.id),url:canonical,httpOnly:true}]);
      await page.route(canonical+'/**',async route=>{
        const url=new URL(route.request().url());
        const headers=await route.request().allHeaders();delete headers.host;
        const response=await route.fetch({url:fixture.origin+url.pathname+url.search,headers,maxRedirects:0});
        await route.fulfill({response});
      });
      await page.addInitScript(platform=>{
        const hooks={},proof=window.__timesheetNative={permissionRequests:0};
        const info={packageId:'com.voxelveda.app',versionName:'1.1.2',versionCode:5,pushConfigured:true,notificationsEnabled:true};
        window.Capacitor={isNativePlatform:()=>true,getPlatform:()=>platform,isPluginAvailable:()=>true,
          Plugins:{VoxelVedaApp:{getAppInfo:async()=>info,setAppearance:async()=>{}},PushNotifications:{
            addListener:async(name,handler)=>{hooks[name]=handler;},checkPermissions:async()=>({receive:'denied'}),
            requestPermissions:async()=>{proof.permissionRequests++;return{receive:'denied'};},
            register:async()=>{throw new Error('The foreground fixture must never register a device.');}
          }}};
        proof.receive=notice=>hooks.pushNotificationReceived(notice);
        proof.tap=notice=>hooks.pushNotificationActionPerformed({actionId:'tap',notification:notice});
      },platform);
      await page.goto(canonical+'/admin');
      await page.waitForFunction(()=>window.VVNativeDevicePush?.available&&window.VoxelNotificationCenter?.ready);
      const original=page.url(),card=page.locator('[data-vv-notice-tap]');
      for (const body of ['Timesheet needs review','Timesheet review still pending','Timesheet week ends soon']) {
        await page.evaluate(body=>window.__timesheetNative.receive({body,data:{kind:'attendance',staff_id:42,hours:99,url:'https://private.invalid'}}),body);
        await card.getByText(body,{exact:true}).waitFor();
        assert.equal(await card.count(),1);
        assert.equal((await card.textContent()).includes('private.invalid'),false);
        await page.evaluate(body=>window.__timesheetNative.receive({body,data:{kind:'attendance'}}),body);
        assert.equal(await card.count(),1,'Repeated receipt does not stack foreground cards.');
        assert.equal(page.url(),original,'A foreground timesheet receipt leaves the current work in place.');
        await page.screenshot({path:path.join(output,'timesheet-preview-'+platform+'-'+body.split(' ').at(-1)+'.png'),animations:'disabled'});
        await card.getByRole('button',{name:'Dismiss',exact:true}).click();
      }
      for (const body of ['Alice worked 99 hours','Timesheet needs review · Alice','<b>Timesheet needs review</b>']) {
        await page.evaluate(body=>window.__timesheetNative.receive({body,data:{kind:'attendance',body:'Timesheet needs review'}}),body);
        await card.getByText('Attendance activity',{exact:true}).waitFor();
        assert.equal((await card.textContent()).includes('Alice'),false);
        assert.equal(await card.locator('b,img,script').count(),0);
        await card.getByRole('button',{name:'Dismiss',exact:true}).click();
      }
      // Bypass the bridge deliberately: the renderer independently rejects
      // private content even if another event adapter supplied it directly.
      await page.evaluate(()=>VVDeviceNotices.tapped('attendance',{body:'Alice worked 99 hours'}));
      await card.getByText('Attendance activity',{exact:true}).waitFor();
      await card.getByRole('button',{name:'Dismiss',exact:true}).click();
      await page.evaluate(()=>window.__timesheetNative.tap({body:'Never render provider tap content',data:{kind:'attendance',timesheet_id:42}}));
      const bell=page.getByRole('dialog',{name:'Notifications',exact:true});await bell.waitFor();
      assert.equal((await bell.textContent()).includes('Never render provider tap content'),false);
      assert.equal(await page.evaluate(()=>window.__timesheetNative.permissionRequests),0,'Existing push receipt never requests new OS permission.');
      assert.equal(new URL(page.url()).origin,canonical);
      await page.keyboard.press('Escape');
    });
  }
}

async function main() {
  fs.mkdirSync(output, { recursive:true });
  let latest = null;
  let optedIn = false;
  let attendanceAvailable = false;
  let attendanceIssue = null;
  let inventoryAvailable = false;
  const inventoryEnrollment={enabled:false,owner:null};
  const inventoryItems=[{id:9951,title:'Synthetic authorised inventory work',category:'PRODUCTION',is_read:0,message:'Synthetic protected stock record',created_at:new Date().toISOString()},
    {id:9952,title:'Other original account work',category:'TASKS',is_read:0,created_at:new Date().toISOString()}];
  const vapid=createECDH('prime256v1');vapid.generateKeys();const vapidPublic=vapid.getPublicKey().toString('base64url');
  const enrollment = { enabled:false, owner:null, destination:null, revision:null, team:false, delivery:null, deliveryOwner:null, calls:[] };
  const installation = () => ({ registered:Boolean(enrollment.destination), release_opt_in:optedIn, team_linked:enrollment.team,
    destination_revision:enrollment.revision, keep_team_after_logout:false });
  const clearUnused = () => { if (!optedIn && !enrollment.team && !enrollment.enabled && !inventoryEnrollment.enabled) { enrollment.destination=null; enrollment.revision=null; } };
  const read = new Set();
  const fixture = await fixtures.makeServer(publicDirectory, fs.readFileSync(path.join(publicDirectory, 'logo.png')), (app, { auth, brand, identities }) => {
    identities.set(owner.id, owner);
    app.get('/login', (_req, res) => res.type('html').send(brand.injectGlobalBrand(fs.readFileSync(path.join(publicDirectory, 'login.html'), 'utf8'))));
    app.get('/api/device-notices/configuration', (req, res) => res.json({ push_available:false,
      attendance_push_available:attendanceAvailable && ['ios','android'].includes(req.query.platform),
      attendance_push_issue:req.query.platform==='ios'?attendanceIssue:null,inventory_push_available:inventoryAvailable,
      vapid_public_key:inventoryAvailable?vapidPublic:null,latest_release:latest }));
    app.get('/api/device-notices/installation', (_req, res) => res.json(installation()));
    app.put('/api/device-notices/installation', (req, res) => {
      enrollment.calls.push({method:'PUT',path:'destination',body:req.body});
      enrollment.destination=req.body.destination;enrollment.revision=createHash('sha256').update(JSON.stringify(req.body.destination)).digest('hex');
      if(req.body.release_opt_in===true)optedIn=true;
      res.json(installation());
    });
    app.patch('/api/device-notices/installation/destination', (req, res) => {
      enrollment.calls.push({method:'PATCH',path:'destination',body:req.body});
      if(req.body.revision!==enrollment.revision)return res.status(409).json(installation());
      enrollment.destination=req.body.destination;enrollment.revision=req.body.destination?createHash('sha256').update(JSON.stringify(req.body.destination)).digest('hex'):null;
      res.json(installation());
    });
    app.delete('/api/device-notices/installation/releases', (_req, res) => {
      optedIn = false;
      clearUnused();res.json(installation());
    });
    app.post('/api/device-notices/installation/account', auth, (_req, res) => res.json({ eligible:false,...installation() }));
    app.delete('/api/device-notices/installation/team', (_req, res) => {
      enrollment.team=false;clearUnused();res.json(installation());
    });
    app.get('/api/device-notices/installation/attendance', auth, (req, res) => {
      enrollment.calls.push({method:'GET',path:'attendance',actor:req.user.id});
      res.json({enabled:enrollment.enabled && enrollment.owner===req.user.id,eligible:true,
        last_delivery:enrollment.deliveryOwner===req.user.id?enrollment.delivery:null});
    });
    app.put('/api/device-notices/installation/attendance', auth, (req, res) => {
      enrollment.calls.push({method:'PUT',path:'attendance',actor:req.user.id,body:req.body});
      if(req.body.enabled!==true || !enrollment.destination)return res.sendStatus(422);
      enrollment.enabled=true;enrollment.owner=req.user.id;res.json({enabled:true,eligible:true});
    });
    app.delete('/api/device-notices/installation/attendance', auth, (req, res) => {
      enrollment.calls.push({method:'DELETE',path:'attendance',actor:req.user.id});
      if(enrollment.owner===req.user.id){enrollment.enabled=false;enrollment.owner=null;clearUnused();}
      res.json({enabled:false,eligible:true});
    });
    app.get('/api/device-notices/installation/inventory',auth,(req,res)=>{
      const eligible=req.user.id===owner.id,enabled=eligible&&inventoryEnrollment.enabled;
      return res.json({eligible,enabled,last_delivery:enabled?{status:'missed'}:null,
        low_stock:eligible?{batches:2,raw_materials:1,packaging:3}:null});
    });
    app.put('/api/device-notices/installation/inventory',auth,(req,res)=>{
      enrollment.calls.push({method:'PUT',path:'inventory',actor:req.user.id,body:req.body});
      if(req.user.id!==owner.id)return res.sendStatus(403);
      if(req.body.enabled!==true||!enrollment.destination)return res.sendStatus(422);
      inventoryEnrollment.enabled=true;inventoryEnrollment.owner=req.user.id;res.json({eligible:true,enabled:true});
    });
    app.delete('/api/device-notices/installation/inventory',auth,(req,res)=>{
      if(req.user.id!==owner.id)return res.sendStatus(403);
      inventoryEnrollment.enabled=false;inventoryEnrollment.owner=null;clearUnused();res.json({eligible:true,enabled:false});
    });
    app.get('/api/notifications/unread-count',auth,(req,res,next)=>req.user.id===owner.id?res.json({unread:inventoryItems.filter(item=>!item.is_read).length,inventory_view_available:true}):next());
    app.get('/api/notifications',auth,(req,res,next)=>{
      if(req.user.id!==owner.id)return next();
      const filtered=inventoryItems.filter(item=>req.query.view!=='inventory'||item.category==='PRODUCTION');
      res.json({notifications:filtered,page:1,pages:1,unread:inventoryItems.filter(item=>!item.is_read).length,inventory_view_available:true,
        ...(req.query.view==='inventory'?{inventory_unread:filtered.filter(item=>!item.is_read).length}:{})});
    });
    app.post('/api/notifications/mark-all-read',auth,(req,res,next)=>{
      if(req.user.id!==owner.id)return next();
      inventoryItems.filter(item=>req.query.view!=='inventory'||item.category==='PRODUCTION').forEach(item=>{item.is_read=1;});
      res.json({unread:inventoryItems.filter(item=>!item.is_read).length});
    });
    app.use('/api/ai-team', auth);
    const unread = () => events.filter(event => !event.is_read && !read.has(event.id)).length;
    app.get('/api/ai-team/status', (req, res) => res.json(req.user.id === owner.id ? { eligible:true, unread:unread(), in_app_enabled:true, push_enabled:false } : { eligible:false }));
    app.get('/api/ai-team/events', (req, res) => req.user.id === owner.id ? res.json({ items:events.map(event => ({ ...event, is_read:event.is_read || Number(read.has(event.id)) })), before:null }) : res.sendStatus(403));
    app.post('/api/ai-team/events/:id/open', (req, res) => {
      const item = events.find(event => event.id === req.params.id);
      if (!item || req.user.id !== owner.id) return res.sendStatus(404);
      read.add(item.id);
      return res.json({ item:{ ...item, is_read:1, reference_label:'Synthetic test event' }, unread:unread() });
    });
  });
  let browser;
  try {
    browser = await chromium.launch({ headless:true, executablePath:process.env.CHROMIUM_PATH || undefined, args:['--no-sandbox'] });
    latest = { id:123, platform:'web', version:'1'.repeat(40), action_url:'/updates' };
    await view(browser, fixture, {width:390,height:844}, 'light', null, async page => {
      await page.goto(fixture.origin + '/login');
      await page.locator('[data-device-notices-entry]').getByText('Latest verified web release').waitFor();
      await page.screenshot({ path:path.join(output,'sign-in-release-phone.png'), animations:'disabled' });
    });
    optedIn = true;
    await view(browser, fixture, {width:390,height:844}, 'light', null, async page => {
      await page.addInitScript(() => {
        localStorage.setItem('vv.noticeInstallation.v1', JSON.stringify({id:crypto.randomUUID(),key:'a'.repeat(43)}));
        Object.defineProperty(window, 'Notification', {value:{permission:'granted'}});
      });
      await page.goto(fixture.origin + '/login');
      await page.getByRole('button', {name:'Turn off release notifications'}).click();
      await page.getByText('Saved.', {exact:true}).waitFor();
      assert.equal(optedIn,false,'A signed-out installation can unsubscribe when the push provider is unavailable');
    });
    latest = null;
    attendanceAvailable = true;
    for(const nativePlatform of ['ios','android']){
      Object.assign(enrollment,{enabled:false,owner:null,destination:null,revision:null,team:false,delivery:null,deliveryOwner:null,calls:[]});optedIn=false;attendanceIssue=null;
      await view(browser,fixture,{width:390,height:844},nativePlatform==='ios'?'light':'dark',9401,async page=>{
        await page.addInitScript(platform=>{
          const proof=window.__attendanceNative={requests:0,registrations:0,unregistrations:0,permission:'granted',
            token:platform==='ios'?'ab'.repeat(32):'synthetic-native-token-'+'x'.repeat(80)};
          window.VVNativeDevicePush={available:true,info:async()=>({platform,version:'2.9.0',build:50,pushConfigured:true}),
            permission:async()=>proof.permission,request:async()=>{proof.requests++;return proof.permission;},
            register:async()=>{proof.registrations++;return {token:proof.token};},unregister:async()=>{proof.unregistrations++;},
            onTap:listener=>{proof.tap=listener;},onToken:listener=>{proof.rotate=listener;}};
        },nativePlatform);
        await page.goto(fixture.origin+'/profile');
        await page.getByRole('button',{name:'Enable attendance alerts',exact:true}).waitFor();
        assert.equal(await page.getByRole('button',{name:'Enable release notifications',exact:true}).count(),0,'Attendance opt-in does not depend on the release worker being available.');
        assert.deepEqual(await page.evaluate(()=>({requests:window.__attendanceNative.requests,registrations:window.__attendanceNative.registrations})),{requests:0,registrations:0},'Showing settings never prompts or registers without consent.');
        await page.getByRole('button',{name:'Enable attendance alerts',exact:true}).click();
        await page.getByRole('button',{name:'Turn off attendance alerts',exact:true}).waitFor();
        assert.equal(enrollment.enabled,true);assert.equal(enrollment.owner,9401);assert.equal(optedIn,false);assert.equal(enrollment.team,false);
        const mutations=enrollment.calls.filter(call=>call.method==='PUT');
        assert.deepEqual(mutations.map(call=>call.path),['destination','attendance']);
        assert.equal(Object.hasOwn(mutations[0].body,'release_opt_in'),false,'Saving an attendance destination never opts into releases.');
        assert.deepEqual(mutations[1].body,{enabled:true});
        assert.deepEqual(await page.evaluate(()=>({requests:window.__attendanceNative.requests,registrations:window.__attendanceNative.registrations})),{requests:1,registrations:1});
        const rotation=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/device-notices/installation/destination' && response.request().method()==='PATCH');
        await page.evaluate(platform=>{window.__attendanceNative.token=platform==='ios'?'cd'.repeat(32):'synthetic-rotated-token-'+'y'.repeat(80);window.__attendanceNative.rotate();},nativePlatform);
        assert.equal((await rotation).status(),200);
        await page.waitForFunction(()=>window.__attendanceNative.registrations===2);
        assert.equal(enrollment.destination.token,nativePlatform==='ios'?'cd'.repeat(32):'synthetic-rotated-token-'+'y'.repeat(80));
        assert.equal(await page.evaluate(()=>window.__attendanceNative.requests),1,'Attendance-only rotation uses existing OS permission without prompting again.');
        assert.equal(enrollment.enabled,true);assert.equal(optedIn,false);assert.equal(enrollment.team,false);
        await page.reload();await page.getByRole('button',{name:'Turn off attendance alerts',exact:true}).waitFor();
        assert.equal(enrollment.calls.filter(call=>call.method==='PUT' && call.path==='attendance').length,1,'Refresh preserves consent without reenrolling.');
        assert.equal(await page.evaluate(()=>window.__attendanceNative.requests),0,'An enrolled reload does not ask permission again.');
        enrollment.deliveryOwner=9401;enrollment.delivery={status:'queued',reason:null};
        await page.reload();await page.locator('[data-attendance-delivery-status]').filter({hasText:'The latest attendance alert is queued.'}).waitFor();
        const states=nativePlatform==='ios'?
          [['sending',null,/being sent.*not yet confirmed/],['uncertain',null,/unconfirmed.*held for review/],['skipped',null,/was not sent/],
            ['failed','provider',/provider did not accept/],['failed','credentials',/configuration needs repair.*turning alerts off and on will not fix/],
            ['accepted',null,/Apple accepted.*Receipt on this iPhone is not confirmed/]]:
          [['accepted',null,/Google accepted.*Receipt on this phone is not confirmed/]];
        const beforeReadOnly=enrollment.calls.filter(call=>call.method!=='GET').length;
        for(const [status,reason,message] of states){
          enrollment.delivery={status,reason,private_title:'Synthetic private staff activity',recipient:'private@example.invalid',token:'never-render-fixture-token'};
          await page.getByRole('button',{name:'Refresh attendance delivery status',exact:true}).click();
          await page.locator('[data-attendance-delivery-status]').filter({hasText:message}).waitFor();
          assert.equal((await page.locator('body').textContent()).includes('Synthetic private staff activity'),false);
          assert.equal((await page.locator('body').textContent()).includes('private@example.invalid'),false);
          assert.equal((await page.locator('body').textContent()).includes('never-render-fixture-token'),false);
        }
        assert.equal(enrollment.calls.filter(call=>call.method!=='GET').length,beforeReadOnly,'Delivery refresh reads scoped status without re-enabling, sending or rotating a registration.');
        if(nativePlatform==='ios'){
          enrollment.delivery={status:'failed',reason:'credentials'};attendanceIssue='server_configuration';
          await page.reload();await page.getByText(/Company attendance push configuration needs repair by an administrator/).waitFor();
          await page.locator('[data-attendance-delivery-status]').filter({hasText:/turning alerts off and on will not fix/}).waitFor();
          assert.equal(await page.getByRole('button',{name:'Reconnect attendance notifications',exact:true}).count(),0,'A server credential problem must not suggest repeated phone reenrollment.');
          assert.equal(await page.evaluate(()=>window.__attendanceNative.requests),0);
          attendanceIssue=null;enrollment.delivery={status:'failed',reason:'registration'};
          await page.reload();await page.getByRole('button',{name:'Reconnect attendance notifications',exact:true}).waitFor();
          const beforeReconnect=enrollment.calls.filter(call=>call.method==='PUT' && call.path==='attendance').length;
          await page.getByRole('button',{name:'Reconnect attendance notifications',exact:true}).click();
          await page.getByText('Attendance notifications reconnected for this signed-in account on this device.',{exact:true}).waitFor();
          assert.equal(enrollment.calls.filter(call=>call.method==='PUT' && call.path==='attendance').length,beforeReconnect+1);
          assert.equal(await page.evaluate(()=>window.__attendanceNative.requests),1,'Repairing a rejected phone registration is an explicit signed-in action.');
          assert.equal(optedIn,false);assert.equal(enrollment.team,false);
          enrollment.delivery={status:'accepted',reason:null};
          await page.getByRole('button',{name:'Refresh attendance delivery status',exact:true}).click();
          await page.locator('[data-attendance-delivery-status]').filter({hasText:/Apple accepted/}).waitFor();
          await page.screenshot({path:path.join(output,'attendance-apple-acceptance-not-receipt.png'),animations:'disabled'});
        }
        if(nativePlatform==='ios')optedIn=true;else enrollment.team=true;
        await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
        await page.getByRole('button',{name:nativePlatform==='ios'?'Turn off release notifications':'Unlink AI Team alerts',exact:true}).waitFor();
        await page.getByRole('button',{name:'Turn off attendance alerts',exact:true}).click();
        await page.getByRole('button',{name:'Enable attendance alerts',exact:true}).waitFor();
        assert.equal(enrollment.enabled,false);assert(enrollment.destination,'Other consent keeps the shared native registration.');
        await page.locator('[data-attendance-delivery-status]').filter({hasText:nativePlatform==='ios'?/Apple accepted/:/Google accepted/}).waitFor();
        assert.equal(await page.evaluate(()=>window.__attendanceNative.unregistrations),0);
        await page.getByRole('button',{name:nativePlatform==='ios'?'Turn off release notifications':'Unlink AI Team alerts',exact:true}).click();
        await page.waitForFunction(()=>window.__attendanceNative.unregistrations===1);
        assert.equal(enrollment.destination,null,'The final explicit opt-out releases the unused destination.');
        await page.goto(fixture.origin+'/portal/staff');await page.locator('#staffHomeGreeting').waitFor();
        const before=page.url();
        await page.evaluate(()=>window.__attendanceNative.tap({kind:'attendance',tapped:true}));
        await page.getByRole('dialog',{name:'Notifications',exact:true}).waitFor();
        assert.equal(page.url(),before,'A warm generic attendance tap opens the existing signed-in bell without navigation.');
        await page.keyboard.press('Escape');
        await page.screenshot({path:path.join(output,'attendance-native-'+nativePlatform+'-settings.png'),animations:'disabled'});
      });
    }
    await view(browser,fixture,{width:390,height:844},'light',null,async page=>{
      const before=enrollment.calls.length;
      await page.addInitScript(()=>{window.VVNativeDevicePush={available:true,info:async()=>({platform:'ios',version:'2.9.0',pushConfigured:true}),onTap(){},onToken(){}};});
      await page.goto(fixture.origin+'/login');await page.getByRole('heading',{name:'Device notifications'}).waitFor();
      assert.equal(await page.getByRole('heading',{name:'Attendance alerts'}).count(),0);
      assert.equal(enrollment.calls.length,before,'A signed-out native installation cannot query private attendance consent.');
    });
    inventoryAvailable=true;
    for(const devicePlatform of ['ios','web']){
      Object.assign(enrollment,{enabled:false,owner:null,destination:null,revision:null,team:false,calls:[]});Object.assign(inventoryEnrollment,{enabled:false,owner:null});optedIn=false;
      inventoryItems.forEach(item=>{item.is_read=0;});
      await view(browser,fixture,{width:390,height:844},devicePlatform==='ios'?'light':'dark',owner.id,async page=>{
        await page.addInitScript(platform=>{
          const proof=window.__inventoryDevice={requests:0,registrations:0,unregistrations:0,subscribed:false,endpoint:'https://fcm.googleapis.com/fcm/send/synthetic-inventory'};
          if(platform==='ios')window.VVNativeDevicePush={available:true,info:async()=>({platform:'ios',version:'1.1.0',build:3,pushConfigured:true}),
            permission:async()=>'granted',request:async()=>{proof.requests++;return 'granted';},register:async()=>{proof.registrations++;return {token:'ab'.repeat(32)};},
            unregister:async()=>{proof.unregistrations++;},onTap:fn=>{proof.tap=fn;},onToken:fn=>{proof.rotate=fn;}};
          else{
            const subscription={get endpoint(){return proof.endpoint;},toJSON(){return {endpoint:proof.endpoint,keys:{p256dh:'synthetic-public-key',auth:'synthetic-auth'}};},async unsubscribe(){proof.subscribed=false;proof.unregistrations++;return true;}};
            const registration={active:{postMessage(){}},pushManager:{async getSubscription(){return proof.subscribed?subscription:null;},async subscribe(){proof.subscribed=true;proof.registrations++;return subscription;}}};
            Object.defineProperty(window,'Notification',{configurable:true,value:{permission:'granted',async requestPermission(){proof.requests++;return 'granted';}}});
            Object.defineProperty(window,'PushManager',{configurable:true,value:function(){}});
            Object.defineProperty(navigator,'serviceWorker',{configurable:true,value:{async register(){return registration;},ready:Promise.resolve(registration),async getRegistration(){return registration;},addEventListener(type,fn){if(type==='message')proof.message=fn;}}});
          }
        },devicePlatform);
        await page.goto(fixture.origin+'/profile');await page.getByRole('button',{name:'Enable inventory alerts',exact:true}).waitFor();
        assert.match(await page.locator('[data-inventory-low-stock]').textContent(), /2 stock batches, 1 raw material and 3 packaging items/);
        assert.equal(await page.evaluate(()=>window.__inventoryDevice.requests),0,'Inventory settings do not ask OS permission before explicit consent.');
        await page.getByRole('button',{name:'Enable inventory alerts',exact:true}).click();await page.getByRole('button',{name:'Turn off inventory alerts',exact:true}).waitFor();
        await page.getByText(/missed its 10-minute delivery window/).waitFor();
        assert.equal(await page.getByRole('button',{name:'Open Production inventory',exact:true}).isVisible(),true);
        assert.equal(inventoryEnrollment.owner,owner.id);assert.equal(optedIn,false);assert.equal(enrollment.team,false);assert.equal(enrollment.enabled,false);
        const puts=enrollment.calls.filter(call=>call.method==='PUT');assert.deepEqual(puts.map(call=>call.path),['destination','inventory']);assert.equal(Object.hasOwn(puts[0].body,'release_opt_in'),false);assert.deepEqual(puts[1].body,{enabled:true});
        assert.equal(await page.evaluate(()=>window.__inventoryDevice.requests),1);
        const rotated=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/device-notices/installation/destination'&&response.request().method()==='PATCH');
        await page.evaluate(platform=>{if(platform==='ios')window.__inventoryDevice.rotate();else{window.__inventoryDevice.endpoint+='-rotated';document.dispatchEvent(new Event('visibilitychange'));}},devicePlatform);
        assert.equal((await rotated).status(),200);assert.equal(await page.evaluate(()=>window.__inventoryDevice.requests),1,'Inventory-only token refresh never repeats the OS prompt.');
        optedIn=true;await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await page.getByRole('button',{name:'Turn off release notifications',exact:true}).waitFor();
        await page.getByRole('button',{name:'Turn off inventory alerts',exact:true}).click();await page.getByRole('button',{name:'Enable inventory alerts',exact:true}).waitFor();
        assert.equal(await page.evaluate(()=>window.__inventoryDevice.unregistrations),0,'Release consent preserves the shared registration.');assert(enrollment.destination);
        await page.getByRole('button',{name:'Enable inventory alerts',exact:true}).click();await page.getByRole('button',{name:'Turn off inventory alerts',exact:true}).waitFor();
        await page.getByRole('button',{name:'Turn off release notifications',exact:true}).click();await page.getByRole('button',{name:'Turn off release notifications',exact:true}).waitFor({state:'detached'});assert.equal(await page.evaluate(()=>window.__inventoryDevice.unregistrations),0,'Inventory consent preserves registration when release consent is removed.');
        await page.getByRole('button',{name:'Turn off inventory alerts',exact:true}).click();await page.waitForFunction(()=>window.__inventoryDevice.unregistrations===1);
        await page.goto(fixture.origin+'/admin?inventory_alert=1');
        const bell=page.getByRole('dialog',{name:'Notifications',exact:true});await bell.getByText('Synthetic authorised inventory work',{exact:true}).waitFor();
        assert.equal(await bell.getByText('Other original account work',{exact:true}).count(),0);assert.equal(new URL(page.url()).searchParams.has('inventory_alert'),false);
        const marked=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/notifications/mark-all-read'&&new URL(response.url()).searchParams.get('view')==='inventory'&&response.request().method()==='POST');
        await bell.getByRole('button',{name:'Mark inventory read',exact:true}).click();assert.equal((await marked).status(),200);await bell.locator('.vv-notification-item.is-read').getByText('Synthetic authorised inventory work',{exact:true}).waitFor();
        assert.equal(inventoryItems[0].is_read,1);assert.equal(inventoryItems[1].is_read,0,'Inventory marking leaves unrelated original alerts unread.');
        await bell.getByRole('button',{name:'All',exact:true}).click();await bell.getByText('Other original account work',{exact:true}).waitFor();
        await page.screenshot({path:path.join(output,'owner-inventory-'+devicePlatform+'-bell.png'),animations:'disabled'});
      });
    }
    inventoryAvailable=false;
    await view(browser, fixture, {width:390,height:844}, 'light', 9401, async page => {
      await page.goto(fixture.origin + '/portal/staff');
      await page.locator('#staffHomeGreeting').waitFor();
      assert.equal(await page.locator('[data-ai-team-toggle]').isVisible(), false);
      await page.screenshot({path:path.join(output,'staff-home-phone.png'), animations:'disabled'});
      await page.goto(fixture.origin + '/profile');
      await page.getByRole('heading', {name:'Device notifications'}).waitFor();
      await page.screenshot({path:path.join(output,'profile-phone.png'), animations:'disabled'});
    });
    for (const [width, height, theme] of [[390,844,'dark'], [1440,1000,'light']]) {
      read.clear();
      await view(browser, fixture, { width, height }, theme, owner.id, async page => {
        await page.goto(fixture.origin + '/admin');
        const trigger = page.locator('#notificationBell + [data-ai-team-toggle]');
        await trigger.getByText('2', {exact:true}).waitFor({timeout:5000});
        await trigger.click();
        const panel = page.getByRole('dialog', {name:'AI Team'});
        await panel.getByText('AI Team run finished').waitFor();
        assert.equal(await panel.locator('.vv-team-entry').count(), 3);
        const frame = await panel.boundingBox();
        assert(frame.x >= 0 && frame.y >= 0 && frame.x + frame.width <= width + 1 && frame.y + frame.height <= height + 1);
        await page.screenshot({path:path.join(output,`ai-team-${width}-${theme}.png`),animations:'disabled'});
        await panel.getByRole('button', {name:/AI Team run finished/}).click();
        await panel.getByText('Synthetic test event').waitFor();
        assert(read.has('3'));
        await page.keyboard.press('Escape');
        assert.equal(await panel.isVisible(), false);
        assert.equal(await trigger.evaluate(element => element === document.activeElement), true);
        await trigger.getByText('1', {exact:true}).waitFor();
      });
    }
    await foregroundNativeNotices(browser,fixture);
    await attendanceForegroundPreviews(browser,fixture);
    console.log(`Device notices browser passed signed-out release fallback, staff scope, separate attendance/inventory consent and token rotation, scoped delivery states, generic taps, owner inventory views, and new-iOS-only foreground inventory card suppression with old-iOS/Android/other-kind/SW compatibility. Native OS presentation and delivery are not verified. Screenshots: ${output}`);
  } finally {
    await browser?.close();
    await new Promise(resolve => { fixture.server.close(resolve); fixture.server.closeAllConnections?.(); });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
