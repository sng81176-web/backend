const express = require('express');
const router = express.Router();
const { protect, authorize, checkPermission } = require('../middleware/auth');
const transactionController = require('../controllers/transactionController');

// Require authentication for all transaction routes
router.use(protect);

// Employee self-service Advance History & Admin Advance Management (registered before /:id)
router.get('/my-advances', transactionController.getMyAdvances);
router.get('/employee-advance-summary/:employeeId', transactionController.getEmployeeAdvanceSummaryHandler);
router.post('/employee-advance', authorize('ADMIN', 'SUPER_ADMIN'), transactionController.createEmployeeAdvance);
router.get('/client-advances', authorize('ADMIN', 'SUPER_ADMIN'), transactionController.getClientAdvances);
router.post('/client-advance', authorize('ADMIN', 'SUPER_ADMIN'), transactionController.createClientAdvance);
router.post('/:id/partial-payment', authorize('ADMIN', 'SUPER_ADMIN'), transactionController.recordPartialPayment);

// Summary, Employee-wise Aggregation & Export endpoints
router.get('/summary', checkPermission('transactions', 'view'), transactionController.getTransactionSummary);
router.get('/employee-summary', checkPermission('transactions', 'view'), transactionController.getEmployeeWisePaymentSummary);
router.get('/employee-summary/:employeeId', checkPermission('transactions', 'view'), transactionController.getEmployeePaymentDetails);
router.get('/client-summary', checkPermission('transactions', 'view'), transactionController.getClientWisePaymentSummary);
router.get('/client-summary/:clientKey', checkPermission('transactions', 'view'), transactionController.getClientPaymentDetails);
router.get('/export', checkPermission('transactions', 'export'), transactionController.exportTransactions);

// Specific transaction timeline & recovery settings
router.get('/:id/timeline', checkPermission('transactions', 'view'), transactionController.getTransactionTimeline);
router.patch('/:id/recovery-settings', authorize('ADMIN', 'SUPER_ADMIN'), transactionController.updateAdvanceRecoverySettings);

// Refund transaction
router.post('/:id/refund', checkPermission('transactions', 'edit'), transactionController.refundTransaction);

// CRUD routes
router.get('/', checkPermission('transactions', 'view'), transactionController.getTransactions);
router.get('/:id', checkPermission('transactions', 'view'), transactionController.getTransactionById);
router.post('/', checkPermission('transactions', 'create'), transactionController.createTransaction);
router.patch('/:id', checkPermission('transactions', 'edit'), transactionController.updateTransaction);
router.delete('/:id', checkPermission('transactions', 'delete'), transactionController.deleteTransaction);

module.exports = router;
