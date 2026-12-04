'use strict';
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { OAuth2Client } = require('google-auth-library');
const pool = require('../config/db');
const { ensureUserLifecycleSchema } = require('./userLifecycleService');
const { ensureSecuritySchema } = require('./securitySchema');
const { withIdentityEmailLock } = require('./identityRegistrationService');

const CHALLENGE_SECONDS = 300;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const USER_FIELDS = 'u.id, u.name, u.username, u.email, u.password, u.role, u.permissions, u.active, u.deleted_at, u.account_status, u.locked_until, u.session_version, u.password_reset_required, u.mfa_enabled';
let schemaPromise;
let verifier;

function failure(code, message, statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode });
}

function providerConfig() {
  const clientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
  const enabled = process.env.GOOGLE_AUTH_ENABLED === 'true' && /^[0-9]+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId);
  return { google: { enabled, client_id: enabled ? clientId : null, registration_enabled: process.env.ALLOW_PUBLIC_GOOGLE_REGISTRATION === 'true' }, registration_enabled: process.env.ALLOW_PUBLIC_CUSTOMER_REGISTRATION === 'true' };
}

function requireEnabled() {
  const config = providerConfig();
  if (!config.google.enabled) throw failure('GOOGLE_AUTH_UNAVAILABLE', 'Google sign-in is not available yet. Use your email and password.', 503);
  return config;
}

