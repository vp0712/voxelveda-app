'use strict';

const express = require('express');
const pool = require('../config/db');
const urls = require('../config/urls');
const auth = require('../middleware/auth');
const { rateLimitPolicy } = require('../middleware/securityMiddleware');
const { botChallenge } = require('../services/botChallengeService');
const { clearSessionCookie, setMfaChallengeCookie, signInReturnTo } = require('../utils/session');
const { createAuthenticatedSession } = require('../services/authSessionService');
const { issueLoginChallenge, requiresMfa } = require('../services/mfaService');
const { logSecurityEvent } = require('../services/sessionService');
const oidc = require('../services/googleOidcService');
const accounts = require('../services/googleAccountService');

const router = express.Router();
const canonical = new URL(urls.app);
const continuePage = '/auth/google/continue';
const cookieName = canonical.protocol === 'https:' ? '__Host-vv_google_flow' : 'vv_google_flow';
const cookieOptions = { httpOnly: true, secure: canonical.protocol === 'https:', sameSite: 'lax', path: '/' };

function browserProof(req) {
  const cookies = String(req.headers.cookie || '').split(';').map(value => value.trim());
  const matched = cookies.filter(value => value.startsWith(`${cookieName}=`));
  const proof = matched.length === 1 ? matched[0].slice(cookieName.length + 1) : '';
  return oidc.proofPattern.test(proof) ? proof : '';
}

function requireOrigin(req, res, next) {
  const origin = req.get('origin');
  const sameSite = req.get('sec-fetch-site') !== 'cross-site';
  if (!sameSite || (req.method === 'GET' ? origin && origin !== canonical.origin : origin !== canonical.origin)) {
    return res.status(403).json({ message: 'Google account requests must start on this site.' });
  }
  return next();
}

function configured() {
  const config = oidc.configuration();
  if (!config) throw accounts.failure('GOOGLE_DISABLED', 'Google sign-in is currently unavailable.', 404);
  return config;
}

function audit(entry) {
  return logSecurityEvent(entry).catch(error => report('GOOGLE_AUTH_AUDIT', error));
}

function report(operation, error) {
  console.warn(operation, /^[A-Z_0-9]{1,100}$/.test(error?.code || '') ? error.code : 'UNAVAILABLE');
}

function endpoint(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(error => {
    if (error.publicGoogleError) return res.status(error.statusCode).json({ code: error.code, message: error.message, ...(error.action ? { action: error.action } : {}) });
    report('GOOGLE_AUTH_REQUEST', error);
    return res.status(503).json({ code: 'GOOGLE_UNAVAILABLE', message: 'Google sign-in could not be completed. Try again or use your usual sign-in option.' });
  });
}

function start(intent) {
  return endpoint(async (req, res) => {
    const config = configured();
    const flow = await accounts.startFlow(intent, req);
    res.cookie(cookieName, flow.browser, { ...cookieOptions, maxAge: 10 * 60 * 1000 });
    return res.json({ authorization_url: oidc.authorizationUrl(config, flow) });
  });
}

router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store').set('Referrer-Policy', 'no-referrer').set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  if (req.hostname !== canonical.hostname || (canonical.protocol === 'https:' && !req.secure)) return res.status(404).json({ message: 'Not found' });
  return next();
});

router.get('/configuration', (_req, res) => {
  const available = Boolean(oidc.configuration());
  return res.json({ sign_in_available: available, signup_available: available && accounts.signupAllowed() });
});
router.get('/connection', requireOrigin, auth, endpoint(async (req, res) => {
  const linked = await accounts.linkedStatus(req);
  return res.json({ linked, link_available: Boolean(oidc.configuration()) });
}));
router.post('/login/start', requireOrigin, rateLimitPolicy('login'), botChallenge('login'), start('login'));
router.post('/signup/start', requireOrigin, rateLimitPolicy('customer_registration'), botChallenge('customer_registration'), start('signup'));
router.post('/link/start', requireOrigin, rateLimitPolicy('step_up'), auth, start('link'));

