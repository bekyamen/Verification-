import { Request, Response } from 'express';
import { z } from 'zod';
import { AuthenticatedRequest } from '../types';
import { getPublicCatalog, BillingCycleMonths } from '../config/plans';
import { getOrganizationBalance } from '../services/quota.service';
import {
  createPurchaseIntent,
  schedulePlanChange,
  submitPaymentAndApply,
} from '../services/billing.service';
import { verifyInitData } from './miniapp.controller';
import prisma from '../utils/prisma';

const changePlanSchema = z.object({
  planCode: z.enum(['FREE', 'BASIC', 'BUSINESS']),
  billingCycleMonths: z.union([z.literal(1), z.literal(3), z.literal(12)]).optional(),
  initData: z.string().optional(),
});

const createIntentSchema = z.object({
  kind: z.enum(['SUBSCRIPTION', 'PLAN', 'TOPUP_PACK']),
  targetCode: z.string().trim().min(2).max(40),
  billingCycleMonths: z.union([z.literal(1), z.literal(3), z.literal(12)]).optional(),
  initData: z.string().optional(),
});

const submitPaymentSchema = z
  .object({
    kind: z.enum(['SUBSCRIPTION', 'PLAN', 'TOPUP_PACK']).optional(),
    targetCode: z.string().trim().min(2).max(40).optional(),
    billingCycleMonths: z.union([z.literal(1), z.literal(3), z.literal(12)]).optional(),
    provider: z.enum(['CBE', 'TELEBIRR']).default('CBE'),
    txnReference: z.string().trim().max(1000).optional(),
    proofText: z.string().trim().max(2000).optional(),
    purchaseIntentId: z.string().uuid().optional(),
    purchaseStartedAt: z.string().datetime().optional(),
    initData: z.string().optional(),
  })
  .refine((d) => Boolean((d.proofText && d.proofText.trim()) || (d.txnReference && d.txnReference.trim())), {
    message: 'Transaction reference or confirmation SMS text is required.',
  });

function validateOptionalInitData(req: AuthenticatedRequest, initData?: string): string | null {
  if (!initData || typeof initData !== 'string' || !initData.trim()) {
    return null;
  }
  if (process.env.NODE_ENV === 'development' && initData === 'dev_bypass') {
    return null;
  }
  try {
    const parsed = verifyInitData(initData);
    if (!parsed.user?.id) {
      return 'Invalid Telegram session user.';
    }
    return null;
  } catch (err: any) {
    return err?.message || 'Invalid or expired Telegram initData signature.';
  }
}

export const getBillingCatalog = async (_req: Request, res: Response): Promise<void> => {
  res.status(200).json(getPublicCatalog());
};

export const getBillingBalance = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      res.status(401).json({ error: 'Missing organization context.' });
      return;
    }

    const [balance, recentLedger, recentPayments] = await Promise.all([
      getOrganizationBalance(organizationId),
      prisma.usageLedger.findMany({
        where: { organizationId },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: {
          id: true,
          entryType: true,
          allowanceSource: true,
          delta: true,
          balanceAfter: true,
          provider: true,
          txnReference: true,
          verificationResult: true,
          reason: true,
          createdAt: true,
        },
      }),
      prisma.billingPayment.findMany({
        where: { organizationId },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: {
          id: true,
          kind: true,
          targetCode: true,
          billingCycleMonths: true,
          amountEtb: true,
          requiredAmountEtb: true,
          provider: true,
          txnReference: true,
          status: true,
          rejectionReason: true,
          purchaseIntentId: true,
          verifiedAt: true,
          createdAt: true,
        },
      }),
    ]);

    res.status(200).json({
      balance,
      recentLedger,
      recentPayments,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to load plan balance', details: err.message });
  }
};

