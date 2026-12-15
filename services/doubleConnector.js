'use strict';
const { createHash, createHmac, timingSafeEqual } = require('node:crypto');
const { canManageAutomationGroups } = require('./automationNoticeAccess');
const { hasPermission } = require('./authorizationService');
const { isStepUpFresh } = require('./stepUpService');
const urls = require('../config/urls');

const endpoint = '/api/integrations/double/mcp';
let lastToolCallAt = null;

// A dedicated, environment-specific key only signs this read-only credential.
// It never leaves the server. Alternatively, verify a separately managed digest.
function configuration() {
  const key = process.env.VV_DOUBLE_MCP_SIGNING_KEY || '';
  const hash = process.env.VV_DOUBLE_MCP_TOKEN_SHA256 || '';
  if (process.env.VV_DOUBLE_MCP_ENABLED !== 'true' || Boolean(key) === Boolean(hash)) return null;
  if (!/^[0-9a-f]{64}$/.test(key || hash)) return null;
  if (hash) return { digest: Buffer.from(hash, 'hex') };
  const token = createHmac('sha256', Buffer.from(key, 'hex'))
    .update('voxel-veda:public-rfq:v1:' + urls.app).digest('hex');
  return { token, digest: createHash('sha256').update(token).digest() };
}

function verifyCredential(value) {
  const config = configuration();
  if (!config) return 'disabled';
  const match = /^Bearer ([A-Za-z0-9_-]{43,128})$/i.exec(value || '');
  return match && timingSafeEqual(createHash('sha256').update(match[1]).digest(), config.digest)
    ? 'verified' : 'unauthorized';
}

function toolSucceeded() {
  lastToolCallAt = new Date().toISOString();
}

function requireAdministrator(req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  if (!['admin', 'super_admin'].includes(req.user?.role) || !canManageAutomationGroups(req)) {
    return res.status(403).json({ message: 'Administrator session required.' });
  }
  return next();
}

function canAccessToken(req) {
  const { role, permissions, permission_boundary } = req.user;
  return hasPermission({ role, permissions, permission_boundary }, 'MANAGE_API_TOKENS');
}

function status(req, res) {
  const config = configuration();
  return res.json({
    enabled: Boolean(config), canCopyToken: Boolean(config?.token) && canAccessToken(req),
    hubManaged: Boolean(config?.token),
    endpoint: urls.absolute(endpoint), lastToolCallAt: config ? lastToolCallAt : null
  });
}

function copyToken(audit) {
  return async (req, res) => {
    const origin = req.headers?.origin;
    const fetchSite = req.headers?.['sec-fetch-site'];
    if (!canAccessToken(req) || (origin !== undefined && origin !== urls.app) ||
        (fetchSite !== undefined && fetchSite !== 'same-origin')) {
      return res.status(403).json({ message: 'Use the Hub with token management permission.' });
    }
    const token = configuration()?.token;
    if (!token) return res.status(409).json({ message: 'No Hub-managed connector token is available.' });
    if (!isStepUpFresh(req.session)) return res.status(403).json({ message: 'Verification required.' });
    try {
      await audit({
        actorId: req.user.id, sessionId: req.session.id, requestId: req.requestId,
        ipAddress: req.ip, action: 'DOUBLE_CONNECTOR_CREDENTIAL_ACCESSED', module: 'settings',
        recordType: 'integration', recordId: 'double-rfq'
      });
    } catch {
      return res.status(503).json({ message: 'Could not record access. No token was issued.' });
    }
    return res.json({ token });
  };
}

module.exports = { verifyCredential, toolSucceeded, requireAdministrator, status, copyToken };
