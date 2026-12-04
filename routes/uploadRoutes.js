const express = require('express');
const multer = require('multer');
const { randomUUID } = require('node:crypto');
const path = require('path');
const fs = require('fs');
const pool = require('../config/db');
const { sanitizeUploadName, secureMulterOptions, validateUploadedFile } = require('../middleware/uploadSecurity');
const { requireAnyPermission } = require('../middleware/authorizationMiddleware');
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

function uploadFailure(res, error) {
  if (error.code === 'RFQ_NOT_FOUND') return res.status(404).json({ message: error.message, code: error.code });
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
      authorizeWrite: db => assertRfqAttachmentAccess(db, req.user, rfqId, { lock: true })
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
