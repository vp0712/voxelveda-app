'use strict';
const { randomUUID } = require('node:crypto');
const { hasPermission } = require('./authorizationService');
const sources = Object.freeze({
  stock: { label: 'Stock', actionUrl: '/stock', added: 'New stock added', updated: 'Stock updated', low: 'Low stock' },
  raw_material: { label: 'Raw Materials', actionUrl: '/raw-material', added: 'New raw material added', updated: 'Raw material updated', low: 'Low raw material' },
  packaging: { label: 'Packaging', actionUrl: '/packaging', added: 'New packaging added', updated: 'Packaging updated', low: 'Low packaging' }
});
function clean(value, max) {
  const text = String(value ?? '').normalize('NFC').replace(/[\p{C}\s]+/gu, ' ').trim();
  let result = '';
  for (const character of text) {
    if (result.length + character.length > max) break;
    result += character;
  }
  return result.trim();
}

function notificationTitle(event, type, actorName) {
  const settings = sources[event.source];
  const action = type === 'inventory_item_added' ? settings.added : type === 'inventory_low_stock' ? settings.low : settings.updated;
  const actorText = clean(actorName, 180), name = clean(actorText, 48);
  const actor = name && !/[^\s@]+@[^\s@]+\.[^\s@]+/u.test(actorText) ? name : 'Staff member';
  return `${action} · ${clean(event.item, 96)} by ${actor}`;
}

function configuredOwner(env = process.env) {
  if (env.VV_INVENTORY_ALERTS_ENABLED !== 'true') return null;
  const raw = env.VV_ALERT_OWNER_USER_ID;
  return typeof raw === 'string' && /^[1-9]\d{0,9}$/.test(raw) && Number(raw) <= 2147483647 ? Number(raw) : null;
}

function stockAlertLevel(env = process.env) {
  return typeof env.VV_STOCK_BATCH_ALERT_LEVEL === 'string' && /^\d{1,9}$/.test(env.VV_STOCK_BATCH_ALERT_LEVEL) ? Number(env.VV_STOCK_BATCH_ALERT_LEVEL) : 0;
}

function canReceiveInventoryAlerts(user, env = process.env) {
  const owner = configuredOwner(env), role = String(user?.role || '').trim().toLowerCase();
  if (!owner || Number(user?.id) !== owner || !role || ['client', 'customer', 'viewer', 'view_only'].includes(role)) return false;
  // Authentication's current account projection omits these status fields.
  // When reading a stored account, require its actual live state as well.
  if (user.active !== undefined && Number(user.active) !== 1 || user.deleted_at != null ||
      ['LOCKED', 'SUSPENDED', 'DISABLED', 'TERMINATED'].includes(String(user.account_status || '').trim().toUpperCase())) return false;
  // Temporary and break-glass grants cannot subscribe an owner to inventory
  // information. Preserve any narrower request permission boundary.
  return hasPermission({ id: owner, role, permissions: user.permissions, permission_boundary: user.permission_boundary }, 'VIEW_INVENTORY');
}

