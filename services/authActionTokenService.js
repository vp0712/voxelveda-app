const crypto = require('crypto');
const { ensureSecuritySchema } = require('./securitySchema');
const { accountState, inSecurityTransaction, lockSecurityAccount } = require('./accountSecurityProofService');

const hash = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const PASSWORD_RECOVERY_STATES = new Set(['ACTIVE', 'MFA_SETUP_REQUIRED', 'PASSWORD_RESET_REQUIRED']);

function eligibleForToken(user, type, createdBy) {
  if (!user) return false;
  if (type === 'INVITE') return accountState(user) === 'INVITED';
  if (type !== 'PASSWORD_RESET' || (user.security_compromised_at && !createdBy)) return false;
  return Number(user.active) === 1 && PASSWORD_RECOVERY_STATES.has(accountState(user));
}

async function issueToken({ userId, type, minutes, createdBy = null, expectedSessionVersion }, connection) {
  await ensureSecuritySchema();
  const issue = async (db) => {
    const user = await lockSecurityAccount(db, userId);
    if (!eligibleForToken(user, type, createdBy) || (expectedSessionVersion != null &&
        Number(user.session_version) !== Number(expectedSessionVersion))) return null;
    const rawToken = crypto.randomBytes(32).toString('base64url');
    await db.query(`UPDATE auth_action_tokens SET revoked_at = NOW()
      WHERE user_id = ? AND token_type = ? AND used_at IS NULL AND revoked_at IS NULL`, [userId, type]);
    await db.query(`INSERT INTO auth_action_tokens
      (id, user_id, token_type, token_hash, issued_session_version, expires_at, created_by)
      VALUES (?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE), ?)`,
    [crypto.randomUUID(), userId, type, hash(rawToken), user.session_version, Math.max(5, Number(minutes || 30)), createdBy]);
    return rawToken;
  };
  return connection ? issue(connection) : inSecurityTransaction(issue);
}

async function consumeToken(rawToken, type, connection) {
  const tokenHash = hash(rawToken);
  // Identify the account without locking the token before the account row.
  const [[candidate]] = await connection.query(`SELECT user_id FROM auth_action_tokens
    WHERE token_hash = ? AND token_type = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()`, [tokenHash, type]);
  if (!candidate) return null;
  const user = await lockSecurityAccount(connection, candidate.user_id);
  if (!user) return null;
  const [[row]] = await connection.query(`SELECT id, created_by, issued_session_version FROM auth_action_tokens
    WHERE token_hash = ? AND token_type = ? AND user_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()
    FOR UPDATE`, [tokenHash, type, user.id]);
  if (!row || row.issued_session_version == null || Number(row.issued_session_version) !== Number(user.session_version) ||
      !eligibleForToken(user, type, row.created_by)) return null;
  const [result] = await connection.query('UPDATE auth_action_tokens SET used_at = NOW() WHERE id = ? AND expires_at > NOW()', [row.id]);
  return result.affectedRows === 1 ? { id: row.id, user_id: user.id, user } : null;
}

async function revokeUserActionTokens(userId) {
  await ensureSecuritySchema();
  await inSecurityTransaction(async (db) => {
    if (!await lockSecurityAccount(db, userId)) return;
    await db.query('UPDATE auth_action_tokens SET revoked_at = NOW() WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL', [userId]);
  });
}

module.exports = { issueToken, consumeToken, revokeUserActionTokens };
