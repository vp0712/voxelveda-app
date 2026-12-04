const bcrypt = require('bcryptjs');
const pool = require('../config/db');
const { activePermissionProjection, effectivePermissions } = require('../services/authorizationService');
const { getSessionCredential, hasSessionCookie, clearSessionCookie, setMfaChallengeCookie, clearMfaChallengeCookie,
  MFA_CHALLENGE_SECONDS } = require('../utils/session');
const { ensureUserLifecycleSchema } = require('../services/userLifecycleService');
const { ensureSecuritySchema } = require('../services/securitySchema');
const { revokeSession, logSecurityEvent } = require('../services/sessionService');
const { validatePassword } = require('../services/passwordPolicy');
const { createAuthenticatedSession } = require('../services/authSessionService');
const { issueLoginChallenge, requiresMfa } = require('../services/mfaService');
const { canSignIn } = require('../services/accountSecurityProofService');
const deviceNotices = require('../services/deviceNoticeService');

function normalizeRole(role) {
  return String(role || 'staff').trim().toLowerCase();
}

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

function publicUsernameFromEmail(email) {
  const base = String(email || '')
    .split('@')[0]
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '_')
    .slice(0, 42) || 'customer';
  return `${base}_${require('node:crypto').randomBytes(6).toString('hex')}`;
}