router.get('/callback', rateLimitPolicy('login'), async (req, res) => {
  let flow;
  const browser = browserProof(req);
  try {
    const config = configured();
    flow = await accounts.claimCallback(browser, req.query.state);
    if (!flow) return res.redirect(303, `${continuePage}?result=expired`);
    if (req.query.error) {
      await accounts.discardFlow(browser);
      res.clearCookie(cookieName, cookieOptions);
      return res.redirect(303, `${continuePage}?result=${req.query.error === 'access_denied' ? 'cancelled' : 'unavailable'}&flow=${flow.intent}`);
    }
    const identity = await oidc.exchangeGoogleCode(config, req.query.code, flow);
    if (!identity || !await accounts.saveIdentity(flow, identity)) throw accounts.denied();
    return res.redirect(303, continuePage);
  } catch (error) {
    if (flow) {
      await accounts.discardFlow(browser).catch(() => {});
      res.clearCookie(cookieName, cookieOptions);
    }
    report('GOOGLE_AUTH_CALLBACK', error);
    return res.redirect(303, `${continuePage}?result=unavailable${flow ? `&flow=${flow.intent}` : ''}`);
  }
});

router.get('/pending', requireOrigin, endpoint(async (req, res) => {
  configured();
  return res.json(await accounts.pendingFlow(browserProof(req), req));
}));

router.post('/cancel', requireOrigin, endpoint(async (req, res) => {
  await accounts.discardFlow(browserProof(req));
  res.clearCookie(cookieName, cookieOptions);
  return res.status(204).end();
}));

router.post('/finish', requireOrigin, rateLimitPolicy('login'), endpoint(async (req, res) => {
  configured();
  const { intent, user, returnTo } = await accounts.finishFlow(browserProof(req), req);
  res.clearCookie(cookieName, cookieOptions);
  if (intent === 'link') {
    await audit({ actorId: user.id, targetUserId: user.id, eventType: 'GOOGLE_ACCOUNT_CONNECTED', req });
    return res.json({ redirect_to: '/profile?google=connected' });
  }
  const destination = signInReturnTo(returnTo);
  const setup = Number(user.mfa_enabled) !== 1;
  if (!setup || requiresMfa(user.role)) {
    const challenge = await issueLoginChallenge(user.id, setup ? 'MFA_SETUP' : 'MFA_VERIFY', req, user.session_version);
    if (!challenge) throw accounts.denied();
    clearSessionCookie(req, res);
    setMfaChallengeCookie(req, res, challenge);
    await audit({ actorId: user.id, targetUserId: user.id, eventType: 'GOOGLE_MFA_CHALLENGE_ISSUED', req });
    return res.json({ redirect_to: `/mfa?setup=${setup ? '1' : '0'}&handoff=cookie&returnTo=${encodeURIComponent(destination)}` });
  }
  const session = await createAuthenticatedSession({ user, req, res });
  if (!session) throw accounts.denied();
  await pool.query('UPDATE users SET failed_login_count=0, locked_until=NULL, last_login_at=NOW() WHERE id=? AND session_version=?', [user.id, user.session_version])
    .catch(error => report('GOOGLE_AUTH_LOGIN_METRICS', error));
  await audit({ actorId: user.id, targetUserId: user.id, sessionId: session.sessionId, eventType: intent === 'signup' ? 'GOOGLE_CUSTOMER_REGISTERED' : 'GOOGLE_LOGIN_SUCCESS', req });
  return res.json({ redirect_to: destination });
}));

router.post('/disconnect', requireOrigin, rateLimitPolicy('step_up'), auth, endpoint(async (req, res) => {
  if (!await accounts.disconnect(req)) return res.status(409).json({ message: 'No Google account is connected.' });
  await audit({ actorId: req.user.id, targetUserId: req.user.id, eventType: 'GOOGLE_ACCOUNT_DISCONNECTED', req });
  clearSessionCookie(req, res);
  await accounts.discardFlow(browserProof(req)).catch(() => {});
  res.clearCookie(cookieName, cookieOptions);
  return res.json({ redirect_to: '/login?message=Google%20disconnected.%20Sign%20in%20with%20your%20password.' });
}));

module.exports = router;