function hash(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function secureRequest(req) { return process.env.NODE_ENV === 'production' || req.secure || req.headers['x-forwarded-proto'] === 'https'; }
function cookieName(req) { return secureRequest(req) ? '__Host-vv_google' : 'vv_google'; }
function browserBinding(req) {
  const name = cookieName(req);
  const values = String(req.headers.cookie || '').split(';').map((part) => part.trim()).filter((part) => part.startsWith(name + '=')).map((part) => part.slice(name.length + 1));
  // Ambiguous duplicate cookies must never choose an attacker-controlled value.
  return values.length === 1 && SECRET_PATTERN.test(values[0]) ? values[0] : null;
}

async function ensureGoogleIdentitySchema() {
  if (!schemaPromise) schemaPromise = (async () => {
    await ensureUserLifecycleSchema();
    await ensureSecuritySchema();
    await pool.query(`CREATE TABLE IF NOT EXISTS auth_google_challenges (
      nonce_hash CHAR(64) PRIMARY KEY, binding_hash CHAR(64) NOT NULL,
      intent VARCHAR(10) NOT NULL, user_id INT NULL, session_id CHAR(36) NULL,
      expires_at DATETIME NOT NULL, used_at DATETIME NULL,
      INDEX idx_google_challenge_expiry (expires_at)
    ) ENGINE=InnoDB`);
    await pool.query(`CREATE TABLE IF NOT EXISTS auth_google_identities (
      google_subject VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      user_id INT NOT NULL UNIQUE, email_at_link VARCHAR(254) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_used_at DATETIME NULL
    ) ENGINE=InnoDB`);
  })().catch((error) => { schemaPromise = null; throw error; });
  return schemaPromise;
}

async function issueChallenge(req, res, intent) {
  requireEnabled();
  await ensureGoogleIdentitySchema();
  const binding = browserBinding(req) || crypto.randomBytes(32).toString('base64url');
  const nonce = crypto.randomBytes(32).toString('base64url');
  await pool.query('DELETE FROM auth_google_challenges WHERE expires_at < NOW() LIMIT 100');
  await pool.query(`INSERT INTO auth_google_challenges (nonce_hash, binding_hash, intent, user_id, session_id, expires_at)
    VALUES (?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 5 MINUTE))`,
  [hash(nonce), hash(binding), intent, intent === 'link' ? req.user.id : null, intent === 'link' ? req.session.id : null]);
  res.cookie(cookieName(req), binding, { httpOnly: true, secure: secureRequest(req), sameSite: 'lax', path: '/', maxAge: CHALLENGE_SECONDS * 1000 });
  return { nonce, expires_in: CHALLENGE_SECONDS };
}

async function verifyCredential(credential) {
  const { google } = requireEnabled();
  if (typeof credential !== 'string' || credential.length > 7000) throw failure('GOOGLE_INVALID_CREDENTIAL', 'Google verification failed. Please try again.', 401);
  if (!verifier) verifier = new OAuth2Client({ transporterOptions: { timeout: 8000, retry: false, retryConfig: { retry: 0 } } });
  let payload;
  try {
    const ticket = await verifier.verifyIdToken({ idToken: credential, audience: google.client_id });
    payload = ticket.getPayload();
  } catch (error) {
    // No token, provider response or email is written to logs.
    if (['ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'TimeoutError', 'AbortError'].includes(error?.code) ||
        ['TimeoutError', 'AbortError'].includes(error?.name) || Number(error?.response?.status) >= 500) {
      throw failure('GOOGLE_PROVIDER_UNAVAILABLE', 'Google could not be reached. Please retry or use your password.', 503);
    }
    throw failure('GOOGLE_INVALID_CREDENTIAL', 'Google verification failed. Please try again.', 401);
  }
  const now = Math.floor(Date.now() / 1000);
  if (!payload || !['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss) || payload.aud !== google.client_id ||
      (payload.azp && payload.azp !== google.client_id) || !Number.isInteger(payload.exp) || payload.exp <= now ||
      !Number.isInteger(payload.iat) || payload.iat > now + 60 || payload.email_verified !== true ||
      typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 255 || /[^\x21-\x7E]/.test(payload.sub) ||
      typeof payload.email !== 'string' || payload.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email) ||
      !SECRET_PATTERN.test(String(payload.nonce || ''))) {
    throw failure('GOOGLE_INVALID_CREDENTIAL', 'Google verification failed. Please try again.', 401);
  }
  return { subject: payload.sub, email: payload.email.trim().toLowerCase(), name: String(payload.name || payload.email.split('@')[0]).trim().slice(0, 120), nonce: payload.nonce,
    authoritativeEmail: payload.email.toLowerCase().endsWith('@gmail.com') || (typeof payload.hd === 'string' && payload.hd.length > 0) };
}

async function consumeChallenge(req, identity, intent) {
  const binding = browserBinding(req);
  if (!binding) throw failure('GOOGLE_CHALLENGE_INVALID', 'Google sign-in expired. Please try again in this browser.', 401);
  await ensureGoogleIdentitySchema();
  const [result] = await pool.query(`UPDATE auth_google_challenges SET used_at = NOW()
    WHERE nonce_hash = ? AND binding_hash = ? AND intent = ? AND user_id <=> ? AND session_id <=> ?
      AND used_at IS NULL AND expires_at > NOW()`,
  [hash(identity.nonce), hash(binding), intent, intent === 'link' ? req.user.id : null, intent === 'link' ? req.session.id : null]);
  if (result.affectedRows !== 1) throw failure('GOOGLE_CHALLENGE_INVALID', 'Google sign-in expired. Please try again in this browser.', 401);
}

async function loadLinkedUser(identity, intent) {
  await ensureGoogleIdentitySchema();
  return withIdentityEmailLock(identity.email, async (connection) => {
    await connection.beginTransaction();
    try {
      const [[linked]] = await connection.query(`SELECT ${USER_FIELDS} FROM auth_google_identities gi JOIN users u ON u.id = gi.user_id WHERE gi.google_subject = ? LIMIT 1`, [identity.subject]);
      if (linked) {
        await connection.query('UPDATE auth_google_identities SET last_used_at = NOW() WHERE google_subject = ?', [identity.subject]);
        await connection.commit();
        return { user: linked, created: false };
      }
      const [existing] = await connection.query('SELECT id FROM users WHERE LOWER(email) = ? LIMIT 1', [identity.email]);
      if (existing.length) throw failure('GOOGLE_LINK_REQUIRED', 'Sign in with your password, then connect Google in Account Security.', 409);
      if (intent !== 'signup') throw failure('GOOGLE_ACCOUNT_NOT_LINKED', 'This Google account is not connected. Create an account or sign in with your password.', 404);
      if (!providerConfig().google.registration_enabled) throw failure('REGISTRATION_UNAVAILABLE', 'Registration is not available. Contact your administrator.', 404);
      if (!identity.authoritativeEmail) throw failure('GOOGLE_EMAIL_VERIFICATION_REQUIRED', 'Use email registration first, then connect this Google account in Account Security.', 400);
      // No shared/default password is ever created. The existing email recovery
      // flow lets the owner explicitly set a password for MFA/settings later.
      const passwordHash = await bcrypt.hash(crypto.randomBytes(48).toString('base64url'), 12);
      const username = 'google_' + crypto.randomBytes(16).toString('hex');
      const [created] = await connection.query(`INSERT INTO users (name, username, email, password, role, permissions, active, password_reset_required, account_status, session_version)
        VALUES (?, ?, ?, ?, 'viewer', '[]', 1, 0, 'ACTIVE', 1)`, [identity.name || 'Customer', username, identity.email, passwordHash]);
      await connection.query('INSERT INTO auth_google_identities (google_subject, user_id, email_at_link, last_used_at) VALUES (?, ?, ?, NOW())', [identity.subject, created.insertId, identity.email]);
      const [[user]] = await connection.query(`SELECT ${USER_FIELDS} FROM users u WHERE u.id = ? LIMIT 1`, [created.insertId]);
      if (!user) throw failure('GOOGLE_ACCOUNT_UNAVAILABLE', 'Account creation could not be completed. Please retry.', 503);
      await connection.commit();
      return { user, created: true };
    } catch (error) { await connection.rollback().catch(() => {}); throw error; }
  });
}

async function loadAccount(userId) {
  await ensureUserLifecycleSchema();
  await ensureSecuritySchema();
  const [[user]] = await pool.query(`SELECT ${USER_FIELDS} FROM users u WHERE u.id = ? LIMIT 1`, [userId]);
  return user || null;
}

async function linkIdentity(identity, user) {
  await ensureGoogleIdentitySchema();
  return withIdentityEmailLock(identity.email, async (connection) => {
    await connection.beginTransaction();
    try {
      // Lock and revalidate the account after password verification. A reset or
      // administrative suspension racing with verification cannot add a login.
      const [[fresh]] = await connection.query('SELECT session_version, active, deleted_at, account_status, password_reset_required, email, locked_until FROM users WHERE id = ? FOR UPDATE', [user.id]);
      if (!fresh || Number(fresh.session_version) !== Number(user.session_version) || Number(fresh.active) !== 1 || fresh.deleted_at || fresh.account_status !== 'ACTIVE' || Number(fresh.password_reset_required) === 1 || String(fresh.email).trim().toLowerCase() !== identity.email || (fresh.locked_until && new Date(fresh.locked_until) > new Date())) {
        throw failure('ACCOUNT_UNAVAILABLE', 'Account security changed. Sign in again before connecting Google.', 401);
      }
      const [existing] = await connection.query('SELECT google_subject, user_id FROM auth_google_identities WHERE google_subject = ? OR user_id = ? FOR UPDATE', [identity.subject, user.id]);
      if (existing.some((row) => String(row.google_subject) !== identity.subject || Number(row.user_id) !== Number(user.id))) {
        throw failure('GOOGLE_ALREADY_LINKED', 'A different Google connection already exists. Disconnect it before connecting another account.', 409);
      }
      if (!existing.length) await connection.query('INSERT INTO auth_google_identities (google_subject, user_id, email_at_link) VALUES (?, ?, ?)', [identity.subject, user.id, identity.email]);
      await connection.commit();
    } catch (error) { await connection.rollback().catch(() => {}); throw error; }
  });
}

module.exports = { CHALLENGE_SECONDS, providerConfig, requireEnabled, failure, browserBinding, ensureGoogleIdentitySchema, issueChallenge, verifyCredential, consumeChallenge, loadLinkedUser, loadAccount, linkIdentity };
