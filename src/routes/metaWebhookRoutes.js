const express = require('express');
const router = express.Router();
const metaController = require('../controllers/metaController');

// Public Meta Webhook endpoints (verified via hub.verify_token and X-Hub-Signature-256)
router.get('/', metaController.verifyMetaWebhook);
router.post('/', metaController.handleMetaWebhook);

module.exports = router;
