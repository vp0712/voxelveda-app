'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const root = path.resolve(__dirname, '..');

function isolated(relative, dependencies, env = {}) {
  const filename = path.join(root, relative);
  const module = { exports: {} };
  const context = {
    module, exports: module.exports, __dirname: path.dirname(filename), __filename: filename,
    Buffer, URL, Map, Set, Promise, Date, setTimeout, clearTimeout,
    console, process: { env },
    require(name) {
      if (Object.hasOwn(dependencies, name)) return dependencies[name];
      if (name.startsWith('node:')) return require(name);
      throw new Error(`Unexpected retirement fixture dependency in ${relative}: ${name}`);
    }
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  return module.exports;
}

// Exercise real Express request matching and HTML rendering without opening a
// socket or connecting to the database, SMTP, Railway or any external service.
function request(app, url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    const req = new http.IncomingMessage(socket);
    req.url = url;
    req.method = method;
    req.headers = { host: 'app.voxelveda.com', accept: 'text/html', ...headers };
    req.push(null);
    const res = new http.ServerResponse(req);
    const chunks = [];
    const timeout = setTimeout(() => reject(new Error(`Fixture request timed out: ${url}`)), 2000);
    res.write = (chunk, encoding) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      return true;
    };
    res.end = (chunk, encoding, callback) => {
      if (typeof encoding === 'function') { callback = encoding; encoding = undefined; }
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      res.finished = true;
      clearTimeout(timeout);
      callback?.();
      res.emit('finish');
      socket.destroy();
      resolve({ status: res.statusCode, headers: res.getHeaders(), body: Buffer.concat(chunks).toString('utf8') });
      return res;
    };
    res.on('error', (error) => { clearTimeout(timeout); reject(error); });
    app.handle(req, res, (error) => { clearTimeout(timeout); reject(error || new Error(`Unhandled route: ${url}`)); });
  });
}

