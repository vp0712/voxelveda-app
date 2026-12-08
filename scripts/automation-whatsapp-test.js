'use strict';

const assert = require('node:assert/strict');
const { whatsAppGroupConfiguration, checkWhatsAppGroup, sendWhatsAppGroup } = require('../services/automationWhatsAppProvider');

const stock = 'quotation_stock';
const payment = 'payment_reminders';
const stockShortage = 'automation_quotation_stock_shortage';
const stockReview = 'automation_quotation_stock_review';
const customerDue = 'automation_customer_payment_due';
const supplierDue = 'automation_supplier_payment_due';
const testToken = 'synthetic-test-token-for-meta-fixtures';
const testPhoneId = '990000000000001';
const providerDetail = 'Sensitive mock provider detail';
const groups = {
  [stock]: {
    id: 'fixture-stock-group', language: 'en_AU', members: { 7: '15550001111', 11: 'AU.100000002' },
    templates: { [stockShortage]: 'stock_shortage', [stockReview]: 'stock_review' }
  },
  [payment]: {
    id: 'fixture-payment-group', language: 'en', members: { 23: '15550002222' },
    templates: { [customerDue]: 'customer_due', [supplierDue]: 'supplier_due' }
  }
};
const env = {
  VV_OPERATIONS_AUTOMATION_ENABLED: 'true',
  VV_OPERATIONS_WHATSAPP_ENABLED: 'true',
  VV_OPERATIONS_WHATSAPP_PHONE_NUMBER_ID: testPhoneId,
  VV_OPERATIONS_WHATSAPP_GRAPH_VERSION: 'v24.0',
  VV_OPERATIONS_WHATSAPP_ACCESS_TOKEN: testToken,
  VV_OPERATIONS_WHATSAPP_GROUPS: JSON.stringify(groups)
};

function success(body) {
  return { ok: true, status: 200, async json() { return body; } };
}

function badResponse(status, code) {
  return async () => ({ ok: false, status, async json() { return { error: { code, message: providerDetail } }; } });
}

function assertFailure(promise, code, { retryable = false, ambiguous = false } = {}) {
  return assert.rejects(promise, error => {
    assert.equal(error.code, code);
    assert.equal(error.retryable, retryable);
    assert.equal(error.ambiguous, ambiguous);
    assert.equal(error.message, 'WhatsApp operation could not be verified.');
    assert.ok(!JSON.stringify(error).includes(testToken));
    assert.ok(!JSON.stringify(error).includes(providerDetail));
    return true;
  });
}

function configurationTests() {
  for (const key of ['VV_OPERATIONS_AUTOMATION_ENABLED', 'VV_OPERATIONS_WHATSAPP_ENABLED']) {
    for (const value of [undefined, 'false', 'TRUE', '1']) {
      assert.equal(whatsAppGroupConfiguration({ ...env, [key]: value }), null);
    }
  }
  for (const invalid of [
    { VV_OPERATIONS_WHATSAPP_PHONE_NUMBER_ID: '1307732495764075' },
    { VV_OPERATIONS_WHATSAPP_PHONE_NUMBER_ID: '+15550001111' },
    { VV_OPERATIONS_WHATSAPP_GRAPH_VERSION: 'v24.0/other-target' },
    { VV_OPERATIONS_WHATSAPP_ACCESS_TOKEN: 'short-secret' },
    { VV_OPERATIONS_WHATSAPP_GROUPS: '{bad JSON' }
  ]) assert.equal(whatsAppGroupConfiguration({ ...env, ...invalid }), null);

  for (const badGroups of [
    { unknown: groups[stock] },
    { ...groups, [payment]: { ...groups[payment], id: groups[stock].id } },
    { [stock]: { ...groups[stock], members: { 7: '15550001111', 11: '15550001111' } } },
    { [stock]: { ...groups[stock], members: { '07': '15550001111' } } },
    { [stock]: { ...groups[stock], members: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [i + 1, `155500001${i}`])) } },
    { [stock]: { ...groups[stock], templates: { [stockShortage]: 'stock_shortage', [customerDue]: 'customer_due' } } },
    { [payment]: { ...groups[payment], templates: { ...groups[payment].templates, [supplierDue]: 'variable {{1}}' } } }
  ]) assert.equal(whatsAppGroupConfiguration({ ...env, VV_OPERATIONS_WHATSAPP_GROUPS: JSON.stringify(badGroups) }), null);

  const single = whatsAppGroupConfiguration({ ...env, VV_OPERATIONS_WHATSAPP_GROUPS: JSON.stringify({ [payment]: groups[payment] }) });
  assert.deepEqual(Object.keys(single.groups), [payment]);
  const configured = whatsAppGroupConfiguration(env);
  assert.deepEqual(Object.keys(configured.groups), [stock, payment]);
  assert.deepEqual([...configured.groups[stock].members], [[7, '15550001111'], [11, 'AU.100000002']]);
  assert.deepEqual([...configured.groups[payment].members], [[23, '15550002222']]);
  return configured;
}

function groupMetadata(group, changes = {}) {
  const participants = group === stock
    ? [{ user_id: 'AU.100000002' }, { wa_id: '15550001111', user_id: 'AU.999999999' }]
    : [{ wa_id: '15550002222' }];
  return { id: groups[group].id, join_approval_mode: 'approval_required', suspended: false,
    total_participant_count: participants.length, participants, ...changes };
}

