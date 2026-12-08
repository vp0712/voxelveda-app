'use strict';

const { ROLE_TEMPLATES } = require('../config/permissionCatalog');
const { hasPermission } = require('./authorizationService');
const { customerScoped } = require('./customerRecordScope');

const groups = Object.freeze({
  quotation_stock: {
    setting: 'automation_quotation_stock_members',
    label: 'Quotation stock',
    permissions: ['VIEW_RFQS', 'VIEW_INVENTORY'],
    types: ['automation_quotation_stock_shortage', 'automation_quotation_stock_review']
  },
  payment_reminders: {
    setting: 'automation_payment_reminders_members',
    label: 'Payment reminders',
    permissions: ['VIEW_FINANCE'],
    types: ['automation_customer_payment_due', 'automation_supplier_payment_due']
  }
});

const liveStaffState = "active=1 AND deleted_at IS NULL AND UPPER(COALESCE(NULLIF(TRIM(account_status),''),'ACTIVE'))='ACTIVE'";
const staffFields = 'id, name, email, role, permissions';

function groupForAutomationNotice(type) {
  const clean = String(type || '').trim().toLowerCase();
  return Object.keys(groups).find(group => groups[group].types.includes(clean)) || null;
}

function permanentAuthority(user) {
  return { role: user?.role, permissions: user?.permissions, permission_boundary: user?.permission_boundary };
}

function canReceiveAutomationNotice(user, group) {
  const role = String(user?.role || '').trim().toLowerCase();
  if (!Object.hasOwn(groups, group) || !Object.hasOwn(ROLE_TEMPLATES, role) || customerScoped(user) ||
      (user.active !== undefined && Number(user.active) !== 1) || user.deleted_at != null ||
      (user.account_status && String(user.account_status).trim().toUpperCase() !== 'ACTIVE')) return false;
  return groups[group].permissions.every(permission => hasPermission(permanentAuthority(user), permission));
}

function noticeSession(req) {
  return Boolean(req?.session?.id && req.authType !== 'api_token' &&
    !req.securityContext?.impersonation && !req.securityContext?.breakGlass);
}

function canManageAutomationGroups(req) {
  return noticeSession(req) && !customerScoped(req.user) &&
    ['MANAGE_USERS', 'MANAGE_ROLES'].every(permission => hasPermission(permanentAuthority(req.user), permission));
}

function memberIds(value) {
  if (!Array.isArray(value) || value.some(id => !Number.isSafeInteger(id) || id < 1)) return null;
  return [...new Set(value)].sort((a, b) => a - b);
}

function storedMemberIds(value) {
  try { return memberIds(JSON.parse(value)) || []; } catch { return []; }
}

function membershipPredicate(userId, group) {
  return {
    sql: `EXISTS (SELECT 1 FROM app_settings ag WHERE ag.setting_key=?
      AND JSON_TYPE(CASE WHEN JSON_VALID(ag.setting_value) THEN ag.setting_value ELSE '[]' END)='ARRAY'
      AND JSON_CONTAINS(CASE WHEN JSON_VALID(ag.setting_value) THEN ag.setting_value ELSE '[]' END,CAST(? AS CHAR))=1)`,
    params: [groups[group].setting, String(userId)]
  };
}

function automationNoticeVisibility(user, alias = 'notifications', allowAutomation = true) {
  if (!/^[a-z_]+$/i.test(alias)) throw new Error('Invalid automation notice query alias');
  const type = `LOWER(TRIM(COALESCE(${alias}.type,'')))`;
  const parts = [], params = [];
  for (const [group, config] of Object.entries(groups)) {
    const visible = allowAutomation && canReceiveAutomationNotice(user, group);
    const membership = visible ? membershipPredicate(Number(user.id), group) : null;
    parts.push(`(${type} NOT IN (${config.types.map(value => `'${value}'`).join(',')})${membership ? ` OR ${membership.sql}` : ''})`);
    if (membership) params.push(...membership.params);
  }
  return { sql: parts.join(' AND '), params };
}

async function hasAutomationMembership(db, user, group) {
  if (!canReceiveAutomationNotice(user, group) || !Number.isSafeInteger(Number(user.id)) || Number(user.id) < 1) return false;
  const membership = membershipPredicate(Number(user.id), group);
  const [[result]] = await db.query(`SELECT ${membership.sql} AS is_member`, membership.params);
  return Number(result?.is_member) === 1;
}

async function automationViews(db, user, allowAutomation = true) {
  const views = { quotation_stock: false, payment_reminders: false };
  const eligible = Object.keys(views).filter(group => allowAutomation && canReceiveAutomationNotice(user, group));
  if (!eligible.length) return views;
  const [settings] = await db.query('SELECT setting_key,setting_value FROM app_settings WHERE setting_key IN (?)',
    [eligible.map(group => groups[group].setting)]);
  for (const group of eligible) {
    const setting = settings.find(row => row.setting_key === groups[group].setting);
    views[group] = storedMemberIds(setting?.setting_value).includes(Number(user.id));
  }
  return views;
}

async function listAutomationRecipients(db, group) {
  if (!Object.hasOwn(groups, group)) return [];
  const [[setting]] = await db.query('SELECT setting_value FROM app_settings WHERE setting_key=?', [groups[group].setting]);
  const ids = storedMemberIds(setting?.setting_value);
  if (!ids.length) return [];
  const [staff] = await db.query(`SELECT id, role, permissions FROM users WHERE id IN (?) AND ${liveStaffState} ORDER BY id`, [ids]);
  return staff.filter(user => canReceiveAutomationNotice(user, group)).map(user => Number(user.id));
}

async function seedInitialAutomationRecipients(db, env = process.env) {
  const email = String(env.VV_OPERATIONS_AUTOMATION_INITIAL_USER_EMAIL || '').trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return [];
  const [matches] = await db.query(`SELECT ${staffFields} FROM users WHERE LOWER(TRIM(email))=? AND ${liveStaffState} LIMIT 2`, [email]);
  if (matches.length !== 1) return [];
  const seeded = [];
  for (const [group, config] of Object.entries(groups)) {
    if (!canReceiveAutomationNotice(matches[0], group)) continue;
    const [result] = await db.query(`INSERT INTO app_settings (setting_key,setting_value)
      SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE setting_key=?)
      ON DUPLICATE KEY UPDATE setting_value=app_settings.setting_value`,
    [config.setting, JSON.stringify([Number(matches[0].id)]), config.setting]);
    if (Number(result.affectedRows) === 1) seeded.push(group);
  }
  return seeded;
}

module.exports = { groups, liveStaffState, staffFields, groupForAutomationNotice, canReceiveAutomationNotice,
  canManageAutomationGroups, noticeSession, memberIds, storedMemberIds, membershipPredicate,
  automationNoticeVisibility, automationViews, hasAutomationMembership, listAutomationRecipients, seedInitialAutomationRecipients };
