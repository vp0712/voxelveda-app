'use strict';
const bcrypt = require('bcryptjs');
const pool = require('../config/db');
const google = require('../services/googleIdentityService');
const { accountAvailable, completeVerifiedLogin } = require('./authController');
const { requiresMfa } = require('../services/mfaService');
const { isStepUpFresh } = require('../services/stepUpService');
const { logSecurityEvent } = require('../services/sessionService');
const { hasSessionCookie } = require('../utils/session');

function respondError(res, error) {
  if (error.statusCode && error.statusCode < 500) return res.status(error.statusCode).json({ code: error.code, message: error.message, ...(error.action ? { action: error.action } : {}) });
  if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ code: 'GOOGLE_ALREADY_LINKED', message: 'This account already has a Google connection. Sign in or refresh Account Security.' });
  const publicCodes = new Set(['GOOGLE_AUTH_UNAVAILABLE', 'GOOGLE_PROVIDER_UNAVAILABLE', 'IDENTITY_BUSY']);
  console.error('GOOGLE_AUTH_ERROR:', publicCodes.has(error.code) ? error.code : 'AUTH_SERVICE_UNAVAILABLE');
  return res.status(503).json({ code: publicCodes.has(error.code) ? error.code : 'AUTH_SERVICE_UNAVAILABLE', message: publicCodes.has(error.code) ? error.message : 'Sign-in is temporarily unavailable. Please try again.' });
}

async function ownAccount(req, action, passwordRequired = false) {
  if (!req.user?.id || !req.session?.id || !hasSessionCookie(req) || req.headers.authorization || req.authType === 'api_token' || req.actorUser || req.securityContext?.impersonation) {
    throw google.failure('AUTH_REQUIRED', 'Sign in to your own account before managing Google sign-in.', 401);
  }
  const user = await google.loadAccount(req.user.id);
  if (!accountAvailable(user) || user.account_status !== 'ACTIVE' || Number(user.password_reset_required) === 1) {
    throw google.failure('ACCOUNT_UNAVAILABLE', 'Complete your account security requirements before connecting Google.', 401);
  }
  if ((requiresMfa(user.role) || Number(user.mfa_enabled) === 1) && !isStepUpFresh(req.session)) {
    throw Object.assign(google.failure('STEP_UP_REQUIRED', 'Verify your password and authenticator to manage Google sign-in.', 403), { action });
  }
  if (passwordRequired && !(await bcrypt.compare(String(req.body.current_password || ''), user.password))) {
    await logSecurityEvent({ actorId: user.id, eventType: 'GOOGLE_CONNECTION_DENIED', result: 'DENIED', req });
    throw google.failure('GOOGLE_PASSWORD_INVALID', 'Your current password is incorrect. If you registered with Google, set a password by email first.', 400);
  }
  return user;
}

exports.providers = (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.json(google.providerConfig());
};

exports.challenge = async (req, res) => {
  try {
    const config = google.requireEnabled();
    if (req.body.intent === 'signup' && !config.google.registration_enabled) throw google.failure('REGISTRATION_UNAVAILABLE', 'Registration is not available. Contact your administrator.', 404);
    if (req.body.intent === 'link') await ownAccount(req, 'CONNECT_GOOGLE_ACCOUNT');
    return res.json(await google.issueChallenge(req, res, req.body.intent));
  } catch (error) { return respondError(res, error); }
};