async function membershipTests(config) {
  let calls = 0;
  function fetchGroup(group, changes) {
    return async (url, options) => {
      calls++;
      const target = new URL(url);
      assert.equal(target.origin, 'https://graph.facebook.com');
      assert.equal(target.pathname, `/v24.0/${groups[group].id}`);
      assert.deepEqual([...target.searchParams], [['fields', 'participants,total_participant_count,join_approval_mode,suspended']]);
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      assert.deepEqual(options.headers, { Authorization: `Bearer ${testToken}` });
      assert.equal(options.body, undefined);
      return success(groupMetadata(group, changes));
    };
  }
  for (const members of [[7], [7, 11, 23], [7, 23], [23]]) {
    await assertFailure(checkWhatsAppGroup(config, stock, members, fetchGroup(stock)),
      'WHATSAPP_HUB_MEMBERSHIP_MISMATCH', { retryable: true });
  }
  assert.equal(calls, 0);
  await checkWhatsAppGroup(config, stock, [11, 7], fetchGroup(stock));
  await checkWhatsAppGroup(config, payment, [23], fetchGroup(payment));
  for (const changes of [
    { id: groups[payment].id }, { join_approval_mode: 'auto_approve' }, { suspended: true },
    { suspended: undefined }, { total_participant_count: 3 }, { participants: [{ wa_id: '15550001111' }] }
  ]) await assertFailure(checkWhatsAppGroup(config, stock, [7, 11], fetchGroup(stock, changes)),
    'WHATSAPP_GROUP_ACCESS_MISMATCH', { retryable: true });
  for (const participants of [
    [{ wa_id: '15550001111' }, { wa_id: '15550007777' }],
    [{ wa_id: '15550001111' }, { wa_id: '15550001111' }],
    [{ wa_id: '15550001111', user_id: 'AU.100000002' }, {}],
    [{ wa_id: '15550001111' }, { wa_id: '15550001111', user_id: 'AU.100000002' }]
  ]) await assertFailure(checkWhatsAppGroup(config, stock, [7, 11], fetchGroup(stock, { participants })),
    'WHATSAPP_GROUP_MEMBER_MISMATCH', { retryable: true });

  await assertFailure(checkWhatsAppGroup(config, stock, [7, 11], badResponse(503, 2)),
    'WHATSAPP_PROVIDER_UNCONFIRMED', { retryable: true });
}

async function sendTests(config) {
  function noRequest() { assert.fail('An unconfigured notice must not attempt delivery'); }
  await assertFailure(sendWhatsAppGroup(config, stock, customerDue, noRequest), 'WHATSAPP_TEMPLATE_UNCONFIGURED');
  await assertFailure(sendWhatsAppGroup(config, payment, stockShortage, noRequest), 'WHATSAPP_TEMPLATE_UNCONFIGURED');
  await assertFailure(sendWhatsAppGroup(config, 'another_group', customerDue, noRequest), 'WHATSAPP_TEMPLATE_UNCONFIGURED');

  for (const [group, noticeType, template] of [
    [stock, stockShortage, 'stock_shortage'], [stock, stockReview, 'stock_review'],
    [payment, customerDue, 'customer_due'], [payment, supplierDue, 'supplier_due']
  ]) {
    const messageId = 'wamid.syntheticAcceptance';
    const accepted = await sendWhatsAppGroup(config, group, noticeType, async (url, options) => {
      assert.equal(url, `https://graph.facebook.com/v24.0/${testPhoneId}/messages`);
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      assert.deepEqual(options.headers, { Authorization: `Bearer ${testToken}`, 'Content-Type': 'application/json' });
      assert.deepEqual(JSON.parse(options.body), { messaging_product: 'whatsapp', recipient_type: 'group',
        to: groups[group].id, type: 'template', template: { name: template, language: { code: groups[group].language } } });
      return success({ messaging_product: 'whatsapp', messages: [{ id: messageId, message_status: 'accepted' }] });
    });
    assert.equal(accepted, messageId);
  }

  const send = fetchImpl => sendWhatsAppGroup(config, stock, stockShortage, fetchImpl);
  for (const [status, code] of [[429, 4], [400, 131056]]) {
    await assertFailure(send(badResponse(status, code)), 'WHATSAPP_PROVIDER_REJECTED', { retryable: true });
  }
  await assertFailure(send(badResponse(401, 190)), 'WHATSAPP_PROVIDER_REJECTED');
  for (const status of [408, 409, 503]) {
    await assertFailure(send(badResponse(status, 2)), 'WHATSAPP_PROVIDER_UNCONFIRMED', { ambiguous: true });
  }
  const connectionFailure = async () => { throw new Error(`${providerDetail} ${testToken}`); };
  await assertFailure(send(connectionFailure), 'WHATSAPP_TRANSPORT_UNCONFIRMED', { ambiguous: true });
  await assertFailure(send(async () => ({ ok: true, status: 200, json: connectionFailure })),
    'WHATSAPP_TRANSPORT_UNCONFIRMED', { ambiguous: true });
  for (const messages of [[], [{ id: 'not-a-message-id' }], [{ id: 'wamid.synthetic', message_status: 'paused' }],
    [{ id: 'wamid.synthetic' }, { id: 'wamid.duplicate' }]]) {
    await assertFailure(send(async () => success({ messaging_product: 'whatsapp', messages })),
      'WHATSAPP_ACCEPTANCE_UNCONFIRMED', { ambiguous: true });
  }
}

async function run() {
  const config = configurationTests();
  await membershipTests(config);
  await sendTests(config);
  console.log('WhatsApp group provider passed: disabled guards, exact membership, stock and payment templates, and safe delivery failures.');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
