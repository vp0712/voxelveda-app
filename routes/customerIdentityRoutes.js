'use strict';

const router = require('express').Router();
const auth = require('../middleware/auth');
const { authRateLimit } = require('../middleware/securityMiddleware');
const { bodyContract } = require('../middleware/requestContractMiddleware');
const identity = require('../controllers/customerIdentityController');

router.get('/', auth, identity.ownSession, identity.status);
router.post('/request', authRateLimit(), auth, identity.ownSession, bodyContract([], { allowEmpty: true }), identity.requestCode);
router.post('/verify', authRateLimit(), auth, identity.ownSession, bodyContract(['code'], { required: ['code'] }), identity.verifyCode);

module.exports = router;
