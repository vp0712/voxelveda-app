const express = require('express');
const multer = require('multer');
const { randomUUID } = require('node:crypto');
const path = require('path');
const fs = require('fs');
const pool = require('../config/db');
const { sanitizeUploadName, secureMulterOptions, validateUploadedFile } = require('../middleware/uploadSecurity');
const { requireAnyPermission } = require('../middleware/authorizationMiddleware');
const { hasPermission, parsePermissions } = require('../services/authorizationService');
const { canUseSession, hasLiveSession, lockSecurityAccount } = require('../services/accountSecurityProofService');
const { registerDocument } = require('../services/documentSecurityService');
const { findRfqRecord } = require('../services/customerRecordScope');

const router = express.Router();

const uploadDir = path.join(__dirname, '..', 'uploads', 'rfqs');

if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const safeName = sanitizeUploadName(file.originalname);
    cb(null, `rfq_${req.rfqAttachmentRecordId}_${randomUUID()}_${safeName}`);
  }
});

const upload = multer(secureMulterOptions(storage, 12));

async function removeUploadedFile(file) {
  if (file?.path) await fs.promises.unlink(file.path).catch(() => {});
}

async function assertRfqAttachmentAccess(db, user, id, options) {
  const record = await findRfqRecord(db, user, id, options);
  if (!record || Number(record.deleted)) throw Object.assign(new Error('RFQ not found'), { status: 404, code: 'RFQ_NOT_FOUND' });
}

function credentialRevoked() {
  return Object.assign(new Error('Your authentication is no longer valid.'), { status: 401, code: 'AUTH_SESSION_REVOKED' });
}

function editPermissionDenied() {
  return Object.assign(new Error('Access denied: this action is not permitted'), { status: 403, code: 'PERMISSION_DENIED' });
}

async function currentRfqEditor(db, req) {
  // A transfer and malware scan can outlive the authorization at intake.
  // Lock the current account and credential until this upload is committed.
  const account = await lockSecurityAccount(db, req.user.id);
  if (!canUseSession(account)) throw credentialRevoked();
  if (String(account.role || 'staff').trim().toLowerCase() !== String(req.user.role || 'staff').trim().toLowerCase()) {
    throw editPermissionDenied();
  }

  const editor = { ...req.user, ...account, temporary_permissions: [], break_glass_permissions: [] };
  if (req.authType === 'api_token') {
    const [[token]] = await db.query(`SELECT scopes_json FROM user_api_tokens
      WHERE id=? AND user_id=? AND revoked_at IS NULL AND expires_at>NOW() FOR UPDATE`, [req.apiTokenId, account.id]);
    if (!token) throw credentialRevoked();
    editor.permission_boundary = parsePermissions(token.scopes_json);
    if (!editor.permission_boundary.length) throw editPermissionDenied();
  } else {
    if (!await hasLiveSession(db, account, req.session?.id)) throw credentialRevoked();
    if (!hasPermission(editor, 'EDIT_RFQS') && req.user.temporary_permissions?.length) {
      const [grants] = await db.query(`SELECT permission_name FROM privileged_access_requests
        WHERE user_id=? AND status='ACTIVE' AND starts_at<=NOW() AND expires_at>NOW() FOR UPDATE`, [account.id]);
      editor.temporary_permissions = grants.map(grant => grant.permission_name);
    }
    if (!hasPermission(editor, 'EDIT_RFQS') && req.user.break_glass_permissions?.length) {
      const [grants] = await db.query(`SELECT permissions_json FROM break_glass_requests WHERE beneficiary_user_id=?
        AND status='ACTIVE' AND activated_at IS NOT NULL AND expires_at>NOW() FOR UPDATE`, [account.id]);
      editor.break_glass_permissions = grants.flatMap(grant => parsePermissions(grant.permissions_json));
    }
  }
  if (!hasPermission(editor, 'EDIT_RFQS')) throw editPermissionDenied();
  return editor;
}

function uploadFailure(res, error) {
  if (['RFQ_NOT_FOUND', 'AUTH_SESSION_REVOKED', 'PERMISSION_DENIED'].includes(error.code)) {
    return res.status(error.status).json({ message: error.message, code: error.code });
  }
  console.error('RFQ attachment upload failed:', error.code || error.name);
  return res.status(500).json({ message: 'Upload failed' });
}

async function authorizeRfqAttachment(req, res, next) {
  const rawId = req.params.id;
  const id = Number(rawId);
  if (!/^\d+$/.test(rawId) || !Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ message: 'A valid RFQ ID is required', code: 'RFQ_VALIDATION_ERROR' });
  }
  try {
    await assertRfqAttachmentAccess(pool, req.user, id);
    req.rfqAttachmentRecordId = id;
    return next();
  } catch (error) {
    return uploadFailure(res, error);
  }
}

router.post('/rfq/:id', requireAnyPermission('EDIT_RFQS'), authorizeRfqAttachment, upload.single('file'), validateUploadedFile, async (req, res) => {
  try {
    const rfqId = req.rfqAttachmentRecordId;

    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded' });
    }

    const document = await registerDocument({
      module: 'rfq', recordType: 'rfq', recordId: rfqId,
      uploadedBy: req.user.id, file: req.file, classification: 'CONFIDENTIAL',
      authorizeWrite: async db => assertRfqAttachmentAccess(db, await currentRfqEditor(db, req), rfqId, { lock: true })
    });

    res.json({
      message: 'File uploaded successfully',
      file: {
        original_name: req.file.originalname,
        id: document.id,
        classification: document.classification,
        scan_status: document.scan_status,
        download_url: document.download_url
      }
    });
  } catch (error) {
    if (!error.preserveUpload) await removeUploadedFile(req.file);
    return uploadFailure(res, error);
  }
});

module.exports = router;
