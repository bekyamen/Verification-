import prisma from '../utils/prisma';
import { Prisma } from '@prisma/client';
import {
  PlanCode,
  BillingCycleMonths,
  TopupPackCode,
  getPlansConfig,
  getPlanDefinition,
  getTopupPackDefinition,
  getPlanPriceEtb,
  getTopupExpiryMonths,
  getPlatformBillingAccounts,
  getNextCalendarMonthResetEat,
  getCalendarMonthStartEat,
  addMonths,
} from '../config/plans';
import { verifierRegistry } from './verificationEngine';
import {
  ensureSubscriptionInTx,
  syncSubscriptionAndPacksInTx,
  computeBalanceSummary,
  QuotaBalanceSummary,
} from './quota.service';

import {
  verifyAndApplyBillingPayment,
  SubmitPaymentInput as EnhancedSubmitPaymentInput,
  SubmitPaymentResult as EnhancedSubmitPaymentResult,
  BillingVerifierFn as EnhancedBillingVerifierFn,
} from './paymentVerification.service';

export type BillingVerifierFn = EnhancedBillingVerifierFn;

const defaultBillingVerifier: BillingVerifierFn = async ({
  provider,
  txnReference,
  expectedAmount,
  registeredAccounts,
}) => {
  const verifier = verifierRegistry[provider];
  if (!verifier) {
    return { status: 'INVALID_RECEIPT', amountExtracted: 0, message: `Unsupported provider ${provider}` };
  }
  const res = await verifier.verify({
    branchId: 'BILLING_SYSTEM',
    cashierId: 'BILLING_SYSTEM',
    provider,
    txnReference,
    expectedAmount,
    receivingAccount: registeredAccounts[0]?.accountNumber,
    expectedReceiverAccount: registeredAccounts[0]?.accountNumber,
    registeredAccounts: registeredAccounts.map((acc, idx) => ({
      id: `billing_${provider}_${idx}`,
      organizationId: 'BILLING_SYSTEM',
      bankName: provider as any,
      accountNumber: acc.accountNumber,
      accountHolderName: acc.accountHolderName,
      createdAt: new Date(),
      createdById: null,
      isActive: true,
      updatedAt: new Date(),
      updatedById: null,
    })),
    rawText: 'BILLING_PAYMENT',
  });
  return {
    status: res.status,
    amountExtracted: res.amountExtracted ?? 0,
    message: res.message,
    reference: res.reference ?? txnReference,
  };
};

export interface SubmitPaymentInput {
  organizationId: string;
  userId: string;
  kind: 'SUBSCRIPTION' | 'TOPUP_PACK';
  targetCode: string;
  billingCycleMonths?: BillingCycleMonths;
  provider: 'CBE' | 'TELEBIRR';
  txnReference: string;
  verifierFn?: BillingVerifierFn;
  now?: Date;
}

export interface SubmitPaymentResult {
  ok: boolean;
  statusCode: number;
  code?: string;
  error?: string;
  payment?: any;
  balance?: QuotaBalanceSummary;
}

/**
 * Verifies a CBE or Telebirr payment receipt for a subscription upgrade or top-up pack
 * and atomically credits the organization's account.
 * Rejects duplicate payment references across the entire platform.
 */
export async function submitPaymentAndApply(
  input: EnhancedSubmitPaymentInput
): Promise<EnhancedSubmitPaymentResult> {
  return verifyAndApplyBillingPayment(input);
}