function previousNumber(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function materialPrecision(value) {
  // Compare and describe the same DECIMAL(12,3) values saved by the material
  // register, including harmless floating-point noise from an accepted input.
  return value <= 999999999.999 ? Math.round(value * 1000) / 1000 : null;
}

function notificationFor(event, owner, actorName) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
  const { source, item, id, previous, unit } = event;
  let { quantity, limit } = event;
  if (!Object.hasOwn(sources, source) || !/^[1-9]\d{0,15}$/.test(String(id)) ||
      !Number.isSafeInteger(Number(id)) || Number(id) > 2147483647 ||
      !Number.isFinite(quantity) || quantity < 0 || !Number.isFinite(limit) || limit < 0) return null;
  if (source !== 'stock') {
    quantity = materialPrecision(quantity); limit = materialPrecision(limit);
    if (quantity === null || limit === null) return null;
  }
  const name = clean(item, 180);
  if (!name) return null;
  const low = quantity <= limit;
  let inputQuantity = null, crossing = false;
  if (source !== 'stock' && event.inputQuantity !== undefined) {
    const input = previousNumber(event.inputQuantity);
    inputQuantity = input === null ? null : materialPrecision(input);
    if (inputQuantity === null) return null;
  }
  if (previous != null) {
    let before = previousNumber(previous.quantity), beforeLimit = previousNumber(previous.limit);
    if (before === null || beforeLimit === null) return null;
    if (source !== 'stock') { before = materialPrecision(before); beforeLimit = materialPrecision(beforeLimit); }
    if (before === null || beforeLimit === null) return null;
    let inputChanged = false;
    if (inputQuantity !== null || source !== 'stock' && previous.inputQuantity !== undefined) {
      const inputBefore = previousNumber(previous.inputQuantity);
      const savedInputBefore = inputBefore === null ? null : materialPrecision(inputBefore);
      if (inputQuantity === null || savedInputBefore === null) return null;
      inputChanged = inputQuantity !== savedInputBefore;
    }
    crossing = low && before > beforeLimit;
    if (!crossing && quantity === before && !inputChanged) return null;
  }
  const added = previous == null;
  const settings = sources[source];
  const type = added ? 'inventory_item_added' : crossing ? 'inventory_low_stock' : 'inventory_item_updated';
  const batch = source === 'stock' ? clean(event.batchCode, 120) : '';
  const input = inputQuantity === null ? '' : ` Received: ${inputQuantity} ${clean(unit, 40) || 'units'}.`;
  return {
    userId: owner, type, category: 'PRODUCTION',
    priority: low ? 'HIGH' : 'NORMAL', title: notificationTitle(event, type, actorName),
    message: `${settings.label} | ${quantity} ${clean(unit, 40) || 'units'} available${low ? ` (alert level: ${limit})` : ''}.${input}${batch ? ` Batch: ${batch}.` : ''}`,
    linkedModule: 'INVENTORY', linkedRecordId: String(id), actionUrl: settings.actionUrl,
    // Controllers pass the committed write's audit identity, so repeated
    // attempts share an identity while a later genuine crossing is distinct.
    dedupeKey: ['vv-inventory', source, String(id), added ? 'created' : event.eventId || randomUUID()]
  };
}

async function addOwnerInventoryAlert(connection, event, env = process.env, write) {
  const owner = configuredOwner(env);
  if (!owner) return null; // No DB or network calls when disabled.
  const notice = notificationFor(event, owner);
  if (!notice) return null;
  try {
    const [[active]] = await connection.query(
      'SELECT id,role,permissions,active,account_status,deleted_at FROM users WHERE id = ? AND active = 1 AND deleted_at IS NULL LIMIT 1', [owner]);
    if (!active || !canReceiveInventoryAlerts(active, env)) return null;
    const actorId = Number(event.actorId);
    let actor = null;
    if (['number', 'string'].includes(typeof event.actorId) && /^[1-9]\d{0,9}$/.test(String(event.actorId)) &&
        Number.isSafeInteger(actorId) && actorId <= 2147483647) {
      [[actor]] = await connection.query('SELECT id,name FROM users WHERE id = ? LIMIT 1', [actorId]);
    }
    // Actor identity is the same server-selected user ID written to the audit;
    // a request/display name, username or email never becomes the snapshot.
    notice.title = notificationTitle(event, notice.type, actor?.name);
    // Called with the existing business transaction. A failed alert rolls
    // back its source, movement and audit; no transport is called here.
    const save = write || require('./notificationService').createNotification;
    return await save(connection, notice);
  } catch (error) {
    // Drivers can include interpolated SQL and private inventory values in
    // error.message/sql/sqlMessage. Controllers must receive only safe text.
    throw Object.assign(new Error('The inventory alert could not be recorded.'), {
      code: ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(error?.code) ? error.code : 'OWNER_INVENTORY_ALERT_UNAVAILABLE'
    });
  }
}

const forStock = (connection, row, id, quantity, previousQuantity, eventId, actorId, env = process.env) => {
  const limit = stockAlertLevel(env);
  return addOwnerInventoryAlert(connection, { source: 'stock', id, quantity, limit, unit: 'units',
    item: row.product_name, batchCode: row.batch_code,
    eventId, actorId, previous: previousQuantity == null ? null : { quantity: Number(previousQuantity), limit } }, env);
};

function inventoryAlertSession(req) {
  return Boolean(req?.session?.id && req.authType !== 'api_token' &&
    !req.securityContext?.impersonation && !req.securityContext?.breakGlass);
}

module.exports = { configuredOwner, canReceiveInventoryAlerts, inventoryAlertSession, stockAlertLevel, notificationFor, addOwnerInventoryAlert, forStock };