function applicationFixture({ role = 'viewer', permissions = '[]', crmEnv = {} } = {}) {
  const jwt = require('jsonwebtoken');
  const testSecret = 'retirement-test-only-secret-never-used-outside-this-fixture';
  const testToken = jwt.sign({ id: 17, role }, testSecret, { expiresIn: '5m' });
  const effects = { database: 0, schemas: 0, routes: 0 };
  const actualPageAuth = isolated('middleware/pageAuth.js', {
    path, jsonwebtoken: jwt,
    '../config/db': { async query(sql, params) {
      effects.database += 1;
      assert.match(sql, /FROM users/);
      assert.deepEqual(Array.from(params), [17]);
      return [[{ id: 17, email: 'account@example.invalid', username: 'Fixture account', role,
        permissions, active: 1, account_status: 'ACTIVE', session_version: 3, mfa_enabled: 0 }]];
    } },
    '../utils/session': require('../utils/session'),
    '../services/userLifecycleService': { async ensureUserLifecycleSchema() { effects.schemas += 1; } },
    '../services/securitySchema': { async ensureSecuritySchema() { effects.schemas += 1; } },
    '../services/sessionService': { async validateSession(token) { return token === testToken ? { session_version: 3, assurance_level: 1 } : null; } },
    '../services/mfaService': { requiresMfa: () => false },
    '../services/accountSecurityProofService': require('../services/accountSecurityProofService'),
    '../services/authorizationService': { hasPermission: () => false }
  }, { JWT_SECRET: testSecret, NODE_ENV: 'test' });
  const actualReadiness = isolated('controllers/readinessController.js', {
    '../services/runtimeState': require('../services/runtimeState'),
    '../config/backupRestoreAssurance': {}, '../services/recoveryDrillReadiness': {}
  });
  const pass = (req, res, next) => next();
  const router = () => {
    const fixture = express.Router();
    fixture.use((req, res) => { effects.routes += 1; return res.status(401).json({ message: 'Fixture: authentication required' }); });
    return fixture;
  };
  const dependencies = {
    express, cors: require('cors'), qrcode:{toBuffer:async()=>Buffer.from('fixture')},
    './middleware/permissionMiddleware':()=>pass,
    './middleware/attendanceAccessMiddleware':pass,
    './services/authorizationService':require('../services/authorizationService'),
    './middleware/publicEndpointProtection':Object.fromEntries(['publicRfqContract','aiLeadContract','shiftQrContract','cocVerificationContract','qrGenerationContract'].map(name=>[name,pass])),
    './services/botChallengeService':{botChallenge:()=>pass},
    './services/publicSubmissionDedupeService':{publicSubmissionDedupe:()=>pass},
    './routes/careersRoutes':{publicRouter:router(),adminRouter:router()},
    './routes/deviceNoticeRoutes':express.Router(),
    './services/whatsappCrmLaunch':{ crmLaunchStatus: user => require('../services/whatsappCrmLaunch').crmLaunchStatus(user, crmEnv) },
    './routes/wacrmInboxEvents':[pass],
    './routes/doubleMcp':[pass],
    './routes/googleAuthRoutes':express.Router(),
    './routes/customerIdentityRoutes':express.Router(),
    './routes/aiTeamRoutes':{feed:express.Router(),webhook:(_req,res)=>res.sendStatus(403),runner:(_req,res)=>res.sendStatus(403)},
    './controllers/rfqController':{createRFQ:(req,res)=>res.status(400).json({code:'VALIDATION_FAILED'})},
    './controllers/attendanceController':{publicShiftQrToken:pass},
    './controllers/aiLeadController':{createLead:pass},
    './controllers/employeeIdentityController':{verify:pass},
    './controllers/qms/qualityReleaseController':{verifyCoc:pass},
    './controllers/securityTelemetryController': { recordCspViolation: pass },
    './controllers/readinessController': actualReadiness,
    './middleware/auth': pass, './middleware/pageAuth': actualPageAuth,
    './services/globalBrandRenderer': require('../services/globalBrandRenderer'),
    './config/customerRegistration': require('../config/customerRegistration'),
    './middleware/canonicalApplication':require('../middleware/canonicalApplication'),
    './services/androidAssociationService':require('../services/androidAssociationService'),
    './routes/qrStaffSite': {host: pass, portal: pass},
    './services/attendanceLocationService': {locationRequired: () => false},
    './config/qrStaffOrigin': require('../config/qrStaffOrigin'),
    './routes/attendanceDisplayRoutes': {display:express.Router(),management:express.Router(),privacy:(_req,_res,next)=>next(),page:(_req,res)=>res.send('display fixture')},
    './services/attendanceGateAccess': require('../services/attendanceGateAccess'),
    './config/urls': require('../config/urls'),
    './middleware/securityMiddleware': {
      corsOptions: () => ({ origin: 'https://app.voxelveda.com' }),
      csrfProtection: pass, enforceHttps: pass, securityHeaders: pass,
      rateLimitPolicy: () => pass, safeApiResponses: pass,
      safeErrorHandler(error, req, res, next) { return res.status(500).json({ message: 'Fixture error' }); }
    },
    './services/applicationRetirement': require('../services/applicationRetirement'),
    './controllers/originalReportController':{download:pass}
  };
  for (const name of ['auth', 'user', 'profile', 'settings', 'documentSecurity', 'securityDashboard', 'securityIncident', 'readiness', 'backgroundJob','rfq','invoice','customer','supplier','stock','material','meeting','roster','attendance','expense','compliance','competitor','dashboard','task','procurement','qms','notification','workflow','trash','upload','email','employeeIdentity','accessAttempt','operationalTrust','continuousAssurance','securityGovernance']) {
    dependencies[`./routes/${name}Routes`] = router();
  }
  return { app: isolated('app.js', dependencies, { NODE_ENV: 'test' }), effects, testToken };
}

async function whatsappCrmBoundaries() {
  const launcher = '/whatsapp-crm';
  const enabled = { VV_WHATSAPP_CRM_ENABLED: 'true' };
  const admin = applicationFixture({ role: 'admin', crmEnv: enabled });
  const sales = applicationFixture({ role: 'sales', crmEnv: enabled });
  const customer = applicationFixture({ role: 'customer', permissions: '["EDIT_CUSTOMERS"]', crmEnv: enabled });
  const regular = applicationFixture({ role: 'staff', crmEnv: enabled });
  const off = applicationFixture({ role: 'admin' });
  const shared = applicationFixture({ role: 'admin', crmEnv: { ...enabled, COOKIE_DOMAIN: '.voxelveda.com' } });
  const signedIn = (fixture, route) => request(fixture.app, route, { headers: { cookie: `vv_session=${fixture.testToken}` } });
  const signedOut = await request(sales.app, launcher);
  assert.equal(signedOut.status, 302);
  assert.equal(new URL(signedOut.headers.location, 'https://app.voxelveda.com').searchParams.get('returnTo'), launcher);
  assert.match((await signedIn(admin, '/admin')).body, /data-section="customerSection">Customers<\/button><a class="nav-btn" href="\/whatsapp-crm"/);
  assert.match((await signedIn(sales, '/portal/sales')).body, /data-section="staffCustomerSection">Customers<\/button><a class="nav-btn nav-sub-btn" href="\/whatsapp-crm"/);
  assert.doesNotMatch((await signedIn(off, '/admin')).body, /href="\/whatsapp-crm"/);
  assert.doesNotMatch((await signedIn(regular, '/portal/staff')).body, /href="\/whatsapp-crm"/);
  for (const fixture of [customer, regular]) assert.equal((await signedIn(fixture, launcher)).status, 403);
  for (const fixture of [off, shared]) assert.equal((await signedIn(fixture, launcher)).status, 404);
  const launched = await signedIn(sales, launcher);
  assert.equal(launched.status, 200);
  assert.equal(launched.headers['referrer-policy'], 'no-referrer');
  assert.match(launched.headers['cache-control'], /private.*no-store/);
  assert.match(launched.body, /href="https:\/\/wa\.voxelveda\.com\/inbox"/);
  assert.ok(!launched.body.includes(sales.testToken));
}

