'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.join(__dirname,'..');
class CustomEvent extends Event {constructor(type,options={}){super(type);this.detail=options.detail;}}
const flush=async()=>{for(let i=0;i<6;i++)await new Promise(resolve=>setImmediate(resolve));};
function fixture({profile=false,bellId='staffNotificationBell',search=''}={}) {
  const document=new EventTarget(),window=new EventTarget(),values=new Map([['token','account-A'],['user',JSON.stringify({id:1})]]),requests=[],navigation=[];
  class Element extends EventTarget {
    constructor(tag='div'){super();this.tagName=tag.toLowerCase();this.children=[];this.dataset={};this.attrs={};this.style={setProperty(key,value){this[key]=value;}};this.hidden=false;this.disabled=false;this.isConnected=true;this._text='';this._html='';const classes=new Set();this.classList={add(...names){names.forEach(name=>classes.add(name));},remove(...names){names.forEach(name=>classes.delete(name));},contains:name=>classes.has(name),toggle(name,on){if(on===undefined)on=!classes.has(name);on?classes.add(name):classes.delete(name);}};}
    set className(value){this._class=value;this.classList.add(...String(value).split(/\s+/));}get className(){return this._class || '';}
    append(...children){children.forEach(child=>{if(child.parentElement)child.remove();this.children.push(child);child.parentElement=this;child.isConnected=true;});}appendChild(child){this.append(child);return child;}
    insertAdjacentElement(position,child){assert.equal(position,'afterend');const siblings=this.parentElement.children,index=siblings.indexOf(this);siblings.splice(index+1,0,child);child.parentElement=this.parentElement;child.isConnected=true;return child;}
    replaceChildren(...children){this.children.forEach(child=>{child.isConnected=false;child.parentElement=null;});this.children=[];this._text='';this._html='';this.append(...children);}
    remove(){if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(child=>child!==this);this.parentElement=null;this.isConnected=false;}
    set textContent(value){this.replaceChildren();this._text=String(value);}get textContent(){return this._text+this._html+this.children.map(child=>child.textContent).join('');}
    setAttribute(key,value){this.attrs[key]=String(value);if(key==='id')this.id=String(value);if(key.startsWith('data-'))this.dataset[key.slice(5).replace(/-([a-z])/g,(_,letter)=>letter.toUpperCase())]=String(value);}
    removeAttribute(key){delete this.attrs[key];}hasAttribute(key){return Object.hasOwn(this.attrs,key);}
    contains(element){return element===this || this.children.some(child=>child.contains(element));}
    matches(selector){if(selector.startsWith('#'))return this.id===selector.slice(1);if(selector.startsWith('.'))return this.classList.contains(selector.slice(1));if(selector.startsWith('[')){const match=selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);if(!match)return false;const key=match[1],value=key.startsWith('data-')?this.dataset[key.slice(5).replace(/-([a-z])/g,(_,letter)=>letter.toUpperCase())]:this.attrs[key];return value!==undefined && (match[2]===undefined || value===match[2]);}return this.tagName===selector;}
    querySelectorAll(selector){const selectors=selector.split(',').map(value=>value.trim()),found=[];const visit=element=>{for(const child of element.children){if(selectors.some(value=>child.matches(value)))found.push(child);visit(child);}};visit(this);return found;}
    querySelector(selector){return this.querySelectorAll(selector)[0] || null;}
    closest(selector){return selector.split(',').some(value=>this.matches(value.trim()))?this:this.parentElement?.closest(selector) || null;}
    getClientRects(){return this.hidden?[]:[{}];}getBoundingClientRect(){return {right:800,bottom:60};}focus(){document.activeElement=this;}scrollIntoView(){}
    set innerHTML(value){this.replaceChildren();this._html='';const add=(parent,tag,attribute)=>{const element=new Element(tag);if(attribute)element.setAttribute(attribute,'');parent.append(element);return element;};
      if(value.includes('data-notification-list')){const head=add(this,'header');head.className='vv-notification-head';add(head,'h2').id='vvNotificationTitle';add(head,'span','data-notification-count');add(head,'button','data-notification-close');const scroll=add(this,'div');scroll.className='vv-notification-scroll';scroll.setAttribute('tabindex','0');add(scroll,'ul','data-notification-list');add(scroll,'div','data-notification-status');const foot=add(this,'footer');add(foot,'button','data-notification-read-all');}
      else if(value.includes('data-notification-preferences')){add(this,'h2');add(this,'form','data-notification-preferences');add(this,'p','data-preference-status');}
      else if(value.includes('data-record-close')){const head=add(this,'header');add(head,'h2').id='vvNotificationRecordTitle';add(head,'button','data-record-close');const content=add(this,'div');content.className='vv-notification-record-content';content.setAttribute('tabindex','0');content._html=value;}
      else this._html=value;
    }get innerHTML(){return this._html;}
  }
  document.readyState='loading';document.hidden=false;document.body=new Element('body');document.activeElement=document.body;
  const bell=new Element('button');bell.id=bellId;bell.setAttribute('data-notification-toggle','');const badge=new Element('span');badge.id='staffNotificationBadge';const panel=new Element('section');panel.id='staffNotificationPanel';panel.setAttribute('data-notification-panel','');const main=new Element('main');main.className='shell';
  document.body.append(main);if(!profile)document.body.append(bell,badge,panel);
  document.createElement=tag=>new Element(tag);document.createTextNode=value=>{const element=new Element('#text');element.textContent=value;return element;};document.querySelectorAll=selector=>document.body.querySelectorAll(selector);document.querySelector=selector=>selector==='main.shell,main'?main:document.body.querySelector(selector);document.getElementById=id=>document.body.querySelector('#'+id);
  window.VoxelAvatar={authHeaders:()=>({Authorization:'Bearer '+values.get('token')})};
  const fetch=(url,options)=>new Promise((resolve,reject)=>{requests.push({url,options,resolve(body,status=200){this.done=true;resolve(Response.json(body,{status}));},reject(error){this.done=true;reject(error);}});}); // Deliberately ignores abort to prove stale responses cannot render.
  const location={origin:'https://fixture.invalid',pathname:profile?'/profile':'/portal/staff',search,hash:'',assign:url=>navigation.push(url)};
  window.history={state:null,replaceState(state,title,url){location.search=new URL(url,location.origin).search;navigation.push(url);}};
  const context=vm.createContext({window,document,localStorage:{getItem:key=>values.get(key)||null},location,fetch,URL,URLSearchParams,HTMLElement:Element,AbortController,CustomEvent,setTimeout,clearTimeout,requestAnimationFrame:fn=>fn(),innerWidth:1000,innerHeight:800,console});
  vm.runInContext(fs.readFileSync(path.join(root,'public/workspace-overlays.js'),'utf8'),context);vm.runInContext(fs.readFileSync(path.join(root,'public/notification-center.js'),'utf8'),context);
  const next=url=>{const row=requests.find(item=>!item.done&&!item.claimed&&item.url===url);assert.ok(row,'Expected request '+url);row.claimed=true;return row;};
  const switchTo=(name,id,event='storage')=>{values.set('token','account-'+name);values.set('user',JSON.stringify({id}));const changed=new Event(event);if(event==='storage')Object.defineProperty(changed,'key',{value:'user'});window.dispatchEvent(changed);};
  const clickRow=id=>{const row=panel.querySelector('[data-notification-list]').querySelectorAll('button').find(item=>item.dataset.notificationId===String(id));assert.ok(row,'Visible notification '+id);const event=new Event('click');Object.defineProperty(event,'target',{value:row});panel.querySelector('[data-notification-list]').dispatchEvent(event);};
  return {window,document,panel,badge,bell,requests,navigation,next,switchTo,clickRow,start:()=>document.dispatchEvent(new Event('DOMContentLoaded'))};
}
const item=(id,title)=>({id,title,message:'Protected record notification',is_read:0,created_at:'2026-10-13T01:00:00Z'});
const listing=(id,title,unread=1)=>({notifications:[item(id,title)],page:1,pages:1,unread});
async function removeNotification() {
  const f=fixture();
  const panel=f.panel;
  const row=id=>panel.querySelector(`[data-notification-id="${id}"]`);
  const remove=id=>panel.querySelector(`[data-notification-remove="${id}"]`);
  const undo=()=>panel.querySelector('[data-notification-undo]');
  const pageUrl='/api/notifications?page=1&limit=30';
  const fullList={...listing(501,'First notification',2),notifications:[item(501,'First notification'),item(502,'Second notification')]};
  function clickRemove(id) {
    const button=remove(id);
    assert.ok(button,`Notification ${id} has a Remove control`);
    const event=new Event('click',{bubbles:true});
    Object.defineProperty(event,'target',{value:button});
    const parent=panel.querySelector('[data-notification-list]');
    button.dispatchEvent(event);
    if(!event.cancelBubble && parent.contains(button))parent.dispatchEvent(event);
  }
  f.start();
  f.next('/api/notifications/unread-count').resolve({unread:2});
  f.next('/api/ai-team/status').resolve({eligible:false});
  await flush();
  const opening=f.window.VoxelNotificationCenter.open(f.bell);
  f.next(pageUrl).resolve(fullList);
  await opening;
  assert.equal(row(501).parentElement,remove(501).parentElement,'Remove is separate from the open button.');

  remove(501).focus();
  clickRemove(501);
  const deletion=f.next('/api/notifications/501');
  assert.equal(deletion.options.method,'DELETE');
  assert.equal(deletion.options.credentials,'same-origin');
  assert.equal(deletion.options.headers.Authorization,'Bearer account-A');
  assert.doesNotThrow(()=>JSON.parse(deletion.options.body));
  clickRemove(501);
  assert.equal(f.requests.filter(request=>request.options.method==='DELETE').length,1,'A second click during removal cannot send another write.');
  assert.ok(!f.requests.some(request=>request.url==='/api/notifications/501/open'),'Removing a notification does not open or mark it read.');
  deletion.resolve({message:'Notification moved to Trash',undo_available:true,trash_uuid:'fixture-trash'});
  await flush();
  f.next(pageUrl).resolve(listing(502,'Second notification'));
  await flush();
  assert.equal(row(501),null,'The removed notification stays gone after a server refresh.');
  assert.ok(row(502),'Removing one notification leaves its neighbor visible.');
  assert.equal(f.badge.textContent,'1');
  assert.ok(undo()&&!undo().hidden&&!undo().disabled,'Undo remains available after the list refresh.');
  assert.equal(f.document.activeElement,undo(),'Focus moves from the removed row to Undo.');

  undo().dispatchEvent(new Event('click'));
  const restoration=f.next('/api/notifications/501/restore');
  assert.equal(restoration.options.method,'POST');
  restoration.resolve({message:'Notification restored',restored:true,entity_id:501});
  await flush();
  f.next(pageUrl).resolve(fullList);
  await flush();
  assert.ok(row(501),'Undo restores the notification through a server refresh.');
  assert.equal(f.badge.textContent,'2');
  assert.ok(!undo()||undo().hidden||undo().parentElement.hidden,'A completed Undo is cleared.');
  assert.equal(f.document.activeElement,row(501),'Undo returns focus to the restored notification.');

  remove(502).focus();
  clickRemove(502);
  const declined=f.next('/api/notifications/502');
  declined.resolve({message:'Removal temporarily unavailable.'},503);
  await flush();
  assert.ok(row(502),'A failed removal keeps the notification visible.');
  assert.match(panel.textContent,/Removal temporarily unavailable\./);
  assert.equal(f.badge.textContent,'2');
  assert.equal(remove(502).disabled,false,'The user can retry after a failed removal.');
  assert.equal(f.document.activeElement,remove(502),'A failed removal returns focus to its retryable control.');

  f.window.VoxelNotificationCenter.close();
  void f.window.VoxelNotificationCenter.refreshCount();
  const staleCount=f.next('/api/notifications/unread-count');
  const reopening=f.window.VoxelNotificationCenter.open(f.bell);
  f.next(pageUrl).resolve(fullList);
  await reopening;
  clickRemove(502);
  const deletionDuringClose=f.next('/api/notifications/502');
  f.window.VoxelNotificationCenter.close();
  deletionDuringClose.resolve({undo_available:true});
  await flush();
  staleCount.resolve({unread:2});
  await flush();
  f.next('/api/notifications/unread-count').resolve({unread:1});
  await flush();
  assert.equal(f.badge.textContent,'1','A closed panel refreshes the unread count after a stale request settles.');
  const afterClose=f.window.VoxelNotificationCenter.open(f.bell);
  f.next(pageUrl).resolve(listing(501,'First notification'));
  await afterClose;
  clickRemove(501);
  const lateDeletion=f.next('/api/notifications/501');
  f.switchTo('B',2);
  assert.ok(lateDeletion.options.signal.aborted);
  lateDeletion.resolve({message:'Notification moved to Trash',undo_available:true,trash_uuid:'old-account-trash'});
  const countB=f.next('/api/notifications/unread-count');
  countB.resolve({unread:1});
  await flush();
  const openingB=f.window.VoxelNotificationCenter.open(f.bell);
  f.next(pageUrl).resolve(listing(601,'Current account notification'));
  await openingB;
  assert.ok(row(601));
  assert.equal(row(501),null);
  assert.ok(!undo()||undo().hidden||undo().parentElement.hidden,'A late remove result cannot offer Undo on a different account.');
  for(const request of f.requests)if(!request.done)request.resolve({unread:0});
  await flush();
}
async function accountSwitch() {
  const f=fixture();f.start();const countA=f.next('/api/notifications/unread-count'),openA=f.window.VoxelNotificationCenter.open(f.bell);f.next('/api/notifications?page=1&limit=30').resolve(listing(101,'Account A',2));await openA;assert.equal(f.badge.textContent,'2');assert.match(f.panel.textContent,/Account A/);
  f.window.dispatchEvent(new CustomEvent('vv:avatar-profile',{detail:{profile:{id:1}}}));await flush();assert.equal(f.panel.hidden,false,'An initial verified same-account profile does not clear the center.');assert.equal(f.badge.textContent,'2');
  f.clickRow(101);const readA=f.next('/api/notifications/101/open'),before=f.requests.length;await f.window.VoxelNotificationCenter.refresh();assert.equal(f.requests.length,before,'Polling does not race a persisted read.');
  f.switchTo('B',2);assert.equal(f.panel.hidden,true);assert.equal(f.badge.hidden,true);assert.doesNotMatch(f.panel.textContent,/Account A/);assert.ok(readA.options.signal.aborted);assert.ok(countA.options.signal.aborted);const countB=f.next('/api/notifications/unread-count');
  const openB=f.window.VoxelNotificationCenter.open(f.bell),listB=f.next('/api/notifications?page=1&limit=30');readA.resolve({unread:99,target_status:'AVAILABLE',target:{kind:'TASK',record_id:'11',record:{title:'Stale A task'}},action_url:'/portal/staff?view=tasks'});countA.resolve({unread:99});await flush();assert.equal(f.panel.querySelector('[data-notification-list]').attrs['aria-busy'],'true');assert.doesNotMatch(f.panel.textContent,/Stale A/);assert.equal(f.navigation.length,0);listB.resolve(listing(201,'Account B'));await openB;countB.resolve({unread:55});await flush();assert.equal(f.badge.textContent,'1');
  const refreshB=f.window.VoxelNotificationCenter.refresh(),lateB=f.next('/api/notifications?page=1&limit=30');f.switchTo('C',3,'vv:auth-changed');const openC=f.window.VoxelNotificationCenter.open(f.bell),listC=f.next('/api/notifications?page=1&limit=30');lateB.resolve(listing(202,'Late B',77));await refreshB;await flush();assert.equal(f.panel.querySelector('[data-notification-list]').attrs['aria-busy'],'true','Old finally cannot unlock a new-account load.');const requestCount=f.requests.length;void f.window.VoxelNotificationCenter.refresh();assert.equal(f.requests.length,requestCount,'The new-account request retains ownership.');listC.resolve(listing(301,'Account C'));await openC;assert.doesNotMatch(f.panel.textContent,/Late B/);
  f.clickRow(301);f.next('/api/notifications/301/open').resolve({unread:0,target_status:'AVAILABLE',target:{kind:'TASK',record_id:'33',record:{title:'C task'}}});await flush();const targetC=f.next('/api/notifications/301/target');f.switchTo('D',4,'vv:avatar-clear');targetC.resolve({target_status:'AVAILABLE',target:{kind:'TASK',record_id:'33',record:{title:'Stale C task'}}});await flush();assert.equal(f.document.querySelector('.vv-notification-record-cover'),null);
  const openD=f.window.VoxelNotificationCenter.open(f.bell);f.next('/api/notifications?page=1&limit=30').resolve(listing(401,'Account D'));await openD;f.clickRow(401);const target={kind:'TIMESHEET',record_id:'44',record:{week_start:'2026-10-05'},detail_url:'/api/attendance/timesheets/44'};f.next('/api/notifications/401/open').resolve({unread:0,target_status:'AVAILABLE',target});await flush();f.next('/api/notifications/401/target').resolve({target_status:'AVAILABLE',target});await flush();f.next('/api/attendance/timesheets/44').resolve({timesheet:{title:'Current D weekly record',total_hours:8}});await flush();assert.match(f.document.querySelector('.vv-notification-record-dialog').textContent,/Current D weekly record/);assert.equal(f.window.VoxelOverlay.active,'notification-record');
  f.switchTo('E',5);assert.equal(f.document.querySelector('.vv-notification-record-cover'),null,'Switching accounts removes visible private details.');assert.equal(f.window.VoxelOverlay.active,null);assert.ok(f.requests.every(row=>row.options.credentials==='same-origin'));assert.ok(f.requests.some(row=>row.url==='/api/attendance/timesheets/44'&&row.options.headers.Authorization==='Bearer account-D'));
  for(const row of f.requests)if(!row.done)row.resolve({unread:0});await flush();
}
async function profilePreferences() {
  const f=fixture({profile:true});f.start();const preferencesA=f.next('/api/notifications/preferences');assert.equal(preferencesA.options.headers.Authorization,'Bearer account-A','Profile uses the shared avatar bearer fallback.');f.switchTo('B',2,'vv:auth-changed');const form=f.document.querySelector('[data-notification-preferences]');assert.equal(form.children.length,0);assert.equal(form.onsubmit,null);preferencesA.resolve({preferences:[{category:'HR',in_app_enabled:0}]});await flush();assert.equal(form.children.length,0,'A stale preference load cannot recreate the old account form.');
  f.document.querySelector('[data-preference-status]').querySelector('button').dispatchEvent(new Event('click'));f.next('/api/notifications/preferences').resolve({preferences:[{category:'HR',in_app_enabled:1,email_enabled:1,quiet_start:'20:00'}]});await flush();assert.match(form.textContent,/Invoices and expenses/);assert.equal(form.querySelectorAll('input').find(input=>input.name==='HR').checked,true);const saving=form.onsubmit({preventDefault(){}});const patches=f.requests.filter(row=>!row.done&&row.options.method==='PATCH');assert.equal(patches.length,7);assert.ok(patches.every(row=>row.options.headers.Authorization==='Bearer account-B'));
  f.switchTo('C',3,'vv:auth-changed');patches.forEach(row=>row.resolve({success:true}));await saving;assert.equal(form.children.length,0);assert.doesNotMatch(f.document.querySelector('[data-preference-status]').textContent,/Preferences saved/);assert.ok(patches.every(row=>row.options.signal.aborted));
  f.document.querySelector('[data-preference-status]').querySelector('button').dispatchEvent(new Event('click'));f.next('/api/notifications/preferences').resolve({preferences:[{category:'HR',in_app_enabled:0}]});await flush();assert.equal(form.querySelectorAll('input').find(input=>input.name==='HR').checked,false,'Reload uses current-account preferences.');
}
async function navigationClearsNotifications() {
  const f=fixture();f.start();
  f.next('/api/notifications/unread-count').resolve({unread:3});
  f.next('/api/ai-team/status').resolve({eligible:false});await flush();
  assert.equal(f.badge.textContent,'3');
  const before=f.requests.length;
  f.window.dispatchEvent(new CustomEvent('vv:avatar-clear',{detail:{reason:'pagehide'}}));
  f.window.dispatchEvent(new Event('pagehide'));await flush();
  assert.equal(f.badge.hidden,true,'A departing page clears private counts');
  assert.equal(f.requests.length,before,'Navigation does not start new badge or AI Team requests');
}
async function aiTeamFeed() {
  const f=fixture({bellId:'notificationBell',search:'?view=home&team_activity=1'});f.start();
  const select=selector=>f.document.querySelector(selector);
  const team=select('[data-ai-team-toggle]');
  assert.equal(f.document.body.children.indexOf(team),f.document.body.children.indexOf(f.bell)+1);
  assert.equal(team.hidden,true,'The control waits for a server eligibility decision.');
  f.next('/api/notifications/unread-count').resolve({unread:2});
  f.next('/api/ai-team/status').resolve({eligible:true,in_app_enabled:true,push_enabled:false,unread:1});
  await flush();
  assert.equal(team.hidden,false);assert.equal(select('[data-ai-team-badge]').textContent,'1');assert.equal(f.badge.textContent,'2');
  const event={id:'31',source:'GITHUB_ACTIONS',title:'Workflow run finished',summary:'Release verification succeeded',created_at:'2026-11-23T01:00:00.000Z',is_read:0};
  f.next('/api/ai-team/events').resolve({items:[event],before:null});
  await flush();
  assert.match(select('#vvAiTeamPanel').textContent,/GitHub Actions.*Workflow run finished/);
  assert.equal(f.window.VoxelOverlay.active,'ai-team');assert.deepEqual(f.navigation,['/portal/staff?view=home']);
  select('.vv-team-entry').dispatchEvent(new Event('click'));
  f.next('/api/ai-team/events/31/open').resolve({item:{...event,reference_label:'Run 16 · Attempt 1'},unread:0});
  await flush();
  assert.match(select('#vvAiTeamPanel').textContent,/Run 16/);assert.equal(select('[data-ai-team-badge]').hidden,true);
  f.switchTo('B',2);const statusB=f.next('/api/ai-team/status');
  assert.equal(select('#vvAiTeamPanel').hidden,true);assert.doesNotMatch(select('#vvAiTeamPanel').textContent,/Run 16/);
  statusB.resolve({eligible:false});await flush();assert.equal(team.hidden,true);
  const denied=await (async()=>{const opening=f.window.VoxelAITeam.openFromNotice();f.next('/api/ai-team/status').resolve({eligible:false});return opening;})();
  assert.equal(denied,false);assert.equal(f.badge.hidden,true);
  for(const row of f.requests)if(!row.done)row.resolve({unread:0});await flush();

  const staff=fixture();staff.start();staff.next('/api/ai-team/status').resolve({eligible:true,in_app_enabled:true,push_enabled:false,unread:0});
  staff.next('/api/notifications/unread-count').resolve({unread:0});await flush();
  const staffTeam=staff.document.querySelector('[data-ai-team-toggle]');
  assert.equal(staff.document.body.children.indexOf(staffTeam),staff.document.body.children.indexOf(staff.bell)+1);
  staffTeam.dispatchEvent(new Event('click'));staff.next('/api/ai-team/events').resolve({items:[],before:null});await flush();
  assert.match(staff.document.querySelector('#vvAiTeamPanel').textContent,/No AI Team activity yet/);
  staff.document.querySelector('[data-ai-team-close]').dispatchEvent(new Event('click'));
  assert.equal(staff.window.VoxelOverlay.active,null);assert.equal(staff.document.activeElement,staffTeam);
}
async function inventoryView() {
  const f=fixture();f.start();f.next('/api/notifications/unread-count').resolve({unread:4,inventory_view_available:true});f.next('/api/ai-team/status').resolve({eligible:false});await flush();
  const controls=f.panel.querySelector('.vv-notification-views');assert.equal(controls.hidden,false);assert.equal(f.badge.textContent,'4');
  const opening=f.window.VoxelNotificationCenter.open(f.bell);f.next('/api/notifications?page=1&limit=30').resolve({...listing(701,'All account work',4),inventory_view_available:true});await opening;
  controls.querySelectorAll('button').find(button=>button.dataset.notificationView==='inventory').dispatchEvent(new Event('click'));
  const filtered=f.next('/api/notifications?page=1&limit=30&view=inventory');assert.equal(f.panel.querySelector('[data-notification-read-all]').textContent,'Mark inventory read');
  const firstPage=listing(702,'Synthetic permitted inventory item',4);firstPage.notifications[0].is_read=1;
  filtered.resolve({...firstPage,pages:2,inventory_unread:1,inventory_view_available:true});await flush();assert.equal(f.badge.textContent,'4','Filtered lists preserve the all-visible unread badge.');assert.doesNotMatch(f.panel.textContent,/All account work/);assert.match(f.panel.textContent,/Synthetic permitted inventory/);
  assert.equal(f.panel.querySelector('[data-notification-read-all]').hidden,false,'An unread alert on a later page can be marked read without paging.');
  f.panel.querySelector('[data-notification-read-all]').dispatchEvent(new Event('click'));f.next('/api/notifications/mark-all-read?view=inventory').resolve({unread:3});await flush();
  f.next('/api/notifications?page=1&limit=30&view=inventory').resolve({notifications:[],page:1,pages:1,unread:3,inventory_view_available:true});await flush();assert.equal(f.badge.textContent,'3');assert.match(f.panel.textContent,/no inventory alerts/);
  controls.querySelectorAll('button').find(button=>button.dataset.notificationView==='all').dispatchEvent(new Event('click'));
  f.next('/api/notifications?page=1&limit=30').resolve({...listing(703,'Other original work',3),inventory_view_available:true});await flush();assert.match(f.panel.textContent,/Other original work/);
  controls.querySelectorAll('button').find(button=>button.dataset.notificationView==='inventory').dispatchEvent(new Event('click'));
  f.next('/api/notifications?page=1&limit=30&view=inventory').resolve({notifications:[],page:1,pages:1,unread:3,inventory_unread:0,inventory_view_available:false});await flush();
  assert.equal(controls.hidden,true,'Losing inventory permission hides the filter.');
  f.next('/api/notifications?page=1&limit=30').resolve({...listing(703,'Other original work',3),inventory_view_available:false});await flush();
  assert.match(f.panel.textContent,/Other original work/,'Losing inventory permission returns to the current All list.');
  f.switchTo('B',2);assert.equal(controls.hidden,true,'An account switch hides owner-only inventory controls immediately.');assert.doesNotMatch(f.panel.textContent,/Synthetic permitted inventory/);
  for(const row of f.requests)if(!row.done)row.resolve({unread:0,inventory_view_available:false});await flush();

  const denied=fixture();denied.start();denied.next('/api/notifications/unread-count').resolve({unread:0,inventory_view_available:false});denied.next('/api/ai-team/status').resolve({eligible:false});await flush();assert.equal(denied.panel.querySelector('.vv-notification-views').hidden,true);
  const pushed=denied.window.VoxelNotificationCenter.openFromInventoryNotice();denied.next('/api/auth/me').resolve({user:{id:1}});await flush();
  for(const row of denied.requests)if(!row.done&&row.url==='/api/notifications/unread-count')row.resolve({unread:0,inventory_view_available:false});await flush();
  assert.equal(await pushed,false);assert.equal(denied.panel.hidden,true);assert(!denied.requests.some(row=>row.url.includes('view=inventory')),'A generic push cannot override denied inventory eligibility.');
  for(const row of denied.requests)if(!row.done)row.resolve({unread:0});await flush();
}
async function inventoryPushPrivacy() {
  const handlers=new Map(),shown=[],opened=[],messages=[];
  let clients=[];
  const self={location:{origin:'https://app.voxelveda.com'},addEventListener:(name,callback)=>handlers.set(name,callback),
    registration:{showNotification:(title,options)=>shown.push({title,options})},
    clients:{matchAll:async()=>clients,openWindow:async url=>opened.push(url)}};
  vm.runInNewContext(fs.readFileSync(path.join(root,'public/device-notices-sw.js'),'utf8'),{self,URL});
  let operation;
  handlers.get('push')({data:{json:()=>({kind:'inventory',title:'Private item name',body:'Private stock quantity',path:'https://evil.invalid',recipient:'private@example.invalid'})},waitUntil:promise=>{operation=promise;}});await operation;
  assert.equal(shown[0].title,'Voxel Veda');assert.equal(shown[0].options.body,'New Voxel Veda alert');assert.deepEqual(Object.keys(shown[0].options.data),['kind']);assert.equal(shown[0].options.data.kind,'inventory');
  const tap=async()=>{handlers.get('notificationclick')({notification:{close(){},data:{kind:'inventory',url:'https://evil.invalid'}},waitUntil:promise=>{operation=promise;}});await operation;};
  await tap();assert.deepEqual(opened,['/dashboard?inventory_alert=1']);
  clients=[{url:'https://app.voxelveda.com/profile',focus:async()=>{},postMessage:value=>messages.push(value)}];await tap();assert.equal(messages[0].kind,'inventory');assert.deepEqual(Object.keys(messages[0]),['type','kind']);

  const hooks=new Map(),seen=[];
  const window={Capacitor:{isNativePlatform:()=>true,getPlatform:()=>'ios',isPluginAvailable:()=>true,
    Plugins:{PushNotifications:{async addListener(name,callback){hooks.set(name,callback);}}}}};
  vm.runInNewContext(fs.readFileSync(path.join(root,'public/native-device-push.js'),'utf8'),{window,location:{origin:'https://app.voxelveda.com'},setTimeout,clearTimeout});
  hooks.get('pushNotificationActionPerformed')({actionId:'tap',notification:{data:{kind:'inventory',title:'Private item',url:'https://evil.invalid'}}});
  window.VVNativeDevicePush.onTap(value=>seen.push(value));hooks.get('pushNotificationReceived')({data:{kind:'inventory',body:'Private quantity'}});
  assert.equal(seen.length,2);assert.deepEqual(seen.map(value=>value.kind),['inventory','inventory']);assert.deepEqual(seen.map(value=>value.tapped),[true,false]);assert.equal(Object.keys(seen[0]).join(','),'kind,tapped');assert.equal(seen[1].body,'New Voxel Veda alert');assert.equal(Object.keys(seen[1]).join(','),'kind,tapped,body');
  const actions=['New stock added','New raw material added','New packaging added','Low stock','Low raw material','Low packaging','Stock updated','Raw material updated','Packaging updated'];
  const prefix='New stock added · ',suffix=' by A',boundary=prefix+'x'.repeat(180-prefix.length-suffix.length)+suffix;
  const previews=[...actions.map(action=>[action+' · Synthetic item by Alice',action+' · Synthetic item by Alice']),
    ['Stock updated · Sold by weight by Alex by Night shift','Stock updated · Sold by weight by Alex by Night shift'],
    ['New stock added · પાઉડર 🧪 by Zoë','New stock added · પાઉડર 🧪 by Zoë'],
    ['Low stock · <b>literal & safe</b> by A < B','Low stock · <b>literal & safe</b> by A < B'],
    ['New stock added · Dry\u202Emix\n by Alice','New stock added · Dry mix by Alice'],[boundary,boundary],
    [boundary+'x','New Voxel Veda alert'],['Low stock · Item','New Voxel Veda alert'],['Stock updated · Item by   ','New Voxel Veda alert'],
    ['Transfer money · Item by Actor','New Voxel Veda alert'],['Private arbitrary stock details','New Voxel Veda alert'],['x'.repeat(4097),'New Voxel Veda alert'],[null,'New Voxel Veda alert']];
  for(const [body,expected]of previews){
    handlers.get('push')({data:{json:()=>({kind:'inventory',body,title:'Untrusted title',url:'https://evil.invalid',recipient:'private@example.invalid'})},waitUntil:promise=>{operation=promise;}});await operation;
    assert.equal(shown.at(-1).options.body,expected);assert.deepEqual(Object.keys(shown.at(-1).options.data),['kind']);
    hooks.get('pushNotificationReceived')({body,data:{kind:'inventory',url:'https://evil.invalid',recipient:'private@example.invalid'}});
    assert.equal(seen.at(-1).body,expected);assert.equal(Object.keys(seen.at(-1)).join(','),'kind,tapped,body');
  }
  hooks.get('pushNotificationActionPerformed')({actionId:'tap',notification:{body:'Low stock · Sensitive item by Actor',data:{kind:'inventory',recipient:'private@example.invalid',record_id:'17'}}});
  assert.equal(Object.keys(seen.at(-1)).join(','),'kind,tapped','A native tap never carries its display preview, recipient or record metadata into navigation.');
  assert.deepEqual(Array.from((await window.VVNativeDevicePush.info()).foregroundSystemNoticeKinds),[],'Old iOS builds do not acquire a foreground presentation capability from web code.');
  window.Capacitor.Plugins.VoxelVedaApp={getAppInfo:async()=>({foregroundSystemNoticeKinds:['inventory','attendance','release','unsafe']})};
  assert.deepEqual(Array.from((await window.VVNativeDevicePush.info()).foregroundSystemNoticeKinds),['inventory'],'Only the supported native inventory presentation capability crosses the bridge.');
  const androidWindow={Capacitor:{isNativePlatform:()=>true,getPlatform:()=>'android',isPluginAvailable:()=>true,
    Plugins:{PushNotifications:{async addListener(){}},VoxelVedaApp:{getAppInfo:async()=>({foregroundSystemNoticeKinds:['inventory']})}}}};
  vm.runInNewContext(fs.readFileSync(path.join(root,'public/native-device-push.js'),'utf8'),{window:androidWindow,location:{origin:'https://app.voxelveda.com'},setTimeout,clearTimeout});
  assert.deepEqual(Array.from((await androidWindow.VVNativeDevicePush.info()).foregroundSystemNoticeKinds),[],'The iOS-only capability cannot suppress Android foreground cards.');
}
async function automationViews() {
  const f=fixture();
  f.start();
  const membership={quotation_stock:true,payment_reminders:false};
  f.next('/api/notifications/unread-count').resolve({unread:2,automation_views:membership});
  f.next('/api/ai-team/status').resolve({eligible:false});
  await flush();
  const button=view=>f.panel.querySelector(`[data-notification-view="${view}"]`);
  assert.equal(button('quotation_stock').hidden,false);
  assert.equal(button('payment_reminders').hidden,true);
  const opening=f.window.VoxelNotificationCenter.open(f.bell);
  f.next('/api/notifications?page=1&limit=30').resolve({...listing(801,'Other work',2),automation_views:membership});
  await opening;
  button('quotation_stock').dispatchEvent(new Event('click'));
  f.next('/api/notifications?page=1&limit=30&view=quotation_stock').resolve({...listing(802,'Quotation stock shortage',2),view_unread:1,automation_views:membership});
  await flush();
  assert.match(f.panel.textContent,/Quotation stock shortage/);
  assert.doesNotMatch(f.panel.textContent,/Other work/);
  f.panel.querySelector('[data-notification-read-all]').dispatchEvent(new Event('click'));
  f.next('/api/notifications/mark-all-read?view=quotation_stock').resolve({unread:1});
  await flush();
  f.next('/api/notifications?page=1&limit=30&view=quotation_stock').resolve({notifications:[],unread:1,view_unread:0,automation_views:{quotation_stock:false,payment_reminders:true}});
  await flush();
  f.next('/api/notifications?page=1&limit=30').resolve({...listing(803,'Payment work'),automation_views:{quotation_stock:false,payment_reminders:true}});
  await flush();
  assert.equal(button('quotation_stock').hidden,true);
  assert.equal(button('payment_reminders').hidden,false);
  assert.match(f.panel.textContent,/Payment work/);
  assert.doesNotMatch(f.panel.textContent,/Quotation stock shortage/);
  for(const row of f.requests)if(!row.done)row.resolve({unread:0});
  await flush();
}
(async()=>{await removeNotification();await accountSwitch();await profilePreferences();await navigationClearsNotifications();await aiTeamFeed();await inventoryView();await inventoryPushPrivacy();await automationViews();console.log('PASS notification removal, undo, retry and account isolation; navigation cleanup, read/poll serialization, preferences, AI Team bell anchors, inventory filters and sanitized push, and scoped automation group controls.');})().catch(error=>{console.error(error.stack);process.exitCode=1;});