// Legacy helper retained only for internal reference
async function _legacySubmitPaymentAndApply(input: SubmitPaymentInput): Promise<SubmitPaymentResult> {
  const now = input.now ?? new Date();
  const provider = String(input.provider || '').trim().toUpperCase() as 'CBE' | 'TELEBIRR';
  if (provider !== 'CBE' && provider !== 'TELEBIRR') {
    return { ok: false, statusCode: 400, code: 'INVALID_PROVIDER', error: 'Payment provider must be CBE or TELEBIRR.' };
  }

  const txnReference = String(input.txnReference || '').trim().toUpperCase();
  if (!txnReference || txnReference.length < 5) {
    return { ok: false, statusCode: 400, code: 'INVALID_REFERENCE', error: 'A valid transaction reference is required.' };
  }

  let requiredAmountEtb = 0;
  let normalizedCode = '';
  const cycleMonths: BillingCycleMonths = input.billingCycleMonths ?? 1;

  if (input.kind === 'SUBSCRIPTION') {
    const plan = getPlanDefinition(input.targetCode);
    if (!plan || plan.code === 'FREE') {
      return { ok: false, statusCode: 400, code: 'INVALID_PLAN', error: 'Select a valid paid plan (LITE, BASIC, or BUSINESS).' };
    }
    const price = getPlanPriceEtb(plan.code, cycleMonths);
    if (price === null || price <= 0) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_CYCLE',
        error: `Billing cycle ${cycleMonths} month(s) is not available for ${plan.name}.`,
      };
    }
    requiredAmountEtb = price;
    normalizedCode = plan.code;
  } else {
    const pack = getTopupPackDefinition(input.targetCode);
    if (!pack) {
      return { ok: false, statusCode: 400, code: 'INVALID_PACK', error: 'Select a valid top-up pack (PACK_250, PACK_500, or PACK_1000).' };
    }
    requiredAmountEtb = pack.priceEtb;
    normalizedCode = pack.code;
  }

  // 1. Check duplicate payment reference BEFORE calling bank API
  const existingPayment = await prisma.billingPayment.findUnique({
    where: { provider_txnReference: { provider, txnReference } },
  });
  if (existingPayment) {
    return {
      ok: false,
      statusCode: 409,
      code: 'DUPLICATE_PAYMENT_REFERENCE',
      error: 'This payment reference has already been used.',
    };
  }

  // 2. Verify payment against platform billing accounts
  const platformAccounts = getPlatformBillingAccounts().filter((a) => a.provider === provider);
  if (!input.verifierFn && platformAccounts.length === 0) {
    return {
      ok: false,
      statusCode: 503,
      code: 'BILLING_ACCOUNTS_NOT_CONFIGURED',
      error: `Platform ${provider} receiving account is not configured. Contact support.`,
    };
  }

  const verifyFn = input.verifierFn ?? defaultBillingVerifier;
  const check = await verifyFn({
    provider,
    txnReference,
    expectedAmount: requiredAmountEtb,
    registeredAccounts: platformAccounts.map((a) => ({
      accountNumber: a.accountNumber,
      accountHolderName: a.accountHolderName,
    })),
  });

  if (check.status === 'FAILED_UPSTREAM') {
    return {
      ok: false,
      statusCode: 502,
      code: 'FAILED_UPSTREAM',
      error: check.message || 'Could not reach bank verification API. Please retry shortly.',
    };
  }

  if (check.status !== 'VERIFIED') {
    return {
      ok: false,
      statusCode: 422,
      code: check.status || 'PAYMENT_NOT_VERIFIED',
      error: check.message || 'Payment receipt could not be verified against our receiving account.',
    };
  }

  if ((check.amountExtracted ?? 0) + 0.01 < requiredAmountEtb) {
    return {
      ok: false,
      statusCode: 400,
      code: 'AMOUNT_MISMATCH',
      error: `Paid amount (${check.amountExtracted} ETB) is less than required (${requiredAmountEtb} ETB).`,
    };
  }

  // 3. Persist BillingPayment and apply plan / top-up atomically
  try {
    return await prisma.$transaction(async (tx) => {
      const payment = await tx.billingPayment.create({
        data: {
          organizationId: input.organizationId,
          userId: input.userId,
          kind: input.kind,
          targetCode: normalizedCode,
          billingCycleMonths: input.kind === 'SUBSCRIPTION' ? cycleMonths : 1,
          amountEtb: requiredAmountEtb,
          provider,
          txnReference,
          status: 'VERIFIED',
          verifiedByUserId: input.userId,
          verifiedAt: now,
        },
      });

      const { sub } = await syncSubscriptionAndPacksInTx(tx, input.organizationId, now);

      if (input.kind === 'SUBSCRIPTION') {
        const plan = getPlanDefinition(normalizedCode)!;
        const periodEnd = addMonths(now, cycleMonths);
        const monthlyResetAt = getNextCalendarMonthResetEat(now);

        const updatedSub = await tx.subscription.update({
          where: { organizationId: input.organizationId },
          data: {
            planCode: plan.code,
            billingCycleMonths: cycleMonths,
            status: 'ACTIVE',
            monthlyAllowance: plan.monthlyLimit,
            usedInPeriod: 0,
            carriedOver: 0,
            periodStart: now,
            periodEnd,
            monthlyResetAt,
            pendingPlanCode: null,
            pendingBillingCycleMonths: null,
          },
        });

        const activePacks = await tx.creditPack.findMany({
          where: {
            organizationId: input.organizationId,
            status: 'ACTIVE',
            remainingCredits: { gt: 0 },
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
          orderBy: [{ expiresAt: 'asc' }, { purchasedAt: 'asc' }],
        });
        const balance = computeBalanceSummary(updatedSub, activePacks);

        await tx.usageLedger.create({
          data: {
            organizationId: input.organizationId,
            userId: input.userId,
            entryType: 'PLAN_UPGRADE',
            allowanceSource: 'PLAN',
            delta: plan.monthlyLimit,
            planDelta: plan.monthlyLimit,
            topupDelta: 0,
            balanceAfter: balance.totalRemaining,
            provider,
            txnReference,
            reason: `Activated ${plan.code} (${cycleMonths}m) via ${provider}`,
          },
        });

        await tx.auditLog.create({
          data: {
            actorUserId: input.userId,
            actorRole: 'OWNER',
            action: 'PLAN_UPGRADE',
            targetOrganizationId: input.organizationId,
            targetUserId: input.userId,
            metadata: {
              planCode: plan.code,
              cycleMonths,
              amountEtb: requiredAmountEtb,
              provider,
              txnReference,
              paymentId: payment.id,
            },
          },
        });

        return { ok: true, statusCode: 200, payment, balance };
      } else {
        const packDef = getTopupPackDefinition(normalizedCode as TopupPackCode)!;
        const expiresAt = addMonths(now, getTopupExpiryMonths());

        const createdPack = await tx.creditPack.create({
          data: {
            organizationId: input.organizationId,
            packCode: packDef.code,
            totalCredits: packDef.verifications,
            remainingCredits: packDef.verifications,
            priceEtb: packDef.priceEtb,
            sourcePaymentId: payment.id,
            purchasedAt: now,
            expiresAt,
            status: 'ACTIVE',
          },
        });

        const activePacks = await tx.creditPack.findMany({
          where: {
            organizationId: input.organizationId,
            status: 'ACTIVE',
            remainingCredits: { gt: 0 },
            OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
          orderBy: [{ expiresAt: 'asc' }, { purchasedAt: 'asc' }],
        });
        const balance = computeBalanceSummary(sub, activePacks);

        await tx.usageLedger.create({
          data: {
            organizationId: input.organizationId,
            userId: input.userId,
            entryType: 'TOPUP_CREDIT',
            allowanceSource: 'TOPUP',
            delta: packDef.verifications,
            planDelta: 0,
            topupDelta: packDef.verifications,
            balanceAfter: balance.totalRemaining,
            creditPackId: createdPack.id,
            provider,
            txnReference,
            reason: `Purchased ${packDef.code} (+${packDef.verifications} verifications)`,
          },
        });

        await tx.auditLog.create({
          data: {
            actorUserId: input.userId,
            actorRole: 'OWNER',
            action: 'TOPUP_PURCHASE',
            targetOrganizationId: input.organizationId,
            targetUserId: input.userId,
            metadata: {
              packCode: packDef.code,
              verifications: packDef.verifications,
              amountEtb: packDef.priceEtb,
              expiresAt: expiresAt.toISOString(),
              provider,
              txnReference,
              paymentId: payment.id,
            },
          },
        });

        return { ok: true, statusCode: 200, payment, balance };
      }
    });
  } catch (err: any) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return {
        ok: false,
        statusCode: 409,
        code: 'DUPLICATE_PAYMENT_REFERENCE',
        error: 'This payment reference has already been used.',
      };
    }
    throw err;
  }
}

