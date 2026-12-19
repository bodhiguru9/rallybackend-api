const express = require('express');
const router = express.Router();
const { whatsappWebhook } = require('../controllers/whatsappBot/webhook.controller');

/**
 * WhatsApp events bot (Twilio inbound webhook)
 * POST /api/whatsapp/webhook
 * Public endpoint, protected by Twilio request-signature validation inside the controller.
 */
router.post('/webhook', whatsappWebhook);

module.exports = router;
