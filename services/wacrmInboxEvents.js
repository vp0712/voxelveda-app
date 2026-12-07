'use strict';
const { createHmac, timingSafeEqual } = require('node:crypto');
const { hasPermission } = require('./authorizationService');
const { customerScoped } = require('./customerRecordScope');

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const eventName = 'message.received';
const envelopeFields = ['id', 'event', 'occurred_at', 'account_id', 'data'];
const messageFields = ['conversation_id', 'contact_id', 'whatsapp_message_id', 'content_type', 'text'];
const contentTypes = new Set(['text', 'image', 'document', 'audio', 'video', 'location', 'template', 'interactive']);
const validUuid = (value) => typeof value === 'string' && uuid.test(value);

function hasExactFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function configuration(env) {
  const account = env.VV_WACRM_ACCOUNT_ID;
  const endpoint = env.VV_WACRM_WEBHOOK_ID;
  const recipient = env.VV_WACRM_RECIPIENT_ID;
  const secret = env.VV_WACRM_WEBHOOK_SECRET;
  if (env.VV_WACRM_EVENTS_ENABLED !== 'true' || !validUuid(account) || !validUuid(endpoint)
      || !/^[1-9]\d{0,9}$/.test(recipient) || Number(recipient) > 2147483647
      || typeof secret !== 'string' || !/^whsec_[A-Za-z0-9_-]{32,}$/.test(secret)) return null;
  return { account: account.toLowerCase(), endpoint: endpoint.toLowerCase(), recipient: Number(recipient), secret };
}

function noticeAccountFor(user, env = process.env) {
  const settings = configuration(env);
  if (!settings || Number(user?.id) !== settings.recipient) return null;
  if (customerScoped(user) || (Object.hasOwn(user, 'active') && Number(user.active) !== 1)
      || (Object.hasOwn(user, 'account_status') && String(user.account_status).toUpperCase() !== 'ACTIVE')) return null;
  // Only the stored role and permanent customer-edit permission may receive events.
  return hasPermission({ role: user.role, permissions: user.permissions,
    permission_boundary: user.permission_boundary }, 'EDIT_CUSTOMERS') ? settings.account : null;
}

function authenticatedBody(body, header, settings, now) {
  if (!Buffer.isBuffer(body) || typeof header !== 'string') return false;
  const match = /^t=(\d{10}),v1=([a-f0-9]{64})$/.exec(header);
  if (!match || Math.abs(Math.floor(now / 1000) - Number(match[1])) > 300) return false;
  const expected = createHmac('sha256', settings.secret).update(match[1] + '.').update(body).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
}

// Verify the transport before decoding any customer-controlled data. Preserve no message text.
async function receive(body, headers, { env = process.env, now = Date.now(), store }) {
  const settings = configuration(env);
  if (!settings) return 404;
  if (!authenticatedBody(body, headers['x-wacrm-signature'], settings, now)) return 401;
  if (headers['x-wacrm-webhook-id'] !== settings.endpoint) return 403;
  let payload;
  try { payload = JSON.parse(body.toString('utf8')); } catch { return 400; }
  if (!hasExactFields(payload, envelopeFields) || !validUuid(payload.id) ||
      typeof payload.occurred_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(payload.occurred_at) ||
      !Number.isFinite(Date.parse(payload.occurred_at))) return 400;
  if (payload.account_id !== settings.account) return 403;
  if (headers['x-wacrm-event'] !== eventName || payload.event !== eventName) return 400;
  const data = payload.data;
  if (!hasExactFields(data, messageFields) || !validUuid(data.conversation_id) || !validUuid(data.contact_id) ||
      !contentTypes.has(data.content_type) || (data.text !== null && typeof data.text !== 'string')) return 400;
  const messageId = data.whatsapp_message_id;
  if (typeof messageId !== 'string' || !/^wamid\.[!-~]{1,506}$/.test(messageId)) return 400;
  const notification = {
    userId: settings.recipient, category: 'SYSTEM', type: 'wacrm_inbound_message', linkedModule: 'WACRM', linkedRecordId: settings.account,
    title: 'New WhatsApp message', message: 'A customer message is waiting in the WhatsApp inbox.',
    dedupeKey: ['wacrm', settings.account, eventName, messageId]
  };
  return await store(settings, notification, env) ? 204 : 403;
}

async function persist(settings, notification, env, db, save) {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [[user]] = await connection.query(
      "SELECT id, role, permissions FROM users WHERE id=? AND active=1 AND deleted_at IS NULL AND UPPER(account_status)='ACTIVE' FOR UPDATE",
      [settings.recipient]);
    if (noticeAccountFor(user, env) !== settings.account) { await connection.rollback(); return false; }
    await save(connection, notification);
    await connection.commit();
    return true;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
}

module.exports = { configuration, noticeAccountFor, receive, persist };