/**
 * Rule 6: Users can change plan anytime; downgrades/scheduled changes apply from next billing period.
 * Upgrades require payment and take effect immediately via submitPaymentAndApply.
 */
export async function schedulePlanChange(params: {
  organizationId: string;
  userId: string;
  targetPlanCode: string;
  billingCycleMonths?: BillingCycleMonths;
}): Promise<{
  ok: boolean;
  requiresPayment?: boolean;
  amountEtb?: number;
  immediate?: boolean;
  effectiveAt?: string;
  balance?: QuotaBalanceSummary;
  error?: string;
}> {
  const targetPlan = getPlanDefinition(params.targetPlanCode);
  if (!targetPlan) {
    return { ok: false, error: 'Invalid plan code.' };
  }

  const cycle: BillingCycleMonths = params.billingCycleMonths ?? 1;
  if (targetPlan.code !== 'FREE' && getPlanPriceEtb(targetPlan.code, cycle) === null) {
    return { ok: false, error: `Billing cycle ${cycle} month(s) is not available for ${targetPlan.name}.` };
  }

  return prisma.$transaction(async (tx) => {
    const { sub, activePacks } = await syncSubscriptionAndPacksInTx(tx, params.organizationId);
    const currentPlan = getPlanDefinition(sub.planCode) ?? getPlansConfig().FREE;

    if (targetPlan.tierRank > currentPlan.tierRank) {
      const price = getPlanPriceEtb(targetPlan.code, cycle) ?? 0;
      return {
        ok: true,
        requiresPayment: true,
        amountEtb: price,
        immediate: true,
        balance: computeBalanceSummary(sub, activePacks),
      };
    }

    // Downgrade or schedule for next billing period
    const updated = await tx.subscription.update({
      where: { organizationId: params.organizationId },
      data: {
        pendingPlanCode: targetPlan.code,
        pendingBillingCycleMonths: cycle,
      },
    });

    await tx.auditLog.create({
      data: {
        actorUserId: params.userId,
        actorRole: 'OWNER',
        action: 'PLAN_CHANGE',
        targetOrganizationId: params.organizationId,
        targetUserId: params.userId,
        metadata: {
          fromPlan: currentPlan.code,
          scheduledPlan: targetPlan.code,
          cycleMonths: cycle,
          effectiveAt: updated.periodEnd.toISOString(),
        },
      },
    });

    return {
      ok: true,
      requiresPayment: false,
      immediate: false,
      effectiveAt: updated.periodEnd.toISOString(),
      balance: computeBalanceSummary(updated, activePacks),
    };
  });
}

