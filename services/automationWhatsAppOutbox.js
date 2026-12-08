'use strict';

const { createHash, randomUUID } = require('node:crypto');
const pool = require('../config/db');
const { backgroundJobService } = require('./backgroundJobService');
const { groupForAutomationNotice, listAutomationRecipients } = require('./automationNoticeAccess');
const { whatsAppGroupConfiguration, checkWhatsAppGroup, sendWhatsAppGroup } = require('./automationWhatsAppProvider');

const maxAttempts = 10;
const claimSeconds = 90;
let schemaPromise;

function ensureAutomationWhatsAppSchema() {
  if (!whatsAppGroupConfiguration()) return;
  if (!schemaPromise) schemaPromise = pool.query(`CREATE TABLE IF NOT EXISTS operations_whatsapp_outbox (
    event_key CHAR(64) CHARACTER SET ascii PRIMARY KEY,
    route_key CHAR(64) CHARACTER SET ascii NOT NULL,
    group_name VARCHAR(32) NOT NULL,
    notice_type VARCHAR(80) NOT NULL,
    state VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    attempts SMALLINT UNSIGNED NOT NULL DEFAULT 0,
    next_attempt_at DATETIME(3) NOT NULL,
    expires_at DATETIME(3) NOT NULL,
    lease_token CHAR(36) CHARACTER SET ascii NULL,
    lease_expires_at DATETIME(3) NULL,
    provider_message_id VARCHAR(255) CHARACTER SET ascii NULL,
    last_error_code VARCHAR(80) NULL,
    updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    INDEX idx_operations_whatsapp_due (state,next_attempt_at),
    INDEX idx_operations_whatsapp_expiry (state,expires_at),
    INDEX idx_operations_whatsapp_lease (state,lease_expires_at)
  )`).catch(error => {
    schemaPromise = undefined;
    throw error;
  });
  return schemaPromise;
}