async function routeBoundaries() {
  const { app, effects, testToken } = applicationFixture();
  const retiredPages = ['/finance','/finance/reports/RPT_saved/view','/finance-intelligence','/banking','/financial-years','/erp'];
  const retiredApis = ['/api/finance/accounts','/api/banking/accounts','/api/high-risk-finance/payments','/api/erp/workspace','/api/public/finance-report/example'];
  const retiredAssets = ['/finance.js','/finance.css','/banking.js','/personal-money.js','/advanced-banking.js','/premium-banking.css','/report-viewer.js','/erp-workspace.js','/erp-workspace.css'];
  for (const url of [...retiredPages, ...retiredApis, ...retiredAssets]) {
    const result = await request(app, url);
    assert.equal(result.status, 410, `${url} must explicitly report feature retirement`);
    assert.equal(result.headers['cache-control'], 'private, no-store');
    assert.match(String(result.headers['x-robots-tag']), /noindex/);
    if (url.startsWith('/api/')) {
      assert.match(String(result.headers['content-type']), /^application\/json/);
      assert.equal(JSON.parse(result.body).code, 'MODULE_RETIRED');
    } else {
      assert.match(String(result.headers['content-type']), /^text\/html/);
      assert.match(result.body, /This module is no longer available/);
      assert.doesNotMatch(result.body, /<script[^>]+src=["'][^"']*(?:finance|banking|customer|rfq|role-portal|workspace-shell)/i);
    }
  }
  for (const url of ['/api/erp/workspace', '/api/banking/accounts', '/api/high-risk-finance/payments', '/api/finance/accounts']) {
    const result = await request(app, url, { method: 'POST', headers: { accept: 'application/json' } });
    assert.equal(result.status, 410, `${url} cannot recreate retired data through POST`);
    assert.equal(JSON.parse(result.body).code, 'MODULE_RETIRED');
  }
  assert.deepEqual(effects, { database: 0, schemas: 0, routes: 0 }, 'Retired routes cannot touch a database, provider or retained API handler');

  for (const url of ['/dashboard?section=account', '/dashboard?attendance_alert=1', '/dashboard?inventory_alert=1', '/security?tab=sessions', '/profile', '/admin', '/client', '/portal/viewer', '/quality', '/shop-floor', '/invoice/view', '/careers-admin', '/employee-id']) {
    const result = await request(app, url);
    assert.equal(result.status, 302);
    assert.equal(result.headers.location, `/login?returnTo=${encodeURIComponent(url)}`);
    assert.equal(result.headers['cache-control'], 'private, no-store');
    assert.match(String(result.headers['set-cookie']), /vv_session=;/);
  }
  assert.equal(effects.database, 0, 'Anonymous page requests must stop before database access');

  const aliases = { '/workspace.html': '/dashboard', '/security.html': '/security', '/profile.html': '/profile',
    '/login.html': '/login', '/register.html': '/register', '/privacy-policy.html': '/privacy',
    '/mfa.html': '/mfa', '/forgot-password.html': '/forgot-password', '/reset-password.html': '/reset-password',
    '/accept-invite.html': '/accept-invite', '/support.html': '/support', '/terms.html': '/terms', '/careers.html': '/careers' };
  for (const [url, target] of Object.entries(aliases)) {
    const result = await request(app, url + '?from=bookmark');
    assert.equal(result.status, 302);
    assert.equal(result.headers.location, target + '?from=bookmark');
  }
  for (const url of ['/', '/login', '/register', '/privacy', '/terms', '/support', '/careers', '/mfa', '/forgot-password', '/reset-password', '/accept-invite']) {
    const result = await request(app, url);
    assert.equal(result.status, 200, `${url} must render retained HTML`);
    assert.match(String(result.headers['content-type']), /^text\/html/);
    assert.match(result.body, /data-vv-theme="navy-blue"/);
    assert.match(result.body, /\/logo\.png/);
    assert.doesNotMatch(result.body, /(?:href|src)=["'][^"']*(?:\/finance|\/banking|\/erp|\/financial-years|advanced-banking|premium-banking|personal-money|report-viewer)/i);
  }
  const notFound = await request(app, '/unknown-app-page');
  assert.equal(notFound.status, 404);
  assert.match(notFound.body, /404|not found/i);
  const health = await request(app, '/api/health');
  assert.equal(health.status, 200);
  assert.match(String(health.headers['content-type']), /^application\/json/);
  assert.equal(health.headers['cache-control'], 'no-store');
  const ready = await request(app, '/api/ready');
  assert.equal(ready.status, 503, 'Unbootstrapped runtime must not manufacture database readiness');
  assert.equal(JSON.parse(ready.body).ready, false);

  const authenticated = { headers: { cookie: `vv_session=${testToken}` } };
  assert.equal((await request(app,'/dashboard',authenticated)).headers.location,'/client','original role home is restored');
  assert.equal((await request(app,'/dashboard?attendance_alert=1&team_activity=1&inventory_alert=1&url=//example.invalid',authenticated)).headers.location,
    '/client?team_activity=1&attendance_alert=1&inventory_alert=1','notification taps preserve only the supported portal hints');
  assert.equal((await request(app,'/dashboard?inventory_alert=//example.invalid',authenticated)).headers.location,'/client');
  const workspace = await request(app, '/account', authenticated);
  assert.equal(workspace.status, 200);
  assert.doesNotMatch(workspace.body, /workspaceRfqForm|rfqSubmit|projectQuantity|Submit request/);
  assert.match(workspace.body, /\/workspace\.js/);
  assert.match(workspace.body, /href="\/profile"/);
  assert.match(workspace.body, /href="\/security"/);
  assert.match(workspace.body, /href="\/support"/);
  for (const id of ['profileName', 'profileEmail', 'logoutButton', 'workspaceStatus', 'retryIdentity']) {
    assert(workspace.body.includes(`id="${id}"`), `Account home must expose its real ${id} control`);
  }
  assert.doesNotMatch(workspace.body, /(?:href|src)=["'][^"']*(?:\/finance|\/banking|\/request-quote|\/customer(?:\.|\/)|\/rfq|role-portal|workspace-shell)/i);
  for (const url of ['/security', '/profile']) {
    const result = await request(app, url, authenticated);
    assert.equal(result.status, 200, `${url} remains available to the same authenticated account`);
    assert.equal(result.headers['cache-control'], 'private, no-store');
    assert.match(result.body, /data-vv-theme="navy-blue"/);
  }
  const invalidSession = await request(app, '/dashboard?from=expired-session', { headers: { cookie: 'vv_session=invalid-fixture-token' } });
  assert.equal(invalidSession.status, 302);
  const expiredLocation = new URL(invalidSession.headers.location, 'https://app.voxelveda.com');
  assert.equal(expiredLocation.pathname, '/login');
  assert.equal(expiredLocation.searchParams.get('returnTo'), '/dashboard?from=expired-session');
  assert.equal(expiredLocation.searchParams.get('message'), 'Your session has ended. Please log in again.');
  for (const url of ['/admin','/portal/admin']) {
    const result=await request(app,url,authenticated);assert.equal(result.status,302);assert.equal(result.headers.location,'/client');
  }
  assert.equal((await request(app,'/client',authenticated)).status,200);
  for (const url of ['/admin-dashboard.html', '/staff-dashboard.html', '/client-portal.html']) {
    const result = await request(app, url + '?section=account', authenticated);
    assert.equal(result.status, 302);
    assert.equal(result.headers.location, '/dashboard?section=account');
  }
  assert.equal(effects.routes, 0, 'Page verification never invokes API handlers');
  for(const url of ['/api/rfq','/api/invoice','/api/procurement/workspace','/api/stock','/api/qms','/api/attendance','/api/tasks']){const result=await request(app,url,{headers:{accept:'application/json'}});assert.equal(result.status,401,`Original API reaches authenticated module: ${url}`);}
  assert.equal((await request(app,'/request-quote')).status,200);
  assert.equal((await request(app,'/api/public/rfq',{method:'POST',headers:{accept:'application/json'}})).status,400,'Original RFQ intake validates input instead of retirement');
}

function sourceGraph() {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'docs/APPLICATION_REMOVAL_MANIFEST.json'), 'utf8'));
  assert.equal(manifest.baseline, '80733384e62ce47942f5ad19481973f90aa568e0');
  assert(manifest.removed.length > 200, 'The removal manifest must enumerate real source deletion, not menu hiding');
  const { documentModuleAvailable,retiredRequest,retiredAsset } = require('../services/applicationRetirement');
  for(const module of ['finance','banking','erp','high-risk-finance'])assert.equal(documentModuleAvailable(module),false,`Excluded ${module} documents remain retired`);
  for(const module of ['profile','security','rfq','invoice','procurement','qms','supplier','careers'])assert.equal(documentModuleAvailable(module),true,`Original ${module} document access is restored`);
  for(const relative of ['controllers/financeController.js','controllers/bankingPortalController.js','controllers/erpWorkspaceController.js','routes/financeRoutes.js','routes/bankingPortalRoutes.js','routes/erpWorkspaceRoutes.js','services/erpWorkspaceService.js','public/erp-workspace.js','public/finance-intelligence.html'])assert.equal(fs.existsSync(path.join(root,relative)),false,`Excluded runtime remains physically removed: ${relative}`);
  for(const route of ['/api/rfq','/api/invoice','/api/procurement','/api/qms','/request-quote','/quality','/shop-floor'])assert.equal(retiredRequest(route),false,`Original route is restored: ${route}`);
  for(const asset of ['/staff.js','/procurement-ui.js','/quality.js','/customer.js'])assert.equal(retiredAsset(asset),false,`Original asset is restored: ${asset}`);
  if (manifest.preserved_migrations) {
    assert(manifest.preserved_migrations.length > 0);
    for (const entry of manifest.preserved_migrations) {
      const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, entry.path))).digest('hex');
      assert.equal(digest, entry.sha256, `Historical migration modified: ${entry.path}`);
    }
  }
  const roots = manifest.retained_entry_roots;
  assert(roots.includes('app.js') && roots.includes('server.js') && roots.includes('scripts/railway-startup-gateway.js'));
  const seen = new Set();
  const pending = [...roots];
  const retiredSource = /^(?:finance|banking|advancedBanking|premiumBanking|personal(?:Money|Debt|Asset|Net|Spending|Financial|Roadmap)|highRiskFinance|vom|erpWorkspace)/i;
  while (pending.length) {
    const relative = pending.pop();
    if (seen.has(relative)) continue;
    seen.add(relative);
    assert.equal(retiredSource.test(path.basename(relative)), false, `Retired runtime remains reachable: ${relative}`);
    const filename = path.join(root, relative);
    assert(fs.existsSync(filename), `Missing retained source: ${relative}`);
    const source = fs.readFileSync(filename, 'utf8');
    for (const match of source.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!match[1].startsWith('.')) continue;
      const candidate = path.resolve(path.dirname(filename), match[1]);
      const resolved = [candidate, candidate + '.js', candidate + '.json', path.join(candidate, 'index.js')].find((file) => fs.existsSync(file) && fs.statSync(file).isFile());
      assert(resolved, `Missing dependency ${match[1]} from ${relative}`);
      if (resolved.endsWith('.js')) pending.push(path.relative(root, resolved));
    }
  }
  const startup = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.doesNotMatch(startup, /(?:start|schedule|ensure)(?:Finance|Banking|Statement|Vom)/i);
  assert.doesNotMatch(startup, /(?:statementIngestion|financeIngestion|bankSync)/i);
  const logoHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'public/logo.png'))).digest('hex');
  assert.equal(logoHash, 'ea69c23f603a79ae6e077798e7ceea6186f139ad2433e364591b1f4054b68312', 'Original company logo must remain byte-identical');
  return seen.size;
}

async function run() {
  const count = sourceGraph();
  await routeBoundaries();
  await whatsappCrmBoundaries();
  console.log(`Application retirement tests passed: ${count} retained runtime sources, physical removal manifest, original logo, real Express 410 boundaries, retained HTML, authentication return paths and aliases. No database, email or production writes.`);
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
