import { Router } from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.middleware';
import { billingRateLimit } from '../middleware/rateLimit.middleware';
import {
  getBillingCatalog,
  getBillingBalance,
  postChangePlan,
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
} from '../controllers/adminBilling.controller';

export const billingRouter = Router();

// Public catalog (plans & top-up packs; strictly NO per-verification cost)
billingRouter.get('/catalog', billingRateLimit, getBillingCatalog);

// Tenant balance & billing actions
billingRouter.get('/balance', requireAuth, billingRateLimit, getBillingBalance);
billingRouter.post('/change-plan', requireAuth, requireAdmin, billingRateLimit, postChangePlan);
billingRouter.post('/pay', requireAuth, requireAdmin, billingRateLimit, postSubmitBillingPayment);

// Platform admin tools
export const adminBillingRouter = Router();
adminBillingRouter.use(requirePlatformAdmin, billingRateLimit);
adminBillingRouter.get('/stats', getAdminBillingStats);
adminBillingRouter.get('/users', getAdminBillingUsers);
adminBillingRouter.post('/grant', postAdminGrantCredits);
adminBillingRouter.post('/change-plan', postAdminChangePlan);
adminBillingRouter.post('/adjust', postAdminAdjustBalance);
adminBillingRouter.post('/run-jobs', postAdminRunJobs);