exports.login = async (req, res) => {
  try {
    await ensureUserLifecycleSchema();
    await ensureSecuritySchema();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    if (!email || !password) {
      return res.status(400).json({ message: 'Email and password required' });
    }

    const [rows] = await pool.query(
      `SELECT id, name, username, email, password, role, permissions, active,
              account_status, locked_until > NOW() AS login_locked, session_version, password_reset_required, mfa_enabled
       FROM users
       WHERE (LOWER(email) = ? OR LOWER(username) = ?)
         AND deleted_at IS NULL
       LIMIT 1`,
      [email, email]
    );

    if (!rows.length) {
      await logSecurityEvent({ eventType: 'LOGIN_FAILURE', result: 'DENIED', req, metadata: { reason: 'INVALID_CREDENTIALS' } });
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    const user = rows[0];

    if (!canSignIn(user)) {
      await logSecurityEvent({ targetUserId: user.id, eventType: 'LOGIN_FAILURE', result: 'DENIED', req, metadata: { reason: 'ACCOUNT_UNAVAILABLE' } });
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    const passwordMatch = await bcrypt.compare(password, user.password);

    if (!passwordMatch) {
      // InnoDB serializes this update. Compute the lock from the incremented
      // value so requests comparing the same password snapshot cannot lose attempts.
      await pool.query(`UPDATE users SET failed_login_count = LEAST(failed_login_count + 1, 1000000),
        locked_until = CASE WHEN failed_login_count >= 10 THEN
          DATE_ADD(NOW(), INTERVAL LEAST(60, POW(2, LEAST(6, FLOOR((failed_login_count - 10) / 2)))) MINUTE)
          ELSE locked_until END
        WHERE id = ? AND session_version = ? AND active = 1 AND deleted_at IS NULL
          AND UPPER(COALESCE(NULLIF(TRIM(account_status), ''), 'ACTIVE')) IN ('ACTIVE', 'MFA_SETUP_REQUIRED')`, [user.id, user.session_version]);
      const [[current]] = await pool.query('SELECT locked_until > NOW() AS login_locked FROM users WHERE id = ? AND session_version = ?', [user.id, user.session_version]);
      await logSecurityEvent({ targetUserId: user.id, eventType: 'LOGIN_FAILURE', result: 'DENIED', req, metadata: { reason: 'INVALID_CREDENTIALS', temporary_lock: Boolean(current?.login_locked) } });
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    const sessionUser = {
      id: user.id,
      name: user.name || 'User',
      username: user.username || user.email,
      email: user.email,
      role: normalizeRole(user.role),
      permissions: activePermissionProjection(user.permissions),
      session_version: Number(user.session_version || 1)
    };

    if (Number(user.mfa_enabled) === 1 || requiresMfa(user.role)) {
      const setupRequired = Number(user.mfa_enabled) !== 1;
      const challengeToken = await issueLoginChallenge(user.id, setupRequired ? 'MFA_SETUP' : 'MFA_VERIFY', req, user.session_version);
      if (!challengeToken) return res.status(401).json({ message: 'Invalid email or password' });
      clearSessionCookie(req, res);
      setMfaChallengeCookie(req, res, challengeToken);
      await logSecurityEvent({ actorId: user.id, targetUserId: user.id, eventType: setupRequired ? 'MFA_SETUP_REQUIRED' : 'MFA_CHALLENGE_ISSUED', req });
      return res.status(202).json({
        message: setupRequired ? 'Multi-factor authentication setup is required.' : 'Multi-factor authentication is required.',
        mfa_required: true,
        mfa_setup_required: setupRequired,
        challenge_token: challengeToken,
        expires_in: MFA_CHALLENGE_SECONDS
      });
    }

    const session = await createAuthenticatedSession({ user: sessionUser, req, res, assuranceLevel: 1 });
    if (!session) return res.status(401).json({ message: 'Invalid email or password' });
    clearMfaChallengeCookie(req, res);
    try {
      await pool.query('UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = NOW() WHERE id = ? AND session_version = ?', [user.id, user.session_version]);
      await logSecurityEvent({ actorId: user.id, targetUserId: user.id, sessionId: session.sessionId, eventType: 'LOGIN_SUCCESS', req });
    } catch (error) { console.error('LOGIN_COMPLETION_TELEMETRY:', error?.code || 'UNAVAILABLE'); }

    res.json({
      message: 'Login successful',
      user: session.user,
      requires_password_change: Number(user.password_reset_required) === 1
    });
  } catch (err) {
    console.error('LOGIN ERROR:', err);
    res.status(500).json({
      message: 'Login failed'
    });
  }
};

exports.me = async (req, res) => {
  try {
    await ensureUserLifecycleSchema();
    if (!req.user || !req.user.id) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const [rows] = await pool.query(
      'SELECT id, name, username, email, role, permissions, active FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1',
      [req.user.id]
    );

    if (!rows.length) {
      return res.status(404).json({ message: 'User not found' });
    }

    const user = rows[0];
    const permissions = activePermissionProjection(user.permissions);

    res.json({
      user: {
        id: user.id,
        name: user.name || 'User',
        username: user.username || user.email,
        email: user.email,
        role: normalizeRole(user.role),
        permissions,
        effective_permissions: [...effectivePermissions({ ...req.user, role: user.role, permissions })],
        active: Number(user.active) !== 0
      }
    });
  } catch (err) {
    console.error('ME ERROR:', err);
    res.status(500).json({
      message: 'Failed to load user'
    });
  }
};

exports.customerRegister = async (req, res) => {
  try {
    await ensureUserLifecycleSchema();
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const confirmPrivacy = Boolean(req.body.confirm_privacy);

    if (!name || !email || !password) {
      return res.status(400).json({ message: 'Name, email and password are required' });
    }

    if (!isValidEmail(email)) {
      return res.status(400).json({ message: 'Valid email address is required' });
    }

    const passwordCheck = validatePassword(password, {
      email,
      name,
      username: email.split('@')[0]
    });
    if (!passwordCheck.valid) return res.status(400).json({ message: passwordCheck.errors[0] });

    if (!confirmPrivacy) {
      return res.status(400).json({ message: 'Please accept the privacy policy before creating an account' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const username = publicUsernameFromEmail(email);
    const role = 'viewer';
    const permissions = [];

    const { reserveAccountEmail, claimReservedAccountEmail, transaction } = require('../services/customerIdentityService');
    await transaction(async db => {
      await reserveAccountEmail(db, email);
      const [result] = await db.query(
        `INSERT INTO users (name, username, email, password, role, permissions, active, password_reset_required)
         VALUES (?, ?, ?, ?, ?, ?, 1, 0)`,
        [name, username, email, hashedPassword, role, JSON.stringify(permissions)]
      );
      await claimReservedAccountEmail(db, email, result.insertId);
    }, pool);

    res.json({
      message: 'Customer account created successfully. You can login now. Admin can add extra access if needed.'
    });
  } catch (err) {
    if (['ACCOUNT_EMAIL_EXISTS', 'ER_DUP_ENTRY'].includes(err.code)) {
      return res.status(409).json({ message: 'An account already exists for this email. Please sign in or contact admin.', code: 'ACCOUNT_EMAIL_EXISTS' });
    }
    console.error('CUSTOMER REGISTER ERROR:', err.code || err.name || 'UNKNOWN');
    res.status(500).json({
      message: 'Customer account registration failed'
    });
  }
};

exports.logout = async (req, res) => {
  try {
    const secret = process.env.JWT_SECRET;
    if (!secret && hasSessionCookie(req)) throw new Error('JWT_SECRET is missing');
    // An expired access token can revoke a session, but cannot authenticate a request.
    const credential = getSessionCredential(req, secret, { ignoreExpiration: true });
    if (credential && await revokeSession(credential.token, credential.decoded)) {
      const { id, jti } = credential.decoded;
      try {
        await deviceNotices.onLogout({ user: { id }, session: { id: jti }, headers: req.headers }, { all: false });
      } catch (error) {
        console.error('DEVICE NOTICE LOGOUT SYNC:', error?.code || error?.name || 'UNKNOWN');
      }
    }
    clearSessionCookie(req, res);
    clearMfaChallengeCookie(req, res);
    return res.json({ message: 'Logout successful' });
  } catch (error) {
    console.error('LOGOUT SERVICE UNAVAILABLE:', error?.code || error?.name || 'UNKNOWN');
    return res.status(503).json({ message: 'Sign out could not be confirmed. Please retry.', code: 'AUTH_SERVICE_UNAVAILABLE' });
  }
};
