'use strict';

const pool = require('../config/db');
const { customerScoped, normaliseEmail } = require('../services/customerRecordScope');
const { logAudit } = require('../services/auditService');
const identity = require('../services/customerIdentityService');

function errorResponse(res, error) {
  if (error.statusCode) return res.status(error.statusCode).json({ message: error.message, code: error.code });
  console.error('Customer identity operation failed', error.code || error.name);
  return res.status(503).json({ message: 'Customer verification is temporarily unavailable. Try again later.', code: 'CUSTOMER_IDENTITY_UNAVAILABLE' });
}

function ownSession(req, res, next) {
  if (!req.session?.id || req.authType === 'api_token' || req.securityContext?.impersonation || req.securityContext?.breakGlass) {
    return res.status(403).json({ message: 'Sign in to your own account for customer verification.' });
  }
  next();
}

exports.ownSession = ownSession;
exports.status = async (req, res) => {
  try { return res.set('Cache-Control', 'no-store').json(await identity.mailboxStatus(pool, req.user)); }
  catch (error) { return errorResponse(res, error); }
};

exports.requestCode = async (req, res) => {
  try {
    const { email, code } = await identity.issueMailboxCode(req.user.id);
    const { sendMail } = require('../services/emailService');
    await sendMail({ to: email, subject: 'Verify your Voxel Veda account email',
      text: `Your Voxel Veda email verification code is ${code}\n\nEnter it on the Security page within 20 minutes while signed in to your account. If you did not request this code, ignore this email.` });
    return res.status(202).json({ message: 'Verification email accepted for delivery. Enter the code from your inbox.' });
  } catch (error) { return errorResponse(res, error); }
};

exports.verifyCode = async (req, res) => {
  try {
    if (!await identity.verifyMailboxCode(req.user.id, String(req.body.code || '').trim())) {
      return res.status(400).json({ message: 'This code is invalid or expired. Request a new code if needed.', code: 'CUSTOMER_EMAIL_CODE_INVALID' });
    }
    return res.json({ message: 'Account email verified. An administrator can now link your customer record.' });
  } catch (error) { return errorResponse(res, error); }
};

exports.adminStatus = async (req, res) => {
  try {
    const userId = Number(req.params.id);
    if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ message: 'Choose an account.' });
    const [[user]] = await pool.query('SELECT id,email,role FROM users WHERE id=? AND deleted_at IS NULL', [userId]);
    if (!user || !customerScoped(user)) return res.status(404).json({ message: 'Customer account not found.' });
    const [[link]] = await pool.query('SELECT customer_id FROM customer_account_links WHERE user_id=?', [userId]);
    const status = await identity.mailboxStatus(pool, user);
    const options = status.email_verified ? await identity.customerLinkCandidates(pool, normaliseEmail(user.email)) : { candidates: [], ambiguous: false };
    return res.set('Cache-Control', 'no-store').json({ ...status, ...options, saved_customer_id: link?.customer_id || null });
  } catch (error) { return errorResponse(res, error); }
};

function manageLink(unlink) {
  return async (req, res) => {
    try {
      const userId = Number(req.params.id), customerId = Number(req.body?.customer_id);
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
      if (!Number.isSafeInteger(userId) || userId < 1 || userId === Number(req.user.id) ||
        (!unlink && (!Number.isSafeInteger(customerId) || customerId < 1)) || !reason || reason.length > 255) {
        return res.status(400).json({ message: 'Choose another customer account and provide a reason of up to 255 characters.' });
      }
      await identity.transaction(async db => {
        if (unlink) {
          const [[user]] = await db.query('SELECT role FROM users WHERE id=? AND deleted_at IS NULL FOR UPDATE', [userId]);
          if (!customerScoped(user)) throw Object.assign(new Error('Customer account not found.'), { statusCode: 404 });
          const [result] = await db.query('DELETE FROM customer_account_links WHERE user_id=?', [userId]);
          if (!result.affectedRows) return;
        } else if (!await identity.linkCustomerAccount(db, userId, customerId, req.user.id)) return;
        await logAudit(db, { actorId: req.user.id, action: unlink ? 'CUSTOMER_ACCOUNT_UNLINKED' : 'CUSTOMER_ACCOUNT_LINKED',
          module: 'security', recordType: 'user', recordId: userId, oldValue: null,
          newValue: { customer_id: unlink ? null : customerId, reason }, ipAddress: req.ip, userAgent: req.get('user-agent') });
      });
      return res.json({ message: unlink ? 'Customer account access link removed.' : 'Verified customer account linked.' });
    } catch (error) { return errorResponse(res, error); }
  };
}

exports.adminLink = manageLink(false);
exports.adminUnlink = manageLink(true);