// ── Admin Billing & Usage Operations ──────────────────────────────────────────

export async function adminLookupOrganization(query: string) {
  const q = query.trim();
  if (!q) return null;

  let tgId: bigint | null = null;
  if (/^\d{5,20}$/.test(q)) {
    try {
      tgId = BigInt(q);
    } catch {
      tgId = null;
    }
  }

  const user = await prisma.user.findFirst({
    where: {
      OR: [
        { id: q },
        { organizationId: q },
        { phone: { contains: q } },
        ...(tgId !== null ? [{ telegramId: tgId }, { telegramUserId: tgId }] : []),
      ],
    },
    include: {
      organization: true,
      branch: true,
    },
  });

  const orgId = user?.organizationId ?? q;
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    include: {
      users: {
        select: {
          id: true,
          fullName: true,
          phone: true,
          role: true,
          telegramId: true,
          isFlaggedAbuse: true,
          abuseReason: true,
          createdAt: true,
        },
      },
    },
  });

  if (!org) return null;

  const balance = await prisma.$transaction(async (tx) => {
    const { sub, activePacks } = await syncSubscriptionAndPacksInTx(tx, org.id);
    return computeBalanceSummary(sub, activePacks);
  });

  const [ledger, payments] = await Promise.all([
    prisma.usageLedger.findMany({
      where: { organizationId: org.id },
      orderBy: { createdAt: 'desc' },
      take: 25,
    }),
    prisma.billingPayment.findMany({
      where: { organizationId: org.id },
      orderBy: { createdAt: 'desc' },
      take: 15,
    }),
  ]);

  return {
    organization: org,
    balance,
    recentLedger: ledger,
    recentPayments: payments,
  };
}