function digest(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function routeKey(config, group, type) {
  const { id, members, templates, language } = config.groups[group];
  return digest([config.phoneNumberId, id, [...members].sort(([left], [right]) => left - right), templates[type], language]);
}

async function queueAutomationWhatsApp(db, { group, type, eventKey, expiresAt = null }, env = process.env) {
  const config = whatsAppGroupConfiguration(env);
  if (!config?.groups[group] || groupForAutomationNotice(type) !== group) return;
  // The group gets one message per source event, independent of individual bell notifications.
  // For a quotation, the notice type is the outcome of the same underlying RFQ event.
  const key = digest([group, group === 'quotation_stock' ? null : type, eventKey]);
  await db.query(`INSERT INTO operations_whatsapp_outbox
    (event_key,route_key,group_name,notice_type,expires_at,next_attempt_at)
    VALUES (?,?,?,?,COALESCE(?,TIMESTAMPADD(HOUR,24,UTC_TIMESTAMP(3))),UTC_TIMESTAMP(3))
    ON DUPLICATE KEY UPDATE event_key=operations_whatsapp_outbox.event_key`,
  [key, routeKey(config, group, type), group, type, expiresAt]);
}

async function finish(db, row, lease, from, state, { errorCode = null, providerId = null, delay = 0 } = {}) {
  await db.query(`UPDATE operations_whatsapp_outbox SET state=?, last_error_code=?,provider_message_id=?,
    next_attempt_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)),lease_token=NULL,lease_expires_at=NULL
    WHERE event_key=? AND state=? AND lease_token=?`,
  [state, errorCode, providerId, delay, row.event_key, from, lease]);
}

function recordFailure(db, row, lease, from, error) {
  const canRetry = error.retryable ?? (from === 'CHECKING');
  const retry = canRetry && !error.ambiguous && Number(row.attempts) + 1 < maxAttempts;
  const state = error.ambiguous ? 'UNKNOWN' : retry ? 'PENDING' : 'FAILED';
  const errorCode = /^WHATSAPP_[A-Z_]+$/.test(error.code || '') ? error.code : 'WHATSAPP_CHECK_FAILED';
  const delay = retry ? Math.min(900, 30 * 2 ** Number(row.attempts)) : 0;
  console.warn(`Operations WhatsApp alert: ${state} (${errorCode}).`);
  return finish(db, row, lease, from, state, { errorCode, delay });
}

async function processAlert(db, config, env, row, fetchImpl, now) {
  const lease = randomUUID();
  const [claim] = await db.query(`UPDATE operations_whatsapp_outbox SET state='CHECKING', attempts=attempts+1,
    lease_token=?,lease_expires_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)) WHERE event_key=?
    AND state='PENDING' AND attempts=? AND attempts<?
    AND next_attempt_at<=UTC_TIMESTAMP(3) AND expires_at>UTC_TIMESTAMP(3)`,
  [lease, claimSeconds, row.event_key, row.attempts, maxAttempts]);
  if (!claim.affectedRows) return 'SKIPPED';

  const group = row.group_name;
  const type = row.notice_type;
  if (!config.groups[group] || groupForAutomationNotice(type) !== group || routeKey(config, group, type) !== row.route_key) {
    await finish(db, row, lease, 'CHECKING', 'CANCELLED', { errorCode: 'WHATSAPP_ROUTE_CHANGED' });
    return 'CANCELLED';
  }
  try {
    const recipients = await listAutomationRecipients(db, group);
    await checkWhatsAppGroup(config, group, recipients, fetchImpl);
    if (group === 'payment_reminders' && !await require('./paymentReminderAutomation').hasCurrentPaymentReminder(db, type, now, env)) {
      await finish(db, row, lease, 'CHECKING', 'CANCELLED', { errorCode: 'WHATSAPP_PAYMENT_NO_LONGER_DUE' });
      return 'CANCELLED';
    }
    const current = await listAutomationRecipients(db, group);
    if (current.length !== recipients.length || !current.every((userId, index) => userId === recipients[index])) {
      throw Object.assign(new Error('WhatsApp membership changed during delivery checks.'), {
        code: 'WHATSAPP_HUB_MEMBERSHIP_MISMATCH', retryable: true
      });
    }
  } catch (error) {
    await recordFailure(db, row, lease, 'CHECKING', error);
    return 'BLOCKED';
  }

  // Persist the intent before HTTP. A process crash can make acceptance unknown,
  // so a stale SENDING row is never eligible for another HTTP request.
  const [sending] = await db.query(`UPDATE operations_whatsapp_outbox SET state='SENDING',
    lease_expires_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)) WHERE event_key=? AND state='CHECKING' AND lease_token=?
    AND lease_expires_at>UTC_TIMESTAMP(3) AND expires_at>UTC_TIMESTAMP(3)`, [claimSeconds, row.event_key, lease]);
  if (!sending.affectedRows) return 'SKIPPED';
  let providerId;
  try {
    providerId = await sendWhatsAppGroup(config, group, type, fetchImpl);
  } catch (error) {
    await recordFailure(db, row, lease, 'SENDING', error);
    return 'BLOCKED';
  }
  await finish(db, row, lease, 'SENDING', 'ACCEPTED', { providerId });
  return 'ACCEPTED';
}

async function processAutomationWhatsApp({ db = pool, env = process.env, fetchImpl = fetch, now = new Date() } = {}) {
  const config = whatsAppGroupConfiguration(env);
  if (!config) return { processed: 0, failed: 0 };

  const [unknown] = await db.query(`UPDATE operations_whatsapp_outbox SET state='UNKNOWN',
    last_error_code='WHATSAPP_SEND_INTERRUPTED',lease_token=NULL,lease_expires_at=NULL
    WHERE state='SENDING' AND lease_expires_at<=UTC_TIMESTAMP(3) LIMIT 250`);
  await db.query(`UPDATE operations_whatsapp_outbox SET state='CANCELLED',
    last_error_code='WHATSAPP_EXPIRED',lease_token=NULL,lease_expires_at=NULL
    WHERE state IN ('PENDING','CHECKING') AND expires_at<=UTC_TIMESTAMP(3) LIMIT 250`);
  await db.query(`UPDATE operations_whatsapp_outbox
    SET state=CASE WHEN attempts>=? THEN 'FAILED' ELSE 'PENDING' END,
      last_error_code='WHATSAPP_CHECK_INTERRUPTED',lease_token=NULL,lease_expires_at=NULL
    WHERE state='CHECKING' AND lease_expires_at<=UTC_TIMESTAMP(3) LIMIT 250`, [maxAttempts]);
  const [rows] = await db.query(`SELECT event_key,route_key,group_name,notice_type,attempts FROM operations_whatsapp_outbox
    WHERE state='PENDING' AND next_attempt_at<=UTC_TIMESTAMP(3) AND expires_at>UTC_TIMESTAMP(3)
    ORDER BY next_attempt_at,event_key LIMIT 12`);
  let processed = 0;
  let failed = Number(unknown.affectedRows);
  for (const row of rows) {
    const outcome = await processAlert(db, config, env, row, fetchImpl, now);
    if (outcome !== 'SKIPPED') processed++;
    if (outcome === 'BLOCKED') failed++;
  }
  return { processed, failed };
}

const scheduler = backgroundJobService.createScheduler({ jobKey: 'operations_whatsapp_alerts',
  enabled: () => Boolean(whatsAppGroupConfiguration()), intervalMs: 30000, initialDelayMs: 1000,
  handler: async () => {
    try {
      return await processAutomationWhatsApp();
    } catch (error) {
      const code = /^ER_[A-Z0-9_]+$/.test(error?.code || '') ? error.code : 'WHATSAPP_PROCESSING_FAILED';
      throw Object.assign(new Error('Operations WhatsApp alert worker could not complete its database run.'), { code });
    }
  }
});

module.exports = { ensureAutomationWhatsAppSchema, queueAutomationWhatsApp, processAutomationWhatsApp,
  startAutomationWhatsApp: scheduler.start, stopAutomationWhatsApp: scheduler.stop };
