const pool = require('../config/db');
const { RESUME_TYPE, getRequestToken, getSessionCredential, hasSessionCookie, setAccessCookie, clearSessionCookie } = require('../utils/session');
const { ensureUserLifecycleSchema } = require('../services/userLifecycleService');
const { ensureSecuritySchema } = require('../services/securitySchema');
const { logSecurityEvent, validateSession } = require('../services/sessionService');
const { requiresMfa } = require('../services/mfaService');
const { authenticateApiToken, isApiToken } = require('../services/apiTokenService');
const { loadBreakGlassPermissions, parseJsonArray, resolveImpersonation } = require('../services/securityContextService');
const { isStepUpFresh } = require('../services/stepUpService');

function parsePermissions(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;

  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function attachCustomerIdentity(user) {
  const { hasCustomerCommercialGrant } = require('../services/authorizationService');
  if (hasCustomerCommercialGrant(user)) {
    user.customerIdentity = await require('../services/customerIdentityService').resolveCustomerIdentity(pool, user.id);
  }
}

module.exports = async (req, res, next) => {
  try {
    const token = getRequestToken(req);

    if (!token && !hasSessionCookie(req)) {
      clearSessionCookie(req, res);
      return res.status(401).json({
        message: 'Authentication required',
        code: 'AUTH_REQUIRED'
      });
    }

    if (!process.env.JWT_SECRET) {
      return res.status(500).json({
        message: 'JWT_SECRET missing in server .env'
      });
    }

    if (isApiToken(token)) {
      const integration = await authenticateApiToken(token, req);
      if (!integration) return res.status(401).json({ message: 'API token is invalid, expired or revoked', code: 'API_TOKEN_INVALID' });
      req.user = integration.user;
      req.authType = 'api_token';
      req.apiTokenId = integration.tokenId;
      req.session = null;
      await attachCustomerIdentity(req.user);
      return next();
    }

    const credential = getSessionCredential(req, process.env.JWT_SECRET);
    if (!credential) {
      clearSessionCookie(req, res);
      return res.status(401).json({ message: 'Your session has ended. Please sign in again.', code: 'AUTH_SESSION_EXPIRED' });
    }

    await ensureUserLifecycleSchema();
    await ensureSecuritySchema();
    const { decoded } = credential;
    const session = await validateSession(credential.token, decoded);
    if (!session) {
      clearSessionCookie(req, res);
      return res.status(401).json({ message: 'Your session has ended. Please sign in again.', code: 'AUTH_SESSION_EXPIRED' });
    }

    const [[freshUser]] = await pool.query(
      `SELECT id, email, username, role, permissions, active, account_status, session_version, mfa_enabled
       FROM users
       WHERE id = ? AND deleted_at IS NULL
       LIMIT 1`,
      [decoded.id]
    );

    const blocked = ['INVITED', 'PASSWORD_RESET_REQUIRED', 'LOCKED', 'SUSPENDED', 'DISABLED', 'TERMINATED'];
    if (!freshUser || Number(freshUser.active) === 0 || blocked.includes(String(freshUser.account_status).toUpperCase()) || Number(freshUser.session_version) !== Number(session.session_version)) {
      clearSessionCookie(req, res);
      return res.status(401).json({
        message: 'Your session is no longer valid. Please sign in again.',
        code: 'AUTH_SESSION_REVOKED'
      });
    }

    req.user = {
      id: decoded.id,
      email: freshUser.email || decoded.email,
      username: freshUser.username || decoded.username,
      role: String(freshUser.role || decoded.role || 'staff').trim().toLowerCase(),
      permissions: parsePermissions(freshUser.permissions),
      temporary_permissions: [],
      break_glass_permissions: []
    };
    try {
      const [temporary] = await pool.query("SELECT permission_name FROM privileged_access_requests WHERE user_id=? AND status='ACTIVE' AND starts_at<=NOW() AND expires_at>NOW()", [freshUser.id]);
      req.user.temporary_permissions = temporary.map((grant) => grant.permission_name);
    } catch (error) {
      if (error?.code !== 'ER_NO_SUCH_TABLE') throw error;
    }
    req.session = {
      id: session.id,
      assuranceLevel: Number(session.assurance_level || 1),
      stepUpVerifiedAt: session.step_up_verified_at || null,
      stepUpMethod: session.step_up_method || null
    };
    if (!isStepUpFresh(req.session)) req.session.assuranceLevel = Math.min(req.session.assuranceLevel, 2);

    const mfaRequired = requiresMfa(req.user.role) || Number(freshUser.mfa_enabled) === 1;
    if (mfaRequired && req.session.assuranceLevel < 2) {
      const setupRequired = Number(freshUser.mfa_enabled) !== 1;
      const setupPaths = ['/api/auth/mfa/status', '/api/auth/mfa/enroll/start', '/api/auth/mfa/enroll/confirm'];
      if (!(setupRequired && setupPaths.includes(req.originalUrl.split('?')[0]))) {
        return res.status(403).json({ message: 'Multi-factor authentication is required', code: 'MFA_REQUIRED', setup_required: setupRequired });
      }
    }

    if (req.authType !== 'api_token') {
      const breakGlass = await loadBreakGlassPermissions(freshUser.id);
      req.user.break_glass_permissions = breakGlass.permissions;
      if (breakGlass.permissions.length) {
        req.securityContext = {
          ...(req.securityContext || {}),
          breakGlass: true,
          breakGlassRequestIds: breakGlass.requestIds,
          breakGlassExpiresAt: breakGlass.expiresAt
        };
        res.setHeader('X-Break-Glass-Active', 'true');
        await logSecurityEvent({
          actorId: freshUser.id, targetUserId: freshUser.id, sessionId: req.session.id,
          eventType: 'BREAK_GLASS_ACCESS_USED', req,
          metadata: { request_ids: breakGlass.requestIds, method: req.method, path: String(req.originalUrl || '').split('?')[0] }
        });
      }

      const impersonation = await resolveImpersonation(req, req.user, req.session);
      if (impersonation) {
        if (req.securityContext?.breakGlass) {
          return res.status(403).json({ message: 'Break-glass access and impersonation cannot be combined', code: 'DELEGATED_CONTEXT_CONFLICT' });
        }
        const actor = { ...req.user };
        req.actorUser = actor;
        req.user = {
          id: impersonation.target_user_id,
          email: impersonation.email,
          username: impersonation.username,
          role: String(impersonation.role || 'staff').toLowerCase(),
          permissions: parseJsonArray(impersonation.permissions),
          temporary_permissions: [],
          break_glass_permissions: []
        };
        req.securityContext = {
          impersonation: true,
          impersonationId: impersonation.id,
          actorUserId: actor.id,
          targetUserId: impersonation.target_user_id,
          expiresAt: impersonation.expires_at
        };
        res.setHeader('X-Impersonation-Active', 'true');
        res.setHeader('X-Impersonation-Mode', 'read-only');
        await logSecurityEvent({
          actorId: actor.id, targetUserId: impersonation.target_user_id, sessionId: req.session.id,
          eventType: 'IMPERSONATION_ACCESS_USED', req,
          metadata: { impersonation_id: impersonation.id, method: req.method, path: String(req.originalUrl || '').split('?')[0] }
        });
      }
    }

    await attachCustomerIdentity(req.user);
    if (credential.type === RESUME_TYPE) setAccessCookie(req, res, credential, process.env.JWT_SECRET);
    next();
  } catch (err) {
    if (err?.statusCode === 403) {
      return res.status(403).json({ message: err.message, code: err.code || 'SECURITY_CONTEXT_REJECTED' });
    }
    console.error('AUTH MIDDLEWARE ERROR:', err?.code || err?.message || err);
    return res.status(503).json({
      message: 'Authentication service is temporarily unavailable',
      code: 'AUTH_SERVICE_UNAVAILABLE'
    });
  }
};
