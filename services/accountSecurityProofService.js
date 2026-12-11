const pool = require('../config/db');

const SIGN_IN_STATES = new Set(['ACTIVE', 'MFA_SETUP_REQUIRED']);

function accountState(user) {
  return String(user?.account_status || '').trim().toUpperCase() || 'ACTIVE';
}

function canUseSession(user) {
  return Number(user?.active) === 1 && !user.deleted_at && Number(user.password_reset_required) !== 1 &&
    SIGN_IN_STATES.has(accountState(user));
}

function canSignIn(user) {
  return canUseSession(user) && !Number(user.login_locked);
}

async function lockSecurityAccount(connection, userId, { includePassword = false } = {}) {
  const [[user]] = await connection.query(`SELECT id, name, username, email, role, permissions,
    active, account_status, session_version, password_reset_required, security_compromised_at,
    mfa_enabled, locked_until > NOW() AS login_locked${includePassword ? ', password' : ''}
    FROM users WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [userId]);
  return user || null;
}

async function hasLiveSession(connection, user, sessionId) {
  if (!sessionId || !canUseSession(user)) return false;
  const [[session]] = await connection.query(`SELECT id FROM auth_sessions
    WHERE id = ? AND user_id = ? AND session_version = ? AND revoked_at IS NULL AND expires_at > NOW()
    FOR UPDATE`, [sessionId, user.id, user.session_version]);
  return Boolean(session);
}

async function revokePendingProofs(connection, userId) {
  // All proof issuers and consumers first lock the same account row.
  await connection.query(`UPDATE auth_action_tokens SET revoked_at = NOW()
    WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL`, [userId]);
  await connection.query('UPDATE mfa_login_challenges SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [userId]);
  await connection.query(`UPDATE user_mfa_totp SET pending_secret_ciphertext = NULL,
    pending_session_version = NULL, pending_challenge_id = NULL
    WHERE user_id = ? AND pending_secret_ciphertext IS NOT NULL`, [userId]);
}

async function inSecurityTransaction(work) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

module.exports = { accountState, canSignIn, canUseSession, lockSecurityAccount, hasLiveSession, revokePendingProofs, inSecurityTransaction };
