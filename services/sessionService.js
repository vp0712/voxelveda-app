const pool = require('../config/db');
const { ensureSecuritySchema } = require('./securitySchema');
const { sessionCredentialHash, tokenHash } = require('../utils/session');
const { redactSensitive } = require('../utils/securityRedaction');
const { isSecurityEventCapacityError, pruneSecurityEvents } = require('./securityEventRetentionService');

async function createSession({ id, token, userId, sessionVersion, assuranceLevel = 1, expiresAt, req }) {
  await ensureSecuritySchema();
  const [result] = await pool.query(
    `INSERT INTO auth_sessions
     (id, user_id, token_hash, assurance_level, session_version, ip_address, user_agent, expires_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, FROM_UNIXTIME(?) FROM users
     WHERE id = ? AND session_version = ? AND active = 1 AND deleted_at IS NULL
       AND COALESCE(password_reset_required, 0) = 0
       AND UPPER(COALESCE(NULLIF(TRIM(account_status), ''), 'ACTIVE')) IN ('ACTIVE', 'MFA_SETUP_REQUIRED')
       AND (locked_until IS NULL OR locked_until <= NOW())`,
    [id, userId, tokenHash(token), assuranceLevel, sessionVersion, req.ip || null,
      String(req.get('user-agent') || '').slice(0, 255), Math.floor(expiresAt.getTime() / 1000), userId, sessionVersion]
  );
  return result.affectedRows === 1;
}

async function validateSession(token, decoded) {
  const hash = decoded?.jti && sessionCredentialHash(token, decoded);
  if (!hash) return null;
  await ensureSecuritySchema();
  const [[session]] = await pool.query(
    `SELECT id, user_id, assurance_level, session_version, expires_at,
            step_up_verified_at, step_up_method
     FROM auth_sessions
     WHERE id = ? AND token_hash = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > NOW() LIMIT 1`,
    [decoded.jti, hash, decoded.id]
  );
  if (session) {
    await pool.query('UPDATE auth_sessions SET last_seen_at = NOW() WHERE id = ? AND last_seen_at < DATE_SUB(NOW(), INTERVAL 5 MINUTE)', [session.id]);
  }
  return session || null;
}

async function revokeSession(token, decoded, reason = 'LOGOUT') {
  const hash = decoded?.jti && sessionCredentialHash(token, decoded);
  if (!hash) return false;
  await ensureSecuritySchema();
  const [result] = await pool.query(
    'UPDATE auth_sessions SET revoked_at = NOW(), revoke_reason = ? WHERE id = ? AND token_hash = ? AND user_id = ? AND revoked_at IS NULL',
    [reason, decoded.jti, hash, decoded.id]
  );
  return result.affectedRows === 1;
}

async function revokeUserSessions(userId, reason, connection = pool) {
  await ensureSecuritySchema();
  await connection.query(
    'UPDATE auth_sessions SET revoked_at = NOW(), revoke_reason = ? WHERE user_id = ? AND revoked_at IS NULL',
    [String(reason || 'SECURITY_CHANGE').slice(0, 100), userId]
  );
}

async function listUserSessions(userId) {
  await ensureSecuritySchema();
  const [rows] = await pool.query(
    `SELECT id, assurance_level, ip_address, user_agent, created_at, last_seen_at, expires_at
     FROM auth_sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > NOW()
     ORDER BY last_seen_at DESC`, [userId]
  );
  return rows;
}

async function revokeSessionById(userId, sessionId, reason = 'USER_REVOKED') {
  await ensureSecuritySchema();
  const [result] = await pool.query(
    `UPDATE auth_sessions SET revoked_at = NOW(), revoke_reason = ?
     WHERE id = ? AND user_id = ? AND revoked_at IS NULL`, [reason, sessionId, userId]
  );
  return result.affectedRows > 0;
}

async function markSessionStepUp(userId, sessionId, method = 'PASSWORD_TOTP') {
  await ensureSecuritySchema();
  const [result] = await pool.query(
    `UPDATE auth_sessions
     SET assurance_level = 3, step_up_verified_at = NOW(), step_up_method = ?
     WHERE id = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > NOW()`,
    [String(method).slice(0, 40), sessionId, userId]
  );
  return result.affectedRows > 0;
}

async function insertSecurityEvent(entry) {
  return pool.query(
    `INSERT INTO security_events
     (actor_id, target_user_id, event_type, result, request_id, session_id, ip_address, user_agent, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [entry.actorId || null, entry.targetUserId || null, entry.eventType, entry.result || 'SUCCESS',
      entry.req?.requestId || entry.req?.headers?.['x-request-id'] || null, entry.sessionId || null,
      entry.req?.ip || null, String(entry.req?.get?.('user-agent') || '').slice(0, 255),
      entry.metadata ? JSON.stringify(redactSensitive(entry.metadata)) : null]
  );
}

async function logSecurityEvent(entry) {
  await ensureSecuritySchema();
  try {
    await insertSecurityEvent(entry);
    return { persisted: true, fallback: null };
  } catch (error) {
    if (!isSecurityEventCapacityError(error)) throw error;

    // Recover space from bounded operational telemetry and retry once. A full
    // security_events table must not turn a correct password/TOTP into a 500.
    await pruneSecurityEvents({ emergency: true }).catch(() => {});
    try {
      await insertSecurityEvent(entry);
      return { persisted: true, fallback: 'EMERGENCY_PRUNE' };
    } catch (retryError) {
      if (!isSecurityEventCapacityError(retryError)) throw retryError;

      // Last-resort durable platform evidence: Railway captures stderr with
      // timestamps/deployment provenance. Never print passwords, OTPs, tokens
      // or unredacted metadata. This keeps authentication available while the
      // database telemetry table recovers.
      const safeMetadata = entry.metadata ? redactSensitive(entry.metadata) : null;
      console.error('SECURITY_EVENT_CAPACITY_FALLBACK', JSON.stringify({
        event_type: String(entry.eventType || 'UNKNOWN').slice(0, 80),
        result: String(entry.result || 'SUCCESS').slice(0, 20),
        actor_id: entry.actorId || null,
        target_user_id: entry.targetUserId || null,
        session_id: entry.sessionId || null,
        request_id: entry.req?.requestId || entry.req?.headers?.['x-request-id'] || null,
        metadata: safeMetadata
      }));
      return { persisted: false, fallback: 'RUNTIME_LOG' };
    }
  }
}

module.exports = {
  createSession, validateSession, revokeSession, revokeUserSessions, listUserSessions,
  revokeSessionById, markSessionStepUp, logSecurityEvent
};
