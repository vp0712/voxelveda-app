const crypto = require('crypto');
const pool = require('../config/db');
const { ensureSecuritySchema } = require('./securitySchema');
const { revokeUserSessions } = require('./sessionService');
const { MFA_CHALLENGE_SECONDS } = require('../utils/session');
const { canSignIn, hasLiveSession, inSecurityTransaction, lockSecurityAccount, revokePendingProofs } = require('./accountSecurityProofService');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const PRIVILEGED_ROLES = new Set(['super_admin', 'admin', 'finance_admin', 'accountant', 'hr']);

function encryptionKey() {
  const raw = String(process.env.MFA_ENCRYPTION_KEY || '').trim();
  const key = /^[a-f0-9]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('MFA_ENCRYPTION_KEY must be 32 bytes encoded as hex or base64');
  return key;
}

function keyedHash(value) {
  return crypto.createHmac('sha256', encryptionKey()).update(String(value)).digest('hex');
}

function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.');
}

function decrypt(value) {
  const [iv, tag, encrypted] = String(value || '').split('.').map((part) => Buffer.from(part, 'base64url'));
  if (!iv?.length || !tag?.length || !encrypted?.length) throw new Error('Invalid encrypted MFA secret');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

function base32Encode(buffer) {
  let bits = '';
  for (const byte of buffer) bits += byte.toString(2).padStart(8, '0');
  let output = '';
  for (let index = 0; index < bits.length; index += 5) output += ALPHABET[parseInt(bits.slice(index, index + 5).padEnd(5, '0'), 2)];
  return output;
}

function base32Decode(value) {
  const clean = String(value).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const character of clean) {
    const index = ALPHABET.indexOf(character);
    if (index < 0) throw new Error('Invalid base32 value');
    bits += index.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let offset = 0; offset + 8 <= bits.length; offset += 8) bytes.push(parseInt(bits.slice(offset, offset + 8), 2));
  return Buffer.from(bytes);
}

function totp(secret, timestamp = Date.now()) {
  const counter = Math.floor(timestamp / 30000);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', base32Decode(secret)).update(buffer).digest();
  const offset = digest[digest.length - 1] & 15;
  const number = (digest.readUInt32BE(offset) & 0x7fffffff) % 1000000;
  return String(number).padStart(6, '0');
}

function verifyTotp(secret, supplied) {
  const code = String(supplied || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) return false;
  return [-1, 0, 1].some((window) => crypto.timingSafeEqual(Buffer.from(totp(secret, Date.now() + window * 30000)), Buffer.from(code)));
}

function matchingTotpStep(secret, supplied) {
  const code = String(supplied || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) return null;
  const currentStep = Math.floor(Date.now() / 30000);
  for (const offset of [-1, 0, 1]) {
    const step = currentStep + offset;
    const expected = totp(secret, step * 30000);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(code))) return step;
  }
  return null;
}

