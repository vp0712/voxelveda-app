'use strict';

const bcrypt = require('bcryptjs');
const pool = require('../config/db');
const { getSessionCredential, hasSessionCookie, signInReturnTo } = require('../utils/session');
const { hash, proof, proofPattern } = require('./googleOidcService');
const { requiresMfa } = require('./mfaService');
const { isStepUpFresh } = require('./stepUpService');
const { ensureSecuritySchema } = require('./securitySchema');
const { ensureUserLifecycleSchema } = require('./userLifecycleService');
const { inSecurityTransaction, accountState, canSignIn, lockSecurityAccount, hasLiveSession, revokePendingProofs } = require('./accountSecurityProofService');
const { revokeUserSessions } = require('./sessionService');

const notReady = () => failure('GOOGLE_FLOW_EXPIRED', 'This Google sign-in has expired. Start again.', 400);
const denied = () => failure('GOOGLE_SIGN_IN_DENIED', 'Google sign-in was unavailable for this account. Use your usual sign-in or recovery option.', 401);
const conflict = () => failure('GOOGLE_ACCOUNT_ALREADY_LINKED', 'This Google account cannot be connected here. Sign in to the account it was linked to or contact support.', 409);
const signupAllowed = () => require('../config/customerRegistration').isPublicCustomerRegistrationEnabled();

function failure(code, message, statusCode, details = {}) {
  return Object.assign(new Error(message), { code, statusCode, publicGoogleError: true, ...details });
}

async function ensureAccountSchema() {
  await ensureUserLifecycleSchema();
  await ensureSecuritySchema();
}

function ownCookieSession(req) {
  return req.user?.id && req.session?.id && !req.headers.authorization && hasSessionCookie(req) &&
    !req.securityContext?.impersonation && !req.securityContext?.breakGlass;
}

function eligible(user) {
  return canSignIn(user) && !Number(user.password_reset_required);
}

async function accountForChange(db, req, action) {
  const password = req.body?.password;
  if (!ownCookieSession(req)) throw denied();
  if (typeof password !== 'string' || !password || password.length > 256) throw failure('GOOGLE_PASSWORD_REQUIRED', 'Enter your current password to continue.', 400);
  const user = await lockSecurityAccount(db, req.user.id, { includePassword: true });
  if (!eligible(user) || accountState(user) !== 'ACTIVE' || !await hasLiveSession(db, user, req.session.id)) throw denied();
  if ((requiresMfa(user.role) || Number(user.mfa_enabled)) && !isStepUpFresh(req.session)) {
    throw failure('STEP_UP_REQUIRED', 'Security verification is required to continue.', 403, { action });
  }
  if (typeof user.password !== 'string' || !await bcrypt.compare(password, user.password)) {
    throw failure('GOOGLE_PASSWORD_INVALID', 'The current password could not be verified. Use Forgot password if you need to set or reset it.', 400);
  }
  return user;
}

async function startFlow(intent, req) {
  const state = proof();
  const browser = proof();
  const nonce = proof();
  const verifier = proof();
  const requested = typeof req.body?.returnTo === 'string' && req.body.returnTo.length <= 500 ? req.body.returnTo : '';
  const returnTo = intent === 'link' ? '/profile' : signInReturnTo(requested);
  if (intent === 'signup' && (!signupAllowed() || req.body?.confirm_privacy !== true)) {
    throw failure('GOOGLE_SIGNUP_UNAVAILABLE', 'Registration requires availability and your acceptance of the Privacy Policy.', 403);
  }
  await pool.query('DELETE FROM google_auth_flows WHERE expires_at <= NOW() LIMIT 200');
  await ensureAccountSchema();
  await inSecurityTransaction(async db => {
    const user = intent === 'link' ? await accountForChange(db, req, 'CONNECT_GOOGLE_ACCOUNT') : null;
    if (user) {
      const [[existing]] = await db.query('SELECT user_id FROM google_account_identities WHERE user_id=? LIMIT 1', [user.id]);
      if (existing) throw failure('GOOGLE_CURRENTLY_LINKED', 'Disconnect the connected Google account before choosing a different one.', 409);
    }
    await db.query(`INSERT INTO google_auth_flows
      (state_hash,browser_hash,intent,return_to,verifier,nonce,user_id,session_id,session_version,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,DATE_ADD(NOW(),INTERVAL 10 MINUTE))`,
    [hash(state), hash(browser), intent, returnTo, verifier, nonce, user?.id || null, user ? req.session.id : null, user?.session_version || null]);
  });
  return { state, browser, nonce, verifier };
}

