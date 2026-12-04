'use strict';
const express = require('express');
const auth = require('../middleware/auth');
const { authRateLimit } = require('../middleware/securityMiddleware');
const { requestContract } = require('../middleware/publicEndpointProtection');
const controller = require('../controllers/googleAuthController');
const router = express.Router();

// Login CSRF needs protection even when no application session exists. Use the
// configured application origin, never an untrusted Host/Forwarded header.
function sameOrigin(req, res, next) {
  let expected;
  try { expected = new URL(process.env.APP_ORIGIN || process.env.APP_URL || 'https://app.voxelveda.com').origin; } catch { /* fail closed */ }
  const origin = String(req.headers.origin || '');
  const site = String(req.headers['sec-fetch-site'] || '');
  if (!expected || origin !== expected || (site && site !== 'same-origin')) return res.status(403).json({ code: 'GOOGLE_ORIGIN_REJECTED', message: 'Open sign-in on the Voxel Veda application and try again.' });
  return next();
}

const challengeContract = requestContract({
  maxBytes: 1024, allowedFields: ['intent'],
  validate: (req) => ['login', 'signup', 'link'].includes(req.body?.intent) ? null : { message: 'Choose a valid Google sign-in action.' }
});
const credentialContract = requestContract({
  maxBytes: 8 * 1024, allowedFields: ['credential', 'intent', 'confirm_privacy', 'current_password'],
  validate(req) {
    if (!['login', 'signup', 'link'].includes(req.body?.intent)) return { message: 'Choose a valid Google sign-in action.' };
    if (typeof req.body.credential !== 'string' || !req.body.credential || req.body.credential.length > 7000) return { message: 'Google verification failed. Please try again.' };
    if (req.body.intent === 'signup' && req.body.confirm_privacy !== true) return { message: 'Please accept the privacy policy before creating an account.' };
    if (req.body.intent === 'link' && (typeof req.body.current_password !== 'string' || !req.body.current_password || req.body.current_password.length > 256)) return { message: 'Enter your current password to connect Google.' };
    return null;
  }
});
const passwordContract = requestContract({
  maxBytes: 2048, allowedFields: ['current_password'],
  validate: (req) => typeof req.body?.current_password === 'string' && req.body.current_password.length > 0 && req.body.current_password.length <= 256 ? null : { message: 'Enter your current password.' }
});
function authenticateLink(req, res, next) { return req.body.intent === 'link' ? auth(req, res, next) : next(); }

router.get('/providers', controller.providers);
router.post('/google/challenge', sameOrigin, authRateLimit(), challengeContract, authenticateLink, controller.challenge);
router.post('/google/credential', sameOrigin, authRateLimit(), credentialContract, authenticateLink, controller.credential);
router.get('/google/link', auth, controller.linkStatus);
router.delete('/google/link', sameOrigin, authRateLimit(), auth, passwordContract, controller.unlink);

module.exports = router;