function requiresMfa(role) {
  const configured = String(process.env.MFA_REQUIRED_ROLES || '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  return (configured.length ? new Set(configured) : PRIVILEGED_ROLES).has(String(role || '').toLowerCase());
}

function normalizeRecoveryCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function createRecoveryCodes() {
  return Array.from({ length: 10 }, () => {
    const raw = (crypto.randomBytes(8).readBigUInt64BE() % 10000000000000000n).toString().padStart(16, '0');
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
  });
}

async function replaceRecoveryCodes(connection, userId) {
  const codes = createRecoveryCodes();
  await connection.query('DELETE FROM mfa_recovery_codes WHERE user_id = ?', [userId]);
  for (const code of codes) {
    await connection.query('INSERT INTO mfa_recovery_codes (id, user_id, code_hash) VALUES (?, ?, ?)', [crypto.randomUUID(), userId, keyedHash(normalizeRecoveryCode(code))]);
  }
  return codes;
}

function canUseChallenge(user, type) {
  if (!canSignIn(user)) return false;
  if (type === 'MFA_VERIFY') return Number(user.mfa_enabled) === 1;
  return type === 'MFA_SETUP' && Number(user.mfa_enabled) !== 1 && requiresMfa(user.role);
}

async function issueLoginChallenge(userId, challengeType, req, expectedSessionVersion) {
  await ensureSecuritySchema();
  return inSecurityTransaction(async (db) => {
    const user = await lockSecurityAccount(db, userId);
    if (!canUseChallenge(user, challengeType) || Number(user.session_version) !== Number(expectedSessionVersion)) return null;
    const token = crypto.randomBytes(32).toString('base64url');
    await db.query('UPDATE mfa_login_challenges SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [userId]);
    if (challengeType === 'MFA_SETUP') {
      await db.query("UPDATE users SET account_status = 'MFA_SETUP_REQUIRED' WHERE id = ?", [userId]);
    }
    await db.query(`INSERT INTO mfa_login_challenges
      (id, user_id, token_hash, challenge_type, issued_session_version, expires_at, ip_address, user_agent)
      VALUES (?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND), ?, ?)`,
    [crypto.randomUUID(), userId, keyedHash(token), challengeType, user.session_version, MFA_CHALLENGE_SECONDS,
      req.ip || null, String(req.get('user-agent') || '').slice(0, 255)]);
    return token;
  });
}

async function getChallenge(connection, token, expectedType) {
  if (typeof token !== 'string' || !token || token.length > 200) return null;
  const tokenHash = keyedHash(token);
  const [[candidate]] = await connection.query(`SELECT user_id FROM mfa_login_challenges
    WHERE token_hash = ? AND challenge_type = ? AND attempts < 5 AND used_at IS NULL AND expires_at > NOW()`, [tokenHash, expectedType]);
  if (!candidate) return null;
  const user = await lockSecurityAccount(connection, candidate.user_id);
  if (!canUseChallenge(user, expectedType)) return null;
  const [[challenge]] = await connection.query(`SELECT id, issued_session_version FROM mfa_login_challenges
    WHERE token_hash = ? AND user_id = ? AND challenge_type = ? AND attempts < 5 AND used_at IS NULL AND expires_at > NOW()
    FOR UPDATE`, [tokenHash, user.id, expectedType]);
  if (!challenge || challenge.issued_session_version == null || Number(challenge.issued_session_version) !== Number(user.session_version)) return null;
  return { id: challenge.id, user };
}

async function pendingAuthenticator(connection, user, challengeId) {
  const [[record]] = await connection.query(`SELECT pending_secret_ciphertext, pending_session_version, pending_challenge_id
    FROM user_mfa_totp WHERE user_id = ? FOR UPDATE`, [user.id]);
  if (!record?.pending_secret_ciphertext || record.pending_session_version == null ||
      Number(record.pending_session_version) !== Number(user.session_version) || record.pending_challenge_id !== challengeId) return null;
  return decrypt(record.pending_secret_ciphertext);
}

async function savePendingSecret(connection, user, challengeId = null) {
  const existing = await pendingAuthenticator(connection, user, challengeId);
  if (existing) return existing;
  const secret = base32Encode(crypto.randomBytes(20));
  await connection.query(`INSERT INTO user_mfa_totp (user_id, pending_secret_ciphertext, pending_session_version, pending_challenge_id)
    VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE pending_secret_ciphertext = VALUES(pending_secret_ciphertext),
    pending_session_version = VALUES(pending_session_version), pending_challenge_id = VALUES(pending_challenge_id)`,
  [user.id, encrypt(secret), user.session_version, challengeId]);
  return secret;
}

async function beginChallengeSetup(token) {
  await ensureSecuritySchema();
  return inSecurityTransaction(async (db) => {
    const challenge = await getChallenge(db, token, 'MFA_SETUP');
    if (!challenge) return null;
    const secret = await savePendingSecret(db, challenge.user, challenge.id);
    return { secret, email: challenge.user.email };
  });
}

async function consumeChallenge(connection, id) {
  const [result] = await connection.query(`UPDATE mfa_login_challenges SET used_at = NOW()
    WHERE id = ? AND used_at IS NULL AND expires_at > NOW()`, [id]);
  return result.affectedRows === 1;
}

async function activateAuthenticator(connection, user, verifiedStep) {
  await connection.query(`UPDATE user_mfa_totp SET secret_ciphertext = pending_secret_ciphertext,
    pending_secret_ciphertext = NULL, pending_session_version = NULL, pending_challenge_id = NULL,
    verified_at = NOW(), last_used_step = ? WHERE user_id = ?`, [verifiedStep, user.id]);
  await connection.query(`UPDATE users SET mfa_enabled = 1, last_mfa_update_at = NOW(), account_status = 'ACTIVE',
    session_version = session_version + 1 WHERE id = ?`, [user.id]);
  await revokeUserSessions(user.id, 'MFA_ENABLED', connection);
  await revokePendingProofs(connection, user.id);
  return replaceRecoveryCodes(connection, user.id);
}

async function failChallenge(connection, challenge) {
  await connection.query('UPDATE mfa_login_challenges SET attempts = attempts + 1 WHERE id = ?', [challenge.id]);
  return { invalid: true };
}

async function completeChallengeSetup(token, code) {
  await ensureSecuritySchema();
  return inSecurityTransaction(async (db) => {
    const challenge = await getChallenge(db, token, 'MFA_SETUP');
    if (!challenge) return null;
    const user = challenge.user;
    const secret = await pendingAuthenticator(db, user, challenge.id);
    const step = secret ? matchingTotpStep(secret, code) : null;
    if (step === null) return failChallenge(db, challenge);
    if (!await consumeChallenge(db, challenge.id)) return null;
    const recoveryCodes = await activateAuthenticator(db, user, step);
    return { user: { ...user, session_version: Number(user.session_version) + 1, mfa_enabled: 1 }, recoveryCodes };
  });
}

async function nextTotpStep(connection, userId, code) {
  const [[record]] = await connection.query('SELECT secret_ciphertext, last_used_step FROM user_mfa_totp WHERE user_id = ? FOR UPDATE', [userId]);
  const matched = record?.secret_ciphertext ? matchingTotpStep(decrypt(record.secret_ciphertext), code) : null;
  return matched !== null && (record.last_used_step == null || matched > Number(record.last_used_step)) ? matched : null;
}

async function recordTotpStep(connection, userId, step) {
  await connection.query('UPDATE user_mfa_totp SET last_used_step = ? WHERE user_id = ?', [step, userId]);
}

async function verifyLoginChallenge(token, code) {
  await ensureSecuritySchema();
  return inSecurityTransaction(async (db) => {
    const challenge = await getChallenge(db, token, 'MFA_VERIFY');
    if (!challenge) return null;
    const user = challenge.user;
    const step = await nextTotpStep(db, user.id, code);
    let recovery;
    if (step === null) {
      [[recovery]] = await db.query(`SELECT id FROM mfa_recovery_codes
        WHERE user_id = ? AND code_hash = ? AND used_at IS NULL FOR UPDATE`, [user.id, keyedHash(normalizeRecoveryCode(code))]);
    }
    if (step === null && !recovery) return failChallenge(db, challenge);
    if (!await consumeChallenge(db, challenge.id)) return null;
    if (recovery) await db.query('UPDATE mfa_recovery_codes SET used_at = NOW() WHERE id = ?', [recovery.id]);
    else await recordTotpStep(db, user.id, step);
    return { user, usedRecoveryCode: Boolean(recovery) };
  });
}

async function beginAuthenticatedSetup(userId, sessionId, expectedSessionVersion) {
  await ensureSecuritySchema();
  return inSecurityTransaction(async (db) => {
    const user = await lockSecurityAccount(db, userId);
    if (!user || Number(user.mfa_enabled) === 1 || Number(user.session_version) !== Number(expectedSessionVersion) ||
        !await hasLiveSession(db, user, sessionId)) return null;
    return savePendingSecret(db, user);
  });
}

async function completeAuthenticatedSetup(userId, code, sessionId) {
  await ensureSecuritySchema();
  return inSecurityTransaction(async (db) => {
    const user = await lockSecurityAccount(db, userId);
    if (Number(user?.mfa_enabled) === 1 || !await hasLiveSession(db, user, sessionId)) return null;
    const secret = await pendingAuthenticator(db, user, null);
    const step = secret ? matchingTotpStep(secret, code) : null;
    return step === null ? null : activateAuthenticator(db, user, step);
  });
}

async function getMfaSecret(userId) {
  const [[record]] = await pool.query('SELECT secret_ciphertext FROM user_mfa_totp WHERE user_id = ?', [userId]);
  return record?.secret_ciphertext ? decrypt(record.secret_ciphertext) : null;
}

async function withAuthenticatedTotp(userId, code, sessionId, expectedSessionVersion, onValid) {
  await ensureSecuritySchema();
  return inSecurityTransaction(async (db) => {
    const user = await lockSecurityAccount(db, userId);
    if (Number(user?.mfa_enabled) !== 1 || Number(user.session_version) !== Number(expectedSessionVersion) ||
        !await hasLiveSession(db, user, sessionId)) return null;
    const step = await nextTotpStep(db, user.id, code);
    if (step === null) return null;
    await recordTotpStep(db, user.id, step);
    return onValid(db, user);
  });
}

async function verifyAuthenticatedTotp(userId, code, sessionId, expectedSessionVersion) {
  return Boolean(await withAuthenticatedTotp(userId, code, sessionId, expectedSessionVersion, () => true));
}

async function regenerateRecoveryCodes(userId, code, sessionId, expectedSessionVersion) {
  return withAuthenticatedTotp(userId, code, sessionId, expectedSessionVersion, db => replaceRecoveryCodes(db, userId));
}

async function disableMfa(userId, code, sessionId, expectedSessionVersion) {
  return Boolean(await withAuthenticatedTotp(userId, code, sessionId, expectedSessionVersion, async (db, user) => {
    if (requiresMfa(user.role)) return false;
    await db.query('DELETE FROM mfa_recovery_codes WHERE user_id = ?', [userId]);
    await db.query('DELETE FROM user_mfa_totp WHERE user_id = ?', [userId]);
    await db.query('UPDATE users SET mfa_enabled = 0, last_mfa_update_at = NOW(), session_version = session_version + 1 WHERE id = ?', [userId]);
    await revokeUserSessions(userId, 'MFA_DISABLED', db);
    await revokePendingProofs(db, userId);
    return true;
  }));
}

module.exports = {
  beginAuthenticatedSetup, beginChallengeSetup, completeAuthenticatedSetup, completeChallengeSetup,
  disableMfa, issueLoginChallenge, regenerateRecoveryCodes, requiresMfa, verifyLoginChallenge,
  verifyAuthenticatedTotp, verifyTotp, getMfaSecret,
  _test: { base32Decode, totp }
};