async function claimCallback(browser, state) {
  if (!proofPattern.test(browser) || !proofPattern.test(state)) return null;
  return inSecurityTransaction(async db => {
    const keys = [hash(state), hash(browser)];
    const [[flow]] = await db.query(`SELECT state_hash, intent, verifier, nonce FROM google_auth_flows
      WHERE state_hash=? AND browser_hash=? AND claimed_at IS NULL AND expires_at>NOW() FOR UPDATE`, keys);
    if (!flow) return null;
    await db.query('UPDATE google_auth_flows SET claimed_at=NOW(), verifier=NULL, nonce=NULL WHERE state_hash=?', [flow.state_hash]);
    return flow;
  });
}

async function saveIdentity(flow, identity) {
  // A Google assertion that was ready before a password reset, session
  // revocation, or disconnect cannot authorize the next account generation.
  const [[loginAccount]] = flow.intent === 'login' ? await pool.query(`SELECT u.id,u.session_version FROM google_account_identities g
    JOIN users u ON u.id=g.user_id WHERE g.google_subject=? LIMIT 1`, [identity.subject]) : [[]];
  const [result] = await pool.query(`UPDATE google_auth_flows SET google_subject=?, google_email=?, google_name=?, authoritative_email=?,
    user_id=IF(intent='login',?,user_id), session_version=IF(intent='login',?,session_version)
    WHERE state_hash=? AND claimed_at IS NOT NULL AND google_subject IS NULL AND expires_at>NOW()`,
  [identity.subject, identity.email, identity.name, identity.authoritativeEmail ? 1 : 0, loginAccount?.id || null, loginAccount?.session_version || null, flow.state_hash]);
  return result.affectedRows === 1;
}

async function discardFlow(browser) {
  if (proofPattern.test(browser)) await pool.query('DELETE FROM google_auth_flows WHERE browser_hash=?', [hash(browser)]);
}

async function boundLinkUser(db, req, flow) {
  const credential = !req.headers.authorization && hasSessionCookie(req) && getSessionCredential(req, process.env.JWT_SECRET);
  if (!credential || Number(credential.decoded.id) !== Number(flow.user_id) || credential.decoded.jti !== flow.session_id) throw notReady();
  const user = await lockSecurityAccount(db, flow.user_id);
  if (!eligible(user) || accountState(user) !== 'ACTIVE' || Number(user.session_version) !== Number(flow.session_version) ||
      !await hasLiveSession(db, user, flow.session_id)) throw notReady();
  return user;
}

async function pendingFlow(browser, req) {
  if (!proofPattern.test(browser)) throw notReady();
  const [[flow]] = await pool.query(`SELECT intent, google_email, user_id, session_id, session_version FROM google_auth_flows
    WHERE browser_hash=? AND google_subject IS NOT NULL AND expires_at>NOW()`, [hash(browser)]);
  if (!flow) throw notReady();
  if (flow.intent === 'link') await inSecurityTransaction(db => boundLinkUser(db, req, flow));
  return { intent: flow.intent, ...(flow.intent === 'link' ? { email: flow.google_email } : {}) };
}

async function consumeFlow(browser, confirmedLink) {
  if (!proofPattern.test(browser)) throw notReady();
  return inSecurityTransaction(async db => {
    const [[flow]] = await db.query(`SELECT * FROM google_auth_flows
      WHERE browser_hash=? AND google_subject IS NOT NULL AND expires_at>NOW() FOR UPDATE`, [hash(browser)]);
    if (!flow) throw notReady();
    if (flow.intent === 'link' && confirmedLink !== true) throw failure('GOOGLE_LINK_CONFIRMATION_REQUIRED', 'Confirm which Google account to connect.', 400);
    await db.query('DELETE FROM google_auth_flows WHERE state_hash=?', [flow.state_hash]);
    return flow;
  });
}