export const postChangePlan = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    if (!organizationId || !userId) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const parsed = changePlanSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid plan request' });
      return;
    }

    const initErr = validateOptionalInitData(req, parsed.data.initData);
    if (initErr) {
      res.status(401).json({ error: initErr });
      return;
    }

    const outcome = await schedulePlanChange({
      organizationId,
      userId,
      targetPlanCode: parsed.data.planCode,
      billingCycleMonths: (parsed.data.billingCycleMonths ?? 1) as BillingCycleMonths,
    });

    if (!outcome.ok) {
      res.status(400).json({ error: outcome.error });
      return;
    }

    res.status(200).json(outcome);
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update plan', details: err.message });
  }
};

export const postCreatePurchaseIntent = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    if (!organizationId || !userId) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const parsed = createIntentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid checkout payload' });
      return;
    }

    const initErr = validateOptionalInitData(req, parsed.data.initData);
    if (initErr) {
      res.status(401).json({ error: initErr });
      return;
    }

    const outcome = await createPurchaseIntent({
      organizationId,
      userId,
      kind: parsed.data.kind,
      targetCode: parsed.data.targetCode,
      billingCycleMonths: parsed.data.billingCycleMonths as BillingCycleMonths | undefined,
    });

    if (!outcome.ok) {
      res.status(outcome.statusCode).json({ error: outcome.message });
      return;
    }

    res.status(201).json({
      intent: {
        id: outcome.intent.id,
        kind: outcome.intent.kind,
        targetCode: outcome.intent.targetCode,
        billingCycleMonths: outcome.intent.billingCycleMonths,
        requiredAmountEtb: outcome.intent.requiredAmountEtb,
        paidAmountEtb: outcome.intent.paidAmountEtb,
        status: outcome.intent.status,
        createdAt: outcome.intent.createdAt,
      },
      accounts: outcome.accounts,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to create purchase session', details: err.message });
  }
};

export const postSubmitBillingPayment = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    if (!organizationId || !userId) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const parsed = submitPaymentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid payment payload' });
      return;
    }

    if (parsed.data.provider !== 'CBE') {
      res.status(400).json({
        error: 'Payments are currently accepted via Commercial Bank of Ethiopia (CBE) only.',
        code: 'PROVIDER_NOT_SUPPORTED',
      });
      return;
    }

    const initErr = validateOptionalInitData(req, parsed.data.initData);
    if (initErr) {
      res.status(401).json({ error: initErr });
      return;
    }

    const result = await submitPaymentAndApply({
      organizationId,
      userId,
      kind: parsed.data.kind,
      targetCode: parsed.data.targetCode,
      billingCycleMonths: parsed.data.billingCycleMonths as BillingCycleMonths | undefined,
      provider: parsed.data.provider,
      txnReference: parsed.data.txnReference,
      proofText: parsed.data.proofText,
      purchaseIntentId: parsed.data.purchaseIntentId,
      purchaseStartedAt: parsed.data.purchaseStartedAt
        ? new Date(parsed.data.purchaseStartedAt)
        : undefined,
    });

    if (!result.ok) {
      res.status(result.statusCode).json({
        error: result.error || result.message,
        message: result.message,
        code: result.code,
        pending: result.pending ?? false,
        paymentId: result.paymentId,
        purchaseIntentId: result.purchaseIntentId,
        shortfallEtb: result.shortfallEtb,
        paidEtb: result.paidEtb,
        requiredAmountEtb: result.requiredAmountEtb,
        switchedFromSelected: result.switchedFromSelected,
        fallbackNotice: result.fallbackNotice,
      });
      return;
    }

    res.status(200).json({
      message: result.message || 'Payment verified and applied successfully.',
      payment: {
        id: result.payment.id,
        kind: result.payment.kind,
        targetCode: result.payment.targetCode,
        amountEtb: result.payment.amountEtb,
        requiredAmountEtb: result.payment.requiredAmountEtb,
        provider: result.payment.provider,
        txnReference: result.payment.txnReference,
        status: result.payment.status,
        verifiedAt: result.payment.verifiedAt,
      },
      balance: result.balance,
      overpaymentEtb: result.overpaymentEtb ?? 0,
      switchedFromSelected: result.switchedFromSelected ?? false,
      fallbackNotice: result.fallbackNotice,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Payment verification failed', details: err.message });
  }
};
