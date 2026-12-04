import { Router } from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.middleware';
import { billingRateLimit } from '../middleware/rateLimit.middleware';
import {
  getBillingCatalog,
  getBillingBalance,
  postChangePlan,
  postCreatePurchaseIntent,
  postSubmitBillingPayment,
} from '../controllers/billing.controller';
import {
  requirePlatformAdmin,
  getAdminBillingStats,
  getAdminBillingUsers,
  postAdminGrantCredits,
  postAdminChangePlan,
  postAdminAdjustBalance,
  postAdminRunJobs,
  getAdminBillingPayments,
  postAdminApprovePayment,
  postAdminRejectPayment,
  postAdminRefundPayment,
} from '../controllers/adminBilling.controller';
import {
  getAdminUserActivity,
  getAdminUserActivityDetail,
} from '../controllers/adminActivity.controller';

export const billingRouter = Router();

// Public catalog (plans & top-up packs; strictly NO per-verification cost)
billingRouter.get('/catalog', billingRateLimit, getBillingCatalog);

// Tenant balance & billing actions
billingRouter.get('/balance', requireAuth, billingRateLimit, getBillingBalance);
billingRouter.post('/change-plan', requireAuth, requireAdmin, billingRateLimit, postChangePlan);
billingRouter.post('/intent', requireAuth, requireAdmin, billingRateLimit, postCreatePurchaseIntent);
billingRouter.post('/pay', requireAuth, requireAdmin, billingRateLimit, postSubmitBillingPayment);

// Platform admin tools
export const adminBillingRouter = Router();
adminBillingRouter.use(requirePlatformAdmin, billingRateLimit);
adminBillingRouter.get('/stats', getAdminBillingStats);
adminBillingRouter.get('/users', getAdminBillingUsers);
adminBillingRouter.get('/activity', getAdminUserActivity);
adminBillingRouter.get('/activity/:userId', getAdminUserActivityDetail);
adminBillingRouter.get('/payments', getAdminBillingPayments);
adminBillingRouter.post('/payments/:id/approve', postAdminApprovePayment);
adminBillingRouter.post('/payments/:id/reject', postAdminRejectPayment);
adminBillingRouter.post('/payments/:id/refund', postAdminRefundPayment);
adminBillingRouter.post('/grant', postAdminGrantCredits);
adminBillingRouter.post('/change-plan', postAdminChangePlan);
adminBillingRouter.post('/adjust', postAdminAdjustBalance);
adminBillingRouter.post('/run-jobs', postAdminRunJobs);
