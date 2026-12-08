'use strict';

const pool = require('../config/db');
const { logAudit } = require('../services/auditService');
const { groups, liveStaffState, staffFields, memberIds, storedMemberIds,
  canManageAutomationGroups, canReceiveAutomationNotice } = require('../services/automationNoticeAccess');
const secureLogger = require('../utils/secureLogger');

function requireGroupManager(req, res, next) {
  res.set('Cache-Control', 'no-store');
  if (!canManageAutomationGroups(req)) return res.status(403).json({ message: 'Only authorised administrators can manage alert groups.' });
  return next();
}

async function list(req, res) {
  try {
    const [[settings], [staff]] = await Promise.all([
      pool.query('SELECT setting_key,setting_value FROM app_settings WHERE setting_key IN (?)',
        [Object.values(groups).map(group => group.setting)]),
      pool.query(`SELECT ${staffFields} FROM users WHERE ${liveStaffState} ORDER BY name,id`)
    ]);
    return res.json({ groups: Object.entries(groups).map(([key, group]) => ({
      key,
      label: group.label,
      member_ids: storedMemberIds(settings.find(row => row.setting_key === group.setting)?.setting_value),
      eligible_staff: staff.filter(user => canReceiveAutomationNotice(user, key))
        .map(({ id, name, email }) => ({ id: Number(id), name, email }))
    })) });
  } catch (error) {
    secureLogger.error('AUTOMATION_GROUPS_READ_FAILED', { requestId: req.requestId, error });
    return res.status(500).json({ message: 'Alert groups could not be loaded. Retry.' });
  }
}

async function update(req, res) {
  const key = req.params.group;
  const ids = memberIds(req.body.member_ids), expected = memberIds(req.body.expected_member_ids);
  const reason = typeof req.body.reason === 'string' && req.body.reason.trim();
  if (!Object.hasOwn(groups, key)) return res.status(404).json({ message: 'Alert group not found.' });
  if (!ids || !expected || !reason || reason.length > 500) {
    return res.status(400).json({ message: 'Select valid staff members and enter an access-change reason of up to 500 characters.' });
  }

  let connection;
  try {
    const { setting } = groups[key];
    connection = await pool.getConnection();
    await connection.beginTransaction();
    // Serialize the first update even if a group has never been configured.
    await connection.query(`INSERT INTO app_settings (setting_key,setting_value) VALUES (?, NULL)
      ON DUPLICATE KEY UPDATE setting_key=setting_key`, [setting]);
    const [[before]] = await connection.query('SELECT setting_value FROM app_settings WHERE setting_key=? FOR UPDATE', [setting]);
    const previous = storedMemberIds(before.setting_value);
    const changed = JSON.stringify(ids) !== JSON.stringify(previous);
    if (changed && JSON.stringify(expected) !== JSON.stringify(previous)) {
      await connection.rollback();
      return res.status(409).json({ message: 'This group changed while you were editing it. Reload before saving.' });
    }
    if (ids.length) {
      const [staff] = await connection.query(`SELECT id,role,permissions FROM users WHERE id IN (?) AND ${liveStaffState} ORDER BY id FOR UPDATE`, [ids]);
      if (staff.length !== ids.length || staff.some(user => !canReceiveAutomationNotice(user, key))) {
        await connection.rollback();
        return res.status(400).json({ message: 'Every member must be active staff with access to the source records. Reload the eligible staff list.' });
      }
    }
    if (changed || before.setting_value === null) {
      await connection.query('UPDATE app_settings SET setting_value=? WHERE setting_key=?', [JSON.stringify(ids), setting]);
      await logAudit(connection, {
        actorId: req.user.id, action: 'AUTOMATION_GROUP_CHANGED', module: 'settings', recordType: 'automation_group', recordId: key,
        oldValue: { member_ids: previous }, newValue: { member_ids: ids }, metadata: { reason },
        ipAddress: req.ip, userAgent: req.get('user-agent'), requestId: req.requestId, sessionId: req.session?.id
      });
    }
    await connection.commit();
    return res.json({ message: 'Alert group saved.', member_ids: ids });
  } catch (error) {
    await connection?.rollback().catch(() => {});
    secureLogger.error('AUTOMATION_GROUPS_WRITE_FAILED', { requestId: req.requestId, error });
    return res.status(500).json({ message: 'Alert group could not be saved. Retry.' });
  } finally {
    connection?.release();
  }
}

module.exports = { requireGroupManager, list, update };
