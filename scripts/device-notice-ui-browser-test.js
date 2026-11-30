'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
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

async function main() {
  fs.mkdirSync(output, { recursive:true });
  let latest = null;
  let optedIn = false;
  let attendanceAvailable = false;
  let attendanceIssue = null;
  const enrollment = { enabled:false, owner:null, destination:null, revision:null, team:false, delivery:null, deliveryOwner:null, calls:[] };
  const installation = () => ({ registered:Boolean(enrollment.destination), release_opt_in:optedIn, team_linked:enrollment.team,
    destination_revision:enrollment.revision, keep_team_after_logout:false });
  const clearUnused = () => { if (!optedIn && !enrollment.team && !enrollment.enabled) { enrollment.destination=null; enrollment.revision=null; } };
  const read = new Set();
  const fixture = await fixtures.makeServer(publicDirectory, fs.readFileSync(path.join(publicDirectory, 'logo.png')), (app, { auth, brand, identities }) => {
    identities.set(owner.id, owner);
    app.get('/login', (_req, res) => res.type('html').send(brand.injectGlobalBrand(fs.readFileSync(path.join(publicDirectory, 'login.html'), 'utf8'))));
    app.get('/api/device-notices/configuration', (req, res) => res.json({ push_available:false,
      attendance_push_available:attendanceAvailable && ['ios','android'].includes(req.query.platform),
      attendance_push_issue:req.query.platform==='ios'?attendanceIssue:null,latest_release:latest }));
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
    console.log(`Device notices browser passed signed-out release fallback, staff scope, separate iOS/Android-emulated attendance consent and token rotation, scoped queued/sending/uncertain/failed/accepted delivery states, read-only status refresh, credential versus phone-registration repair, disabled-history retention, generic warm attendance taps, and two responsive AI Team feed/detail journeys. Native OS delivery is not verified. Screenshots: ${output}`);
  } finally {
    await browser?.close();
    await new Promise(resolve => { fixture.server.close(resolve); fixture.server.closeAllConnections?.(); });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
