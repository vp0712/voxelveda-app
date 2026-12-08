'use strict';

const { groups } = require('./automationNoticeAccess');

const phoneIdFormat = /^[1-9][0-9]{5,19}$/;
const waIdFormat = /^[1-9][0-9]{5,14}$/;
const businessUserIdFormat = /^[A-Z]{2}\.\d{1,25}$/;
const groupIdFormat = /^[A-Za-z0-9_-]{12,250}={0,2}$/;
const templateNameFormat = /^[a-z][a-z0-9_]{0,511}$/;
const languageFormat = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;
const testPhoneNumberId = '1307732495764075';
const metaThrottleCodes = new Set([4, 17, 32, 613, 130429, 131056]);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isIdentity(value) {
  return typeof value === 'string' && (waIdFormat.test(value) || businessUserIdFormat.test(value));
}

function whatsAppGroupConfiguration(env = process.env) {
  if (env.VV_OPERATIONS_AUTOMATION_ENABLED !== 'true' || env.VV_OPERATIONS_WHATSAPP_ENABLED !== 'true') return null;
  const phoneNumberId = String(env.VV_OPERATIONS_WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const graphVersion = String(env.VV_OPERATIONS_WHATSAPP_GRAPH_VERSION || '').trim();
  const token = String(env.VV_OPERATIONS_WHATSAPP_ACCESS_TOKEN || '').trim();
  if (!phoneIdFormat.test(phoneNumberId) || phoneNumberId === testPhoneNumberId || !/^v\d{1,2}\.0$/.test(graphVersion) ||
      !/^[\x21-\x7e]{20,4096}$/.test(token)) return null;

  let parsed;
  try { parsed = JSON.parse(env.VV_OPERATIONS_WHATSAPP_GROUPS); } catch { return null; }
  if (!isObject(parsed) || !Object.keys(parsed).length) return null;
  const destinations = Object.create(null);
  const groupIds = new Set();
  for (const [name, settings] of Object.entries(parsed)) {
    if (!Object.hasOwn(groups, name) || !isObject(settings) || typeof settings.id !== 'string' ||
        !groupIdFormat.test(settings.id) || groupIds.has(settings.id) || typeof settings.language !== 'string' ||
        !languageFormat.test(settings.language) || !isObject(settings.members) || !isObject(settings.templates)) return null;
    const members = new Map();
    const identities = new Set();
    const pairs = Object.entries(settings.members);
    if (!pairs.length || pairs.length > 8) return null;
    for (const [userId, identity] of pairs) {
      const id = Number(userId);
      if (!Number.isSafeInteger(id) || id < 1 || String(id) !== userId || !isIdentity(identity) || identities.has(identity)) return null;
      members.set(id, identity);
      identities.add(identity);
    }
    const types = groups[name].types;
    if (Object.keys(settings.templates).length !== types.length || !types.every(type =>
      Object.hasOwn(settings.templates, type) && typeof settings.templates[type] === 'string' &&
      templateNameFormat.test(settings.templates[type]))) return null;
    groupIds.add(settings.id);
    destinations[name] = { id: settings.id, language: settings.language, members, templates: settings.templates };
  }
  return { phoneNumberId, graphVersion, token, groups: destinations };
}

function failure(code, { ambiguous = false, retryable = false } = {}) {
  return Object.assign(new Error('WhatsApp operation could not be verified.'), { code, ambiguous, retryable });
}

async function metaRequest(config, path, fetchImpl, body) {
  const sending = body !== undefined;
  let response, data;
  try {
    response = await fetchImpl(`https://graph.facebook.com/${config.graphVersion}/${path}`, {
      method: sending ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Authorization: `Bearer ${config.token}`, ...(sending ? { 'Content-Type': 'application/json' } : {}) },
      ...(sending ? { body: JSON.stringify(body) } : {})
    });
    data = await response.json();
  } catch {
    throw failure('WHATSAPP_TRANSPORT_UNCONFIRMED', { ambiguous: sending, retryable: !sending });
  }
  if (response.ok) return data;
  const metaCode = data?.error?.code;
  const rejected = response.status >= 400 && response.status < 500 && response.status !== 408 &&
    response.status !== 409 && Number.isSafeInteger(metaCode);
  const retryable = rejected ? response.status === 429 || metaThrottleCodes.has(metaCode) : !sending;
  throw failure(rejected ? 'WHATSAPP_PROVIDER_REJECTED' : 'WHATSAPP_PROVIDER_UNCONFIRMED', {
    ambiguous: sending && !rejected, retryable
  });
}

async function checkWhatsAppGroup(config, group, eligibleUserIds, fetchImpl = fetch) {
  const target = config.groups[group];
  const userIds = new Set(eligibleUserIds);
  if (!target || target.members.size !== userIds.size || [...userIds].some(id => !target.members.has(id))) {
    throw failure('WHATSAPP_HUB_MEMBERSHIP_MISMATCH', { retryable: true });
  }
  const fields = 'participants,total_participant_count,join_approval_mode,suspended';
  const data = await metaRequest(config, `${encodeURIComponent(target.id)}?fields=${fields}`, fetchImpl);
  if (data?.id !== target.id || data.join_approval_mode !== 'approval_required' || data.suspended !== false ||
      data.total_participant_count !== target.members.size || !Array.isArray(data.participants) ||
      data.participants.length !== target.members.size) throw failure('WHATSAPP_GROUP_ACCESS_MISMATCH', { retryable: true });

  const approved = new Set(target.members.values());
  const remaining = new Set(approved);
  for (const participant of data.participants) {
    const matches = [participant?.wa_id, participant?.user_id].filter(identity => approved.has(identity));
    if (matches.length !== 1 || !remaining.delete(matches[0])) {
      throw failure('WHATSAPP_GROUP_MEMBER_MISMATCH', { retryable: true });
    }
  }
  if (remaining.size) throw failure('WHATSAPP_GROUP_MEMBER_MISMATCH', { retryable: true });
}

async function sendWhatsAppGroup(config, group, noticeType, fetchImpl = fetch) {
  const target = config.groups[group];
  if (!target || !Object.hasOwn(target.templates, noticeType)) throw failure('WHATSAPP_TEMPLATE_UNCONFIGURED');
  const data = await metaRequest(config, `${config.phoneNumberId}/messages`, fetchImpl, {
    messaging_product: 'whatsapp', recipient_type: 'group', to: target.id, type: 'template',
    template: { name: target.templates[noticeType], language: { code: target.language } }
  });
  const id = data?.messages?.[0]?.id;
  if (data?.messaging_product !== 'whatsapp' || data.messages?.length !== 1 ||
      typeof id !== 'string' || !/^wamid\.[A-Za-z0-9_\-+/=]{1,249}$/.test(id) || data.messages[0].message_status === 'paused') {
    throw failure('WHATSAPP_ACCEPTANCE_UNCONFIRMED', { ambiguous: true });
  }
  return id;
}

module.exports = { whatsAppGroupConfiguration, checkWhatsAppGroup, sendWhatsAppGroup };