async function linkAccount(flow, req) {
  try {
    return await inSecurityTransaction(async db => {
      const user = await boundLinkUser(db, req, flow);
      await db.query('INSERT INTO google_account_identities (google_subject,user_id) VALUES (?,?)', [flow.google_subject, user.id]);
      return user;
    });
  } catch (error) { if (error.code === 'ER_DUP_ENTRY') throw conflict(); throw error; }
}

async function signup(flow) {
  if (!signupAllowed()) throw failure('GOOGLE_SIGNUP_UNAVAILABLE', 'Registration is currently unavailable.', 403);
  if (!Number(flow.authoritative_email)) throw failure('GOOGLE_EMAIL_AUTHORITY_REQUIRED', 'Create a password account to verify this email, then connect Google from your profile.', 400);
  const unusablePassword = await bcrypt.hash(proof(), 12);
  const username = `customer_${proof().slice(0, 20)}`;
  try {
    return await inSecurityTransaction(async db => {
      const { reserveAccountEmail, claimReservedAccountEmail } = require('./customerIdentityService');
      await reserveAccountEmail(db, flow.google_email);
      const [result] = await db.query(`INSERT INTO users (name,username,email,password,role,permissions,active,account_status,password_reset_required)
        VALUES (?,?,?,?,'viewer',JSON_ARRAY(),1,'ACTIVE',0)`, [flow.google_name, username, flow.google_email, unusablePassword]);
      await claimReservedAccountEmail(db, flow.google_email, result.insertId);
      await db.query('INSERT INTO google_account_identities (google_subject,user_id) VALUES (?,?)', [flow.google_subject, result.insertId]);
      return lockSecurityAccount(db, result.insertId);
    });
  } catch (error) {
    if (['ACCOUNT_EMAIL_EXISTS', 'ER_DUP_ENTRY'].includes(error.code)) throw failure('GOOGLE_SIGNUP_EXISTS', 'Sign in to your existing account and connect Google from your profile.', 409);
    throw error;
  }
}

async function login(flow) {
  if (!flow.user_id) throw failure('GOOGLE_SIGN_IN_NOT_CONNECTED', 'Sign in to your existing account and connect Google from your profile.', 401);
  return inSecurityTransaction(async db => {
    const user = await lockSecurityAccount(db, flow.user_id);
    if (!eligible(user) || Number(user.session_version) !== Number(flow.session_version)) throw denied();
    const [[current]] = await db.query('SELECT user_id FROM google_account_identities WHERE google_subject=? AND user_id=? FOR UPDATE', [flow.google_subject, user.id]);
    if (!current) throw denied();
    return user;
  });
}

async function finishFlow(browser, req) {
  await ensureAccountSchema();
  const flow = await consumeFlow(browser, req.body?.confirm_link);
  const user = flow.intent === 'link' ? await linkAccount(flow, req) : flow.intent === 'signup' ? await signup(flow) : await login(flow);
  return { intent: flow.intent, user, returnTo: flow.return_to };
}

async function linkedStatus(req) {
  if (!ownCookieSession(req)) throw denied();
  const [[row]] = await pool.query('SELECT user_id FROM google_account_identities WHERE user_id=? LIMIT 1', [req.user.id]);
  return Boolean(row);
}

async function disconnect(req) {
  await ensureAccountSchema();
  return inSecurityTransaction(async db => {
    const user = await accountForChange(db, req, 'DISCONNECT_GOOGLE_ACCOUNT');
    const [result] = await db.query('DELETE FROM google_account_identities WHERE user_id=?', [user.id]);
    if (!result.affectedRows) return false;
    await db.query('UPDATE users SET session_version=session_version+1 WHERE id=?', [user.id]);
    await revokePendingProofs(db, user.id);
    await revokeUserSessions(user.id, 'GOOGLE_ACCOUNT_DISCONNECTED', db);
    return true;
  });
}

module.exports = { startFlow, claimCallback, saveIdentity, discardFlow, pendingFlow, finishFlow, linkedStatus, disconnect, signupAllowed, failure, denied };