exports.credential = async (req, res) => {
  try {
    const config = google.requireEnabled();
    const intent = req.body.intent;
    if (intent === 'signup' && !config.google.registration_enabled) throw google.failure('REGISTRATION_UNAVAILABLE', 'Registration is not available. Contact your administrator.', 404);
    const user = intent === 'link' ? await ownAccount(req, 'CONNECT_GOOGLE_ACCOUNT', true) : null;
    // Reject unbound requests before fetching Google's signing certificates.
    if (!google.browserBinding(req)) throw google.failure('GOOGLE_CHALLENGE_INVALID', 'Google sign-in expired. Please try again in this browser.', 401);
    const identity = await google.verifyCredential(req.body.credential);
    if (user && identity.email !== String(user.email).trim().toLowerCase()) throw google.failure('GOOGLE_EMAIL_MISMATCH', 'Choose the Google account with the same email address as your Voxel Veda account.', 400);
    await google.consumeChallenge(req, identity, intent);
    if (user) {
      await google.linkIdentity(identity, user);
      await logSecurityEvent({ actorId: user.id, targetUserId: user.id, sessionId: req.session.id, eventType: 'GOOGLE_ACCOUNT_LINKED', req });
      return res.json({ message: 'Google is connected. You can now use it to sign in.', linked: true });
    }
    const result = await google.loadLinkedUser(identity, intent);
    if (result.created) await logSecurityEvent({ actorId: result.user.id, targetUserId: result.user.id, eventType: 'GOOGLE_ACCOUNT_REGISTERED', req });
    return await completeVerifiedLogin(result.user, req, res);
  } catch (error) { return respondError(res, error); }
};

exports.linkStatus = async (req, res) => {
  try {
    if (!req.session?.id || !hasSessionCookie(req) || req.headers.authorization || req.actorUser || req.securityContext?.impersonation) throw google.failure('AUTH_REQUIRED', 'Sign in to your own account.', 401);
    await google.ensureGoogleIdentitySchema();
    const [[linked]] = await pool.query('SELECT email_at_link FROM auth_google_identities WHERE user_id = ? LIMIT 1', [req.user.id]);
    return res.json({ linked: Boolean(linked), ...(linked ? { email: linked.email_at_link } : {}) });
  } catch (error) { return respondError(res, error); }
};

exports.unlink = async (req, res) => {
  let connection;
  try {
    const user = await ownAccount(req, 'DISCONNECT_GOOGLE_ACCOUNT', true);
    await google.ensureGoogleIdentitySchema();
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [[fresh]] = await connection.query('SELECT session_version, active, deleted_at, account_status, password_reset_required FROM users WHERE id = ? FOR UPDATE', [user.id]);
    if (!fresh || Number(fresh.session_version) !== Number(user.session_version) || Number(fresh.active) !== 1 || fresh.deleted_at || fresh.account_status !== 'ACTIVE' || Number(fresh.password_reset_required) === 1) throw google.failure('ACCOUNT_UNAVAILABLE', 'Account security changed. Sign in again before disconnecting Google.', 401);
    await connection.query('DELETE FROM auth_google_identities WHERE user_id = ?', [user.id]);
    // Invalidate Google proofs loaded just before unlink, including a login that
    // has not created its session yet. Preserve only this password-proven session.
    const nextVersion = Number(fresh.session_version) + 1;
    await connection.query('UPDATE users SET session_version = ? WHERE id = ?', [nextVersion, user.id]);
    await connection.query('UPDATE auth_sessions SET session_version = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL', [nextVersion, req.session.id, user.id]);
    await connection.query("UPDATE auth_sessions SET revoked_at = NOW(), revoke_reason = 'GOOGLE_DISCONNECTED' WHERE user_id = ? AND id <> ? AND revoked_at IS NULL", [user.id, req.session.id]);
    await connection.query('UPDATE mfa_login_challenges SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [user.id]);
    await connection.query('UPDATE auth_google_challenges SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [user.id]);
    await connection.commit();
    await logSecurityEvent({ actorId: user.id, targetUserId: user.id, sessionId: req.session.id, eventType: 'GOOGLE_ACCOUNT_UNLINKED', req });
    return res.json({ message: 'Google is disconnected and your other sessions are signed out. You can continue using your password.', linked: false });
  } catch (error) { if (connection) await connection.rollback().catch(() => {}); return respondError(res, error); }
  finally { connection?.release(); }
};
