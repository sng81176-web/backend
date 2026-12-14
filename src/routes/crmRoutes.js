const express = require('express');
const router = express.Router();
const crmController = require('../controllers/crmController');
const metaController = require('../controllers/metaController');
const { protect, checkPermission } = require('../middleware/auth');
const { handleUpload, uploadConfig } = require('../middleware/upload');

// Public OAuth callback (verified via signed state JWT)
router.get('/meta/oauth-callback', metaController.handleMetaOAuthCallback);

router.use(protect);

// Meta (Facebook & Instagram Lead Ads) Account Connection & Sync
router.get('/meta/oauth-url', checkPermission('crm_leads', 'edit'), metaController.getMetaOAuthUrl);
router.get('/meta/accounts', checkPermission('crm_leads', 'view'), metaController.getConnectedAccounts);
router.patch('/meta/accounts/:id', checkPermission('crm_leads', 'edit'), metaController.updateConnectedAccount);
router.post('/meta/accounts/:id/sync', checkPermission('crm_leads', 'edit'), metaController.syncPageLeads);
router.delete('/meta/accounts/:id', checkPermission('crm_leads', 'edit'), metaController.disconnectAccount);

// Leads (all attachments saved to Google Drive -> CRM Files)
router.get('/leads', checkPermission('crm_leads', 'view'), crmController.getLeads);
router.post('/leads', checkPermission('crm_leads', 'create'), handleUpload('attachments', uploadConfig.MAX_UPLOAD_FILES), crmController.createLead);
router.put('/leads/:id', checkPermission('crm_leads', 'edit'), handleUpload('attachments', uploadConfig.MAX_UPLOAD_FILES), crmController.updateLead);
router.patch('/leads/:id', checkPermission('crm_leads', 'edit'), handleUpload('attachments', uploadConfig.MAX_UPLOAD_FILES), crmController.updateLead);
router.patch('/leads/:id/status', checkPermission('crm_leads', 'edit'), crmController.updateLead);
router.get('/leads/:id/history', checkPermission('crm_leads', 'view'), crmController.getLeadHistory);
router.post('/leads/:id/attachments', checkPermission('crm_leads', 'edit'), handleUpload('attachments', uploadConfig.MAX_UPLOAD_FILES), crmController.uploadLeadAttachments);
router.delete('/leads/:id/attachments/:attachmentId', checkPermission('crm_leads', 'edit'), crmController.deleteLeadAttachment);
router.delete('/leads/:id', checkPermission('crm_leads', 'delete'), crmController.deleteLead);
router.post('/leads/:id/convert-to-client', checkPermission('crm_leads', 'edit'), crmController.convertLeadToClient);

// Follow-ups
router.get('/follow-ups', checkPermission('crm_followups', 'view'), crmController.getFollowUps);
router.post('/follow-ups', checkPermission('crm_followups', 'create'), crmController.createFollowUp);
router.patch('/follow-ups/:id/status', checkPermission('crm_followups', 'edit'), crmController.updateFollowUpStatus);

// Consultations / Appointments
router.get('/consultations', checkPermission('crm_consultations', 'view'), crmController.getConsultations);
router.post('/consultations', checkPermission('crm_consultations', 'create'), crmController.createConsultation);
router.patch('/consultations/:id/status', checkPermission('crm_consultations', 'edit'), crmController.updateConsultationStatus);

// Sales Pipeline & conversion rates
router.get('/sales-pipeline', checkPermission('crm_pipeline', 'view'), crmController.getSalesPipeline);

module.exports = router;
