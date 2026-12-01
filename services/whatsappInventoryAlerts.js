'use strict';

const { createHash, randomUUID } = require('node:crypto');
const labels = Object.freeze({ 'operations-hub': 'Voxel Veda Operations Hub' });
const tidy = (value, max) => String(value ?? '').replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, max);
function configuration(env = process.env) {
  if (env.WHATSAPP_INVENTORY_ENABLED !== 'true') return null;
  const { WHATSAPP_PHONE_NUMBER_ID: sender, WHATSAPP_INVENTORY_RECIPIENT: to, WHATSAPP_ACCESS_TOKEN: token,
    WHATSAPP_GRAPH_VERSION: version, WHATSAPP_INVENTORY_TEMPLATE: template, WHATSAPP_TEMPLATE_LANGUAGE: language = 'en_AU' } = env;
  if (!/^\d{5,30}$/.test(sender || '') || !/^\+[1-9]\d{7,14}$/.test(to || '') || !token ||
      !/^v\d+\.\d+$/.test(version || '') || !/^[a-z0-9_]{1,128}$/.test(template || '') ||
      !/^[a-z]{2}(_[A-Z]{2})?$/.test(language)) return null;
  return { sender, to: to.slice(1), token, version, template, language,
    binding: createHash('sha256').update(JSON.stringify([sender,to,template,language])).digest('hex') };
}
function stockThreshold(env = process.env) {
  const raw = env.WHATSAPP_STOCK_BATCH_ALERT_LEVEL;
  return /^\d{1,9}$/.test(raw || '') ? Number(raw) : 0;
}

async function ensureSchema(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS whatsapp_inventory_outbox (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    recipient_binding CHAR(64) NOT NULL,
    source_key VARCHAR(48) NOT NULL,
    event_kind VARCHAR(16) NOT NULL,
    item_label VARCHAR(180) NOT NULL,
    event_detail VARCHAR(160) NOT NULL,
    created_at DATETIME(3) NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'queued',
    claim_id CHAR(36) NULL, claim_at DATETIME(3) NULL,
    provider_id VARCHAR(255) NULL,
    outcome_code VARCHAR(32) NULL,
    KEY whatsapp_inventory_queue (status, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

// Call in the same transaction as the authenticated inventory write. No outbound
// request here and no startup scan. Only new items or entry into a low state.
async function queueInventoryChange(db, event, env = process.env) {
  const cfg = configuration(env);
  if (!cfg || !Object.hasOwn(labels, event.source)) return 0;
  const { source, item, unit, quantity, limit, previous = null } = event;
  if (!Number.isFinite(quantity) || quantity < 0 || !Number.isFinite(limit) || limit < 0) return 0;
  const name = tidy(item, 180);
  const unitLabel = tidy(unit, 40) || 'units';
  if (!name) return 0;
  const isLow = quantity <= limit;
  const wasLow = previous && Number(previous.quantity) <= Number(previous.limit);
  if (previous && (!isLow || wasLow)) return 0;
  const kind = previous ? 'low_stock' : 'item_added';
  const detail = `${quantity} ${unitLabel} available${isLow ? ` (low stock: alert level ${limit})` : ''}`;
  await db.query(`INSERT INTO whatsapp_inventory_outbox
    (recipient_binding,source_key,event_kind,item_label,event_detail,created_at) VALUES (?,?,?,?,?,UTC_TIMESTAMP(3))`,
  [cfg.binding, source, kind, name, detail]);
  return 1;
}

async function sendTemplate(row, cfg, fetchImpl = globalThis.fetch) {
  const label = labels[row.source_key];
  if (!label || !['item_added', 'low_stock'].includes(row.event_kind)) return { status: 'failed', code: 'INVALID_EVENT' };
  try {
    const response = await fetchImpl(`https://graph.facebook.com/${cfg.version}/${cfg.sender}/messages`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: cfg.to,
        type: 'template', template: { name: cfg.template, language: { code: cfg.language },
          components: [{ type: 'body', parameters: [label, row.event_kind === 'low_stock' ? 'Low stock' : 'New item added',
            row.item_label, row.event_detail].map(text => ({ type: 'text', text })) }] } })
    });
    const result = await response.json();
    if (!response.ok) return { status: response.status >= 500 ? 'uncertain' : 'failed',
      code: /^\d{1,12}$/.test(String(result?.error?.code)) ? `META_${result.error.code}` : `HTTP_${response.status}` };
    const id = result?.messages?.[0]?.id;
    return typeof id === 'string' && id.startsWith('wamid.') && id.length <= 255 ?
      { status: 'accepted', code: 'META_ACCEPTED', id } : { status: 'uncertain', code: 'MISSING_PROVIDER_ID' };
  } catch {
    return { status: 'uncertain', code: 'NO_PROVIDER_RESULT' };
  }
}

async function dispatch(db, env = process.env, send = sendTemplate) {
  const cfg = configuration(env);
  if (!cfg) return 0;
  await db.query(`UPDATE whatsapp_inventory_outbox SET status='uncertain',outcome_code='CLAIM_EXPIRED'
    WHERE status='sending' AND claim_at < UTC_TIMESTAMP(3)-INTERVAL 5 MINUTE LIMIT 100`);
  await db.query(`UPDATE whatsapp_inventory_outbox SET status='skipped',outcome_code='STALE_OR_RECONFIGURED'
    WHERE status='queued' AND (created_at < UTC_TIMESTAMP(3)-INTERVAL 1 HOUR OR recipient_binding<>?) LIMIT 100`, [cfg.binding]);
  const [rows] = await db.query(`SELECT id,source_key,event_kind,item_label,event_detail FROM whatsapp_inventory_outbox
    WHERE status='queued' AND recipient_binding=? AND created_at >= UTC_TIMESTAMP(3)-INTERVAL 1 HOUR ORDER BY id LIMIT 10`, [cfg.binding]);
  let count = 0;
  for (const row of rows) {
    const claim = randomUUID();
    const [result] = await db.query(`UPDATE whatsapp_inventory_outbox SET status='sending',claim_id=?,claim_at=UTC_TIMESTAMP(3)
      WHERE id=? AND recipient_binding=? AND status='queued' AND created_at >= UTC_TIMESTAMP(3)-INTERVAL 1 HOUR`, [claim,row.id,cfg.binding]);
    if (!result.affectedRows) continue;
    const outcome = await send(row,cfg);
    await db.query(`UPDATE whatsapp_inventory_outbox SET status=?,outcome_code=?,provider_id=?
      WHERE id=? AND claim_id=? AND status='sending'`, [outcome.status,outcome.code,outcome.id || null,row.id,claim]);
    count++;
  }
  return count;
}

let timer, inflight;
async function start(db) {
  if (timer || !configuration()) return false;
  await ensureSchema(db);
  timer = setInterval(() => {
    if (!inflight) inflight = dispatch(db).catch(() => console.warn('WhatsApp inventory outbox unavailable.'))
      .finally(() => { inflight = null; });
  }, 15000);
  timer.unref();
  return true;
}
async function stop() { clearInterval(timer); timer = null; await inflight; }
module.exports = { configuration, stockThreshold, ensureSchema, queueInventoryChange, sendTemplate, dispatch, start, stop };
