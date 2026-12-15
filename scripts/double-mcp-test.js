'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createHash, randomBytes } = require('node:crypto');
const express = require('express');
const { RateLimitService, setRateLimitServiceForTests } = require('../services/rateLimitService');
const { services, applyDraft } = require('../public/rfqDraft');
const { absolute } = require('../config/urls');
const connector = require('../services/doubleConnector');

const path = '/api/integrations/double/mcp';
const token = randomBytes(32).toString('hex');
const digest = createHash('sha256').update(token).digest('hex');
const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const request = (method, params = {}) => ({ jsonrpc: '2.0', id: 0, method, params });
const call = (name, args) => request('tools/call', { name, arguments: args });
const draft = args => call('voxel_quote_link', args);

async function test() {
  // Standalone process, local memory only. Never use a configured Redis or application token.
  setRateLimitServiceForTests(new RateLimitService({ env: { RATE_LIMIT_STORE: 'memory' } }));
  delete process.env.VV_DOUBLE_MCP_SIGNING_KEY;
  delete process.env.VV_DOUBLE_MCP_ENABLED;
  delete process.env.VV_DOUBLE_MCP_TOKEN_SHA256;
  const app = express();
  app.all(path, ...require('../routes/doubleMcp'));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const endpoint = 'http://127.0.0.1:' + server.address().port + path;
    const send = (body, extra = {}, suffix = '') => fetch(endpoint + suffix, {
      method: 'POST', headers: { ...headers, ...extra },
      body: typeof body === 'string' ? body : JSON.stringify(body)
    });
    async function result(body) {
      const response = await send(body);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const envelope = await response.json();
      assert.equal(envelope.id, 0);
      assert.equal(envelope.jsonrpc, '2.0');
      return envelope;
    }

    const list = request('tools/list');
    assert.equal((await send(list)).status, 404);
    process.env.VV_DOUBLE_MCP_ENABLED = 'true';
    process.env.VV_DOUBLE_MCP_TOKEN_SHA256 = 'invalid';
    assert.equal((await send(list)).status, 404);
    process.env.VV_DOUBLE_MCP_TOKEN_SHA256 = digest;
    assert.equal((await send(list, { Authorization: '' })).status, 401);
    assert.equal((await send(list, { Authorization: 'Bearer ' + randomBytes(32).toString('hex') })).status, 401);
    assert.equal((await send(list, { Cookie: 'session=test' })).status, 403);
    assert.equal((await send(list, { Origin: 'https://example.invalid' })).status, 403);
    assert.equal((await send(list, {}, '?token=not-allowed')).status, 403);
    assert.equal((await fetch(endpoint, { headers })).status, 405);
    assert.equal((await send(list, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await send(list, { 'MCP-Protocol-Version': 'unknown' })).status, 400);
    assert.equal((await send('{')).status, 400);
    assert.equal((await send('[' + ' '.repeat(8192) + ']')).status, 413);
    assert.equal((await send([list])).status, 400);
    const init = await result(request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' }
    }));
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal((await send({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    assert.deepEqual((await result(request('ping'))).result, {});
    const { tools } = (await result(list)).result;
    assert.deepEqual(tools.map(t => t.name), ['voxel_services', 'voxel_quote_link']);
    assert(tools.every(t => t.annotations.readOnlyHint && t.inputSchema.additionalProperties === false));
    assert.deepEqual((await result(call('voxel_services', {}))).result.structuredContent.services, services);
    assert.equal((await result(request('resources/list'))).error.code, -32601);
    assert.equal((await result(call('get_invoice', {}))).error.code, -32602);
    assert.equal((await result(call('voxel_services', { extra: 'disallowed' }))).error.code, -32602);

    for (const args of [{}, { service: 'constructor' }, { service: 'printing', email: 'contact@example.invalid' },
      ...[null, '3', 0, -2, 1.5, 1000001].map(quantity => ({ service: 'cad', quantity }))]) {
      const bad = (await result(draft(args))).result;
      assert.equal(bad.isError, true);
      assert(!JSON.stringify(bad).includes('contact@example.invalid'));
    }

    function form() {
      const fields = { customerApplication: { value: '' }, customerQuantity: { value: '' },
        customerStatus: {}, privacyAccepted: { checked: false } };
      return { fields, getElementById: key => fields[key] };
    }
    for (const [service, label] of Object.entries(services)) {
      const data = (await result(draft({ service, quantity: 5 }))).result.structuredContent;
      assert.equal(data.url, absolute('/request-quote') + '#vv-rfq=' + service + '&qty=5');
      assert.equal(data.status, 'draft');
      const doc = form();
      assert(applyDraft(doc, new URL(data.url)));
      assert.equal(doc.fields.customerApplication.value, label);
      assert.equal(doc.fields.customerQuantity.value, '5');
      assert.equal(doc.fields.privacyAccepted.checked, false);
      doc.fields.customerApplication.value = 'Customer edit';
      assert.equal(applyDraft(doc, new URL(data.url)), false);
      assert.equal(doc.fields.customerApplication.value, 'Customer edit');
    }
    const simple = (await result(draft({ service: 'scanning' }))).result.structuredContent;
    assert.equal(new URL(simple.url).hash, '#vv-rfq=scanning');
    const simpleDoc = form();
    assert(applyDraft(simpleDoc, new URL(simple.url)));
    assert.equal(simpleDoc.fields.customerQuantity.value, '');
    assert.match(simpleDoc.fields.customerStatus.textContent, /blank for 1/);
    for (const hash of ['', '#vv-rfq=unknown', '#vv-rfq=cad&qty=1000001', '#vv-rfq=cad&qty=4&qty=3',
      '#vv-rfq=cad&privacyAccepted=1', '#vv-rfq=cad&email=test', '#vv-rfq=__proto__']) {
      const doc = form();
      assert.equal(applyDraft(doc, { hash }), false);
      assert.equal(doc.fields.customerApplication.value, '');
      assert.equal(doc.fields.privacyAccepted.checked, false);
    }
    const admin = {
      user: { id: 7, role: 'super_admin' },
      session: { id: 11, assuranceLevel: 3, stepUpVerifiedAt: new Date().toISOString() }
    };
    const response = () => ({
      code: 200, set(name, value) { this[name] = value; return this; },
      status(code) { this.code = code; return this; },
      json(body) { this.body = body; return this; }
    });
    for (const overrides of [
      { authType: 'api_token' }, { session: null }, { securityContext: { impersonation: true } },
      { securityContext: { breakGlass: true } }, { user: { id: 8, role: 'staff', permissions: ['MANAGE_USERS', 'MANAGE_ROLES'] } },
      { user: { id: 9, role: 'admin', permission_boundary: ['MANAGE_USERS'] } }
    ]) {
      const denied = response();
      connector.requireAdministrator({ ...admin, ...overrides }, denied, () => assert.fail('unexpected access'));
      assert.equal(denied.code, 403);
    }
    let allowed = false;
    const details = response();
    connector.requireAdministrator(admin, details, () => { allowed = true; });
    assert(allowed);
    assert.equal(details['Cache-Control'], 'private, no-store');
    connector.status(admin, details);
    assert(details.body.lastToolCallAt);
    assert.equal(details.body.canCopyToken, false);
    assert.equal(details.body.token, undefined);
    const key = randomBytes(32).toString('hex');
    process.env.VV_DOUBLE_MCP_SIGNING_KEY = key;
    assert.equal((await send(list)).status, 404, 'conflicting credential sources fail closed');
    delete process.env.VV_DOUBLE_MCP_TOKEN_SHA256;
    const audits = [];
    const issue = connector.copyToken(async entry => audits.push(entry));
    const delegated = { ...admin, user: { id: 9, role: 'admin', temporary_permissions: ['MANAGE_API_TOKENS'] } };
    connector.status(delegated, details);
    assert.equal(details.body.canCopyToken, false);
    connector.status(admin, details);
    assert.equal(details.body.canCopyToken, true);
    for (const deniedReq of [delegated, { ...admin, headers: { origin: 'https://example.invalid' } },
      { ...admin, headers: { 'sec-fetch-site': 'same-site' } }]) {
      const denied = response();
      await issue(deniedReq, denied);
      assert.equal(denied.code, 403);
      assert.equal(denied.body.token, undefined);
    }
    const stale = response();
    await issue({ ...admin, session: { id: 11, assuranceLevel: 2 } }, stale);
    assert.equal(stale.code, 403);
    assert.equal(audits.length, 0);
    const failure = response();
    await connector.copyToken(async () => { throw new Error('audit unavailable'); })(admin, failure);
    assert.equal(failure.code, 503);
    assert.equal(failure.body.token, undefined);
    const output = response();
    await issue(admin, output);
    const issued = output.body.token;
    assert.equal(issued.length, 64);
    assert.notEqual(issued, key);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].actorId, 7);
    assert(!JSON.stringify(audits).includes(issued));
    assert.equal((await send(list, { Authorization: 'Bearer ' + issued })).status, 200);
    assert.equal((await send(list, { Authorization: 'Bearer ' + key })).status, 401);
    process.env.VV_DOUBLE_MCP_SIGNING_KEY = randomBytes(32).toString('hex');
    assert.equal((await send(list, { Authorization: 'Bearer ' + issued })).status, 401);
    delete process.env.VV_DOUBLE_MCP_SIGNING_KEY;
    process.env.VV_DOUBLE_MCP_TOKEN_SHA256 = digest;

    // Exercise the dedicated limiter without hitting any production services.
    let status = 200;
    for (let i = 0; i < 61 && status === 200; i++) status = (await send(list)).status;
    assert.equal(status, 429);
    console.log('Double MCP authorization, protocol, read-only tool and RFQ form checks passed.');
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

test().catch(error => { console.error(error); process.exitCode = 1; });