export async function adminGrantFreeVerifications(params: {
  actorUserId?: string | null;
  actorTelegramId?: bigint | null;
  organizationId: string;
  credits: number;
  reason?: string;
}) {
  if (!Number.isInteger(params.credits) || params.credits <= 0) {
    throw new Error('Credits to grant must be a positive integer.');
  }
  const now = new Date();
  const expiresAt = addMonths(now, getTopupExpiryMonths());

  return prisma.$transaction(async (tx) => {
    const { sub } = await syncSubscriptionAndPacksInTx(tx, params.organizationId, now);

    const pack = await tx.creditPack.create({
      data: {
        organizationId: params.organizationId,
        packCode: 'ADMIN_GRANT',
        totalCredits: params.credits,
        remainingCredits: params.credits,
        priceEtb: 0,
        purchasedAt: now,
        expiresAt,
        status: 'ACTIVE',
      },
    });

    const activePacks = await tx.creditPack.findMany({
      where: {
        organizationId: params.organizationId,
        status: 'ACTIVE',
        remainingCredits: { gt: 0 },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: [{ expiresAt: 'asc' }, { purchasedAt: 'asc' }],
    });
    const balance = computeBalanceSummary(sub, activePacks);

    await tx.usageLedger.create({
      data: {
        organizationId: params.organizationId,
        userId: params.actorUserId ?? null,
        telegramUserId: params.actorTelegramId ?? null,
        entryType: 'ADMIN_GRANT',
        allowanceSource: 'ADMIN',
        delta: params.credits,
        planDelta: 0,
        topupDelta: params.credits,
        balanceAfter: balance.totalRemaining,
        creditPackId: pack.id,
        reason: params.reason || `Admin granted ${params.credits} free verifications`,
      },
    });

    await tx.auditLog.create({
      data: {
        actorUserId: params.actorUserId ?? null,
        actorTelegramId: params.actorTelegramId ?? null,
        actorRole: 'SUPER_ADMIN',
        action: 'ADMIN_GRANT',
        targetOrganizationId: params.organizationId,
        metadata: { credits: params.credits, reason: params.reason || null, packId: pack.id },
      },
    });

    return balance;
  });
}

export async function adminChangePlan(params: {
  actorUserId?: string | null;
  actorTelegramId?: bigint | null;
  organizationId: string;
  planCode: string;
  billingCycleMonths?: BillingCycleMonths;
}) {
  const plan = getPlanDefinition(params.planCode);
  if (!plan) {
    throw new Error(`Invalid plan code: ${params.planCode}`);
  }
  const cycle: BillingCycleMonths = params.billingCycleMonths ?? 1;
  const now = new Date();

  return prisma.$transaction(async (tx) => {
    await ensureSubscriptionInTx(tx, params.organizationId, undefined, now);

    const periodEnd = plan.code === 'FREE' ? getNextCalendarMonthResetEat(now) : addMonths(now, cycle);
    const periodStart = plan.code === 'FREE' ? getCalendarMonthStartEat(now) : now;

    const updatedSub = await tx.subscription.update({
      where: { organizationId: params.organizationId },
      data: {
        planCode: plan.code,
        billingCycleMonths: cycle,
        status: 'ACTIVE',
        monthlyAllowance: plan.monthlyLimit,
        usedInPeriod: 0,
        carriedOver: 0,
        periodStart,
        periodEnd,
        monthlyResetAt: getNextCalendarMonthResetEat(now),
        pendingPlanCode: null,
        pendingBillingCycleMonths: null,
      },
    });

    const activePacks = await tx.creditPack.findMany({
      where: {
        organizationId: params.organizationId,
        status: 'ACTIVE',
        remainingCredits: { gt: 0 },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: [{ expiresAt: 'asc' }, { purchasedAt: 'asc' }],
    });
    const balance = computeBalanceSummary(updatedSub, activePacks);

    await tx.usageLedger.create({
      data: {
        organizationId: params.organizationId,
        userId: params.actorUserId ?? null,
        telegramUserId: params.actorTelegramId ?? null,
        entryType: 'ADMIN_ADJUST',
        allowanceSource: 'PLAN',
        delta: plan.monthlyLimit,
        planDelta: plan.monthlyLimit,
        topupDelta: 0,
        balanceAfter: balance.totalRemaining,
        reason: `Admin changed plan to ${plan.code} (${cycle}m)`,
      },
    });

    await tx.auditLog.create({
      data: {
        actorUserId: params.actorUserId ?? null,
        actorTelegramId: params.actorTelegramId ?? null,
        actorRole: 'SUPER_ADMIN',
        action: 'ADMIN_CHANGE_PLAN',
        targetOrganizationId: params.organizationId,
        metadata: { planCode: plan.code, cycleMonths: cycle },
      },
    });

    return balance;
  });
}

export async function adminAdjustBalance(params: {
  actorUserId?: string | null;
  actorTelegramId?: bigint | null;
  organizationId: string;
  delta: number;
  reason?: string;
}) {
  if (!Number.isInteger(params.delta) || params.delta === 0) {
    throw new Error('Adjustment delta must be a non-zero integer.');
  }
  const now = new Date();

  return prisma.$transaction(async (tx) => {
    const { sub, activePacks } = await syncSubscriptionAndPacksInTx(tx, params.organizationId, now);
    let updatedSub = sub;
    let remainingToAdjust = params.delta;
    let planDelta = 0;
    let topupDelta = 0;

    if (remainingToAdjust > 0) {
      // Refund/credit: reduce usedInPeriod first if any, then add grant pack for remainder
      const canRestorePlan = Math.min(sub.usedInPeriod ?? 0, remainingToAdjust);
      if (canRestorePlan > 0) {
        updatedSub = await tx.subscription.update({
          where: { organizationId: params.organizationId },
          data: { usedInPeriod: Math.max(0, (sub.usedInPeriod ?? 0) - canRestorePlan) },
        });
        planDelta += canRestorePlan;
        remainingToAdjust -= canRestorePlan;
      }
      if (remainingToAdjust > 0) {
        await tx.creditPack.create({
          data: {
            organizationId: params.organizationId,
            packCode: 'ADMIN_ADJUST',
            totalCredits: remainingToAdjust,
            remainingCredits: remainingToAdjust,
            priceEtb: 0,
            purchasedAt: now,
            expiresAt: addMonths(now, getTopupExpiryMonths()),
            status: 'ACTIVE',
          },
        });
        topupDelta += remainingToAdjust;
      }
    } else {
      // Deduct/clawback: consume from active top-up packs first, then plan allowance
      let toDeduct = Math.abs(remainingToAdjust);
      for (const pack of activePacks) {
        if (toDeduct <= 0) break;
        const take = Math.min(pack.remainingCredits, toDeduct);
        if (take > 0) {
          const left = pack.remainingCredits - take;
          await tx.creditPack.update({
            where: { id: pack.id },
            data: { remainingCredits: left, status: left <= 0 ? 'DEPLETED' : 'ACTIVE' },
          });
          topupDelta -= take;
          toDeduct -= take;
        }
      }
      if (toDeduct > 0) {
        const currentPlanLeft = Math.max(0, (sub.monthlyAllowance + sub.carriedOver) - sub.usedInPeriod);
        const takePlan = Math.min(currentPlanLeft, toDeduct);
        if (takePlan > 0) {
          updatedSub = await tx.subscription.update({
            where: { organizationId: params.organizationId },
            data: { usedInPeriod: (sub.usedInPeriod ?? 0) + takePlan },
          });
          planDelta -= takePlan;
        }
      }
    }

    const packsAfter = await tx.creditPack.findMany({
      where: {
        organizationId: params.organizationId,
        status: 'ACTIVE',
        remainingCredits: { gt: 0 },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: [{ expiresAt: 'asc' }, { purchasedAt: 'asc' }],
    });
    const balance = computeBalanceSummary(updatedSub, packsAfter);

    await tx.usageLedger.create({
      data: {
        organizationId: params.organizationId,
        userId: params.actorUserId ?? null,
        telegramUserId: params.actorTelegramId ?? null,
        entryType: 'ADMIN_ADJUST',
        allowanceSource: 'ADMIN',
        delta: planDelta + topupDelta,
        planDelta,
        topupDelta,
        balanceAfter: balance.totalRemaining,
        reason: params.reason || `Admin balance adjustment (${params.delta > 0 ? '+' : ''}${params.delta})`,
      },
    });

    await tx.auditLog.create({
      data: {
        actorUserId: params.actorUserId ?? null,
        actorTelegramId: params.actorTelegramId ?? null,
        actorRole: 'SUPER_ADMIN',
        action: 'ADMIN_ADJUST_BALANCE',
        targetOrganizationId: params.organizationId,
        metadata: { requestedDelta: params.delta, planDelta, topupDelta, reason: params.reason || null },
      },
    });

    return balance;
  });
}

export async function adminGetUsageStats() {
  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const fourteenDaysAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  const [
    totalOrganizations,
    totalUsers,
    paidSubscriptions,
    activeOrgs30dRows,
    activeOrgs7dRows,
    recentDeductions,
    verifiedPaymentsAgg,
    paidOrgIds,
    flaggedUsers,
  ] = await Promise.all([
    prisma.organization.count(),
    prisma.user.count(),
    prisma.subscription.count({ where: { planCode: { not: 'FREE' }, status: 'ACTIVE' } }),
    prisma.usageLedger.findMany({
      where: { entryType: 'DEDUCTION', createdAt: { gte: thirtyDaysAgo } },
      distinct: ['organizationId'],
      select: { organizationId: true },
    }),
    prisma.usageLedger.findMany({
      where: { entryType: 'DEDUCTION', createdAt: { gte: sevenDaysAgo } },
      distinct: ['organizationId'],
      select: { organizationId: true },
    }),
    prisma.usageLedger.findMany({
      where: { entryType: 'DEDUCTION', createdAt: { gte: fourteenDaysAgo } },
      select: { createdAt: true },
    }),
    prisma.billingPayment.aggregate({
      where: { status: 'VERIFIED' },
      _sum: { amountEtb: true },
      _count: { _all: true },
    }),
    prisma.billingPayment.findMany({
      where: { status: 'VERIFIED' },
      distinct: ['organizationId'],
      select: { organizationId: true },
    }),
    prisma.user.findMany({
      where: { isFlaggedAbuse: true },
      select: {
        id: true,
        fullName: true,
        phone: true,
        organizationId: true,
        telegramId: true,
        abuseReason: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 25,
    }),
  ]);

  const dailyMap: Record<string, number> = {};
  for (const row of recentDeductions) {
    const dayKey = new Date(row.createdAt).toISOString().slice(0, 10);
    dailyMap[dayKey] = (dailyMap[dayKey] ?? 0) + 1;
  }

  const verificationsPerDay = Object.entries(dailyMap)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, count]) => ({ date, count }));

  const convertedCount = paidOrgIds.length;
  const conversionRatePct =
    totalOrganizations > 0 ? Math.round((convertedCount / totalOrganizations) * 10000) / 100 : 0;

  return {
    totalOrganizations,
    totalUsers,
    activeOrganizations30d: activeOrgs30dRows.length,
    activeOrganizations7d: activeOrgs7dRows.length,
    activePaidSubscriptions: paidSubscriptions,
    convertedOrganizations: convertedCount,
    conversionRatePct,
    totalVerifiedPayments: verifiedPaymentsAgg._count._all ?? 0,
    totalRevenueEtb: verifiedPaymentsAgg._sum.amountEtb ?? 0,
    verificationsPerDay,
    flaggedAbuseUsers: flaggedUsers.map((u) => ({
      ...u,
      phone: u.phone ? `${u.phone.slice(0, 4)}****${u.phone.slice(-2)}` : null,
      telegramId: u.telegramId ? u.telegramId.toString() : null,
    })),
  };
}

export {
  createPurchaseIntent,
  verifyAndApplyBillingPayment,
  runPendingPaymentsRetryJob,
  startPaymentRetryScheduler,
  stopPaymentRetryScheduler,
  adminListPayments,
  adminApprovePayment,
  adminRejectPayment,
  adminRefundPayment,
} from './paymentVerification.service';
