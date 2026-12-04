import { Api } from 'grammy';
import prisma from '../utils/prisma';
import logger from '../utils/logger';
import {
  BillingCycleMonths,
  PlanCode,
  TopupPackCode,
  addMonths,
  getCalendarMonthStartEat,
  getFailedPaymentAttemptWindowMinutes,
  getMaxFailedPaymentAttemptsPerHour,
  getNextCalendarMonthResetEat,
  getPaymentMaxAgeHours,
  getPendingPaymentMaxRetries,
  getPendingPaymentRetryDelayMs,
  getPlanDefinition,
  getPlanPriceEtb,
  getPlatformBillingAccounts,
  getTopupExpiryMonths,
  getTopupPackDefinition,
} from '../config/plans';
import {
  QuotaBalanceSummary,
  computeBalanceSummary,
  ensureSubscriptionInTx,
  syncSubscriptionAndPacksInTx,
} from './quota.service';
import { verifierRegistry } from './verificationEngine';
import {
  PaymentProvider,
  extractBillingProof,
  maskAccount,
  maskPhone,
  matchesPlatformReceiver,
  notifyAdminsSuspiciousPayment,
  sanitizeRawResponse,
  scrubSensitiveNumbers,
} from './paymentProofParser';

export interface BillingVerificationPayload {
  status: string;
  amountExtracted: number;
  message?: string;
  reference?: string;
  receiverAccount?: string;
  receiverName?: string;
  date?: Date;
  transactionStatus?: string;
  rawSanitized?: Record<string, any>;
}

export interface BillingVerifierFn {
  (params: {
    provider: PaymentProvider;
    txnReference: string;
    rawText?: string;
    expectedAmount: number;
    registeredAccounts: Array<{ accountNumber: string; accountHolderName: string }>;
  }): Promise<BillingVerificationPayload>;
}

const waitMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const defaultBillingVerifier: BillingVerifierFn = async ({
  provider,
  txnReference,
  rawText,
  expectedAmount,
  registeredAccounts,
}) => {
  const verifier = verifierRegistry[provider];
  if (!verifier) {
    return { status: 'FAILED_UPSTREAM', amountExtracted: 0, message: `Unsupported provider: ${provider}` };
  }

  const fakeAccounts = registeredAccounts.map((acc, idx) => ({
    id: `platform-${provider}-${idx}`,
    organizationId: 'platform-billing',
    bankName: provider,
    accountNumber: acc.accountNumber,
    accountHolderName: acc.accountHolderName,
    createdAt: new Date(),
    createdById: null,
    isActive: true,
    updatedAt: new Date(),
    updatedById: null,
  })) as any;

  const verifyInput = {
    branchId: 'platform-billing',
    cashierId: 'platform-billing',
    provider,
    txnReference,
    rawText,
    expectedAmount,
    registeredAccounts: fakeAccounts,
    skipQuota: true,
  };

  let res = await verifier.verify(verifyInput);
  // Perform one fast inline retry on transient bank network glitches so checkout finishes in seconds.
  if (res.status === 'FAILED_UPSTREAM') {
    await waitMs(450);
    res = await verifier.verify(verifyInput);
  }

  return {
    status: res.status,
    amountExtracted: Number(res.amountExtracted || 0),
    message: res.message,
    reference: res.reference || txnReference,
    receiverAccount: res.receiverAccount,
    receiverName: res.receiverName,
    date: res.date,
    transactionStatus: res.transactionStatus,
    rawSanitized: sanitizeRawResponse(res as any),
  };
};

export interface CreatePurchaseIntentInput {
  organizationId: string;
  userId: string;
  kind: 'SUBSCRIPTION' | 'PLAN' | 'TOPUP_PACK';
  targetCode: string;
  billingCycleMonths?: BillingCycleMonths;
  now?: Date;
}

export interface SubmitPaymentInput {
  organizationId: string;
  userId: string;
  kind?: 'SUBSCRIPTION' | 'PLAN' | 'TOPUP_PACK';
  targetCode?: string;
  billingCycleMonths?: BillingCycleMonths;
  provider: PaymentProvider;
  txnReference?: string;
  proofText?: string;
  purchaseIntentId?: string;
  purchaseStartedAt?: Date;
  verifierFn?: BillingVerifierFn;
  now?: Date;
}

export interface SubmitPaymentResult {
  ok: boolean;
  statusCode: number;
  message: string;
  error?: string;
  code?: string;
  pending?: boolean;
  payment?: any;
  balance?: QuotaBalanceSummary;
  paymentId?: string;
  purchaseIntentId?: string;
  shortfallEtb?: number;
  paidEtb?: number;
  requiredAmountEtb?: number;
  overpaymentEtb?: number;
  switchedFromSelected?: boolean;
  fallbackNotice?: string;
}

function normalizeKind(kind: 'SUBSCRIPTION' | 'PLAN' | 'TOPUP_PACK'): 'SUBSCRIPTION' | 'TOPUP_PACK' {
  return kind === 'TOPUP_PACK' ? 'TOPUP_PACK' : 'SUBSCRIPTION';
}

function resolvePackagePrice(params: {
  kind: 'SUBSCRIPTION' | 'PLAN' | 'TOPUP_PACK';
  targetCode: string;
  billingCycleMonths?: BillingCycleMonths;
}): { ok: true; requiredAmountEtb: number; cycleMonths: BillingCycleMonths } | { ok: false; message: string } {
  if (normalizeKind(params.kind) === 'SUBSCRIPTION') {
    const plan = getPlanDefinition(params.targetCode);
    if (!plan || plan.code === 'FREE') {
      return { ok: false, message: 'Select a valid paid plan (BASIC or BUSINESS).' };
    }
    const cycleMonths = (params.billingCycleMonths ?? 1) as BillingCycleMonths;
    const price = getPlanPriceEtb(plan.code, cycleMonths);
    if (!price) {
      return {
        ok: false,
        message: `Billing cycle ${cycleMonths} month(s) is not available for ${plan.name}.`,
      };
    }
    return { ok: true, requiredAmountEtb: price, cycleMonths };
  }

  const pack = getTopupPackDefinition(params.targetCode);
  if (!pack) {
    return { ok: false, message: 'Select a valid top-up pack (PACK_250, PACK_500, or PACK_1000).' };
  }
  return { ok: true, requiredAmountEtb: pack.priceEtb, cycleMonths: 1 };
}

function isUniqueConstraintError(err: any): boolean {
  if (!err) return false;
  if (err.code === 'P2002') return true;
  const msg = String(err.message || '');
  return /unique constraint|duplicate/i.test(msg);
}

async function recordFailedAttempt(params: {
  organizationId: string;
  userId: string;
  provider: string;
  reason: string;
  code: string;
  now: Date;
}) {
  await prisma.auditLog.create({
    data: {
      actorUserId: params.userId,
      actorRole: 'USER',
      action: 'PAYMENT_FAILED_ATTEMPT',
      targetOrganizationId: params.organizationId,
      targetUserId: params.userId,
      metadata: {
        provider: params.provider,
        code: params.code,
        reason: scrubSensitiveNumbers(params.reason)?.slice(0, 200),
      },
      createdAt: params.now,
    },
  });
}

async function activatePackageInTx(
  tx: any,
  params: {
    organizationId: string;
    userId: string;
    kind: 'SUBSCRIPTION' | 'PLAN' | 'TOPUP_PACK';
    targetCode: string;
    billingCycleMonths: BillingCycleMonths;
    paidEtb: number;
    provider: string;
    txnReference: string;
    paymentId: string;
    now: Date;
  }
): Promise<QuotaBalanceSummary> {
  const { sub, activePacks } = await syncSubscriptionAndPacksInTx(tx, params.organizationId, params.now);

  if (normalizeKind(params.kind) === 'SUBSCRIPTION') {
    const plan = getPlanDefinition(params.targetCode)!;
    const currentPlan = getPlanDefinition(sub.planCode);
    const currentRank = currentPlan?.tierRank ?? 0;
    const isUpgradeOrExpired =
      plan.tierRank > currentRank ||
      sub.planCode === plan.code ||
      params.now >= new Date(sub.periodEnd);

    const cycleEnd = addMonths(params.now, params.billingCycleMonths);
    const nextMonthReset = getNextCalendarMonthResetEat(params.now);

    if (isUpgradeOrExpired) {
      await tx.subscription.update({
        where: { organizationId: params.organizationId },
        data: {
          planCode: plan.code,
          billingCycleMonths: params.billingCycleMonths,
          status: 'ACTIVE',
          monthlyAllowance: plan.monthlyLimit,
          usedInPeriod: 0,
          carriedOver: 0,
          periodStart: getCalendarMonthStartEat(params.now),
          periodEnd: cycleEnd,
          monthlyResetAt: nextMonthReset,
          pendingPlanCode: null,
          pendingBillingCycleMonths: null,
        },
      });
    } else {
      await tx.subscription.update({
        where: { organizationId: params.organizationId },
        data: {
          pendingPlanCode: plan.code,
          pendingBillingCycleMonths: params.billingCycleMonths,
        },
      });
    }

    const updatedSub = await tx.subscription.findUnique({ where: { organizationId: params.organizationId } });
    const summary = computeBalanceSummary(updatedSub, activePacks);

    await tx.usageLedger.create({
      data: {
        organizationId: params.organizationId,
        userId: params.userId,
        idempotencyKey: `pay-plan:${params.paymentId}`,
        entryType: 'PLAN_GRANT',
        allowanceSource: 'PLAN',
        delta: plan.monthlyLimit,
        planDelta: plan.monthlyLimit,
        topupDelta: 0,
        balanceAfter: summary.totalRemaining,
        provider: params.provider,
        txnReference: params.txnReference,
        reason: `Plan ${plan.code} (${params.billingCycleMonths}m) activated via ${params.provider}`,
        createdAt: params.now,
      },
    });

    await tx.auditLog.create({
      data: {
        actorUserId: params.userId,
        actorRole: 'USER',
        action: 'BILLING_PAYMENT_APPLIED',
        targetOrganizationId: params.organizationId,
        targetUserId: params.userId,
        metadata: {
          paymentId: params.paymentId,
          kind: 'SUBSCRIPTION',
          targetCode: plan.code,
          billingCycleMonths: params.billingCycleMonths,
          paidEtb: params.paidEtb,
          provider: params.provider,
          txnReference: params.txnReference,
          immediateActivation: isUpgradeOrExpired,
        },
        createdAt: params.now,
      },
    });

    return summary;
  }

  // TOPUP_PACK
  const pack = getTopupPackDefinition(params.targetCode)!;
  const expiryMonths = getTopupExpiryMonths();
  const expiresAt = addMonths(params.now, expiryMonths);

  const createdPack = await tx.creditPack.create({
    data: {
      organizationId: params.organizationId,
      packCode: pack.code,
      totalCredits: pack.verifications,
      remainingCredits: pack.verifications,
      priceEtb: pack.priceEtb,
      purchasedAt: params.now,
      expiresAt,
      status: 'ACTIVE',
      sourcePaymentId: params.paymentId,
    },
  });

  const allPacks = [...activePacks, createdPack];
  const summary = computeBalanceSummary(sub, allPacks);

  await tx.usageLedger.create({
    data: {
      organizationId: params.organizationId,
      userId: params.userId,
      idempotencyKey: `pay-pack:${params.paymentId}`,
      entryType: 'TOPUP_PURCHASE',
      allowanceSource: 'TOPUP',
      delta: pack.verifications,
      planDelta: 0,
      topupDelta: pack.verifications,
      balanceAfter: summary.totalRemaining,
      creditPackId: createdPack.id,
      provider: params.provider,
      txnReference: params.txnReference,
      reason: `Top-up pack ${pack.code} (+${pack.verifications} verifications) via ${params.provider}`,
      createdAt: params.now,
    },
  });

  await tx.auditLog.create({
    data: {
      actorUserId: params.userId,
      actorRole: 'USER',
      action: 'BILLING_PAYMENT_APPLIED',
      targetOrganizationId: params.organizationId,
      targetUserId: params.userId,
      metadata: {
        paymentId: params.paymentId,
        kind: 'TOPUP_PACK',
        targetCode: pack.code,
        credits: pack.verifications,
        paidEtb: params.paidEtb,
        provider: params.provider,
        txnReference: params.txnReference,
        expiresAt: expiresAt.toISOString(),
      },
      createdAt: params.now,
    },
  });

  return summary;
}

/**
 * Step 1 of manual checkout: creates a PurchaseIntent timestamped now
 * and returns exact ETB price + platform CBE & Telebirr receiving accounts.
 */
export async function createPurchaseIntent(input: CreatePurchaseIntentInput) {
  const now = input.now ?? new Date();
  const resolved = resolvePackagePrice({
    kind: input.kind,
    targetCode: input.targetCode,
    billingCycleMonths: input.billingCycleMonths,
  });
  if (!resolved.ok) {
    return { ok: false as const, statusCode: 400, message: resolved.message };
  }

  const normalizedKind = normalizeKind(input.kind);
  const maxAgeHours = getPaymentMaxAgeHours();
  const intentReuseHours = maxAgeHours > 0 ? maxAgeHours : 24 * 30;
  const intentReuseWindowStart = new Date(now.getTime() - intentReuseHours * 60 * 60 * 1000);
  const existingOpenIntent =
    typeof (prisma.purchaseIntent as any).findFirst === 'function'
      ? await (prisma.purchaseIntent as any).findFirst({
          where: {
            organizationId: input.organizationId,
            userId: input.userId,
            kind: normalizedKind,
            targetCode: input.targetCode,
            billingCycleMonths: resolved.cycleMonths,
            status: { in: ['OPEN', 'UNDERPAID'] },
            createdAt: { gte: intentReuseWindowStart },
          },
          orderBy: { createdAt: 'asc' },
        })
      : null;

  const intent =
    existingOpenIntent ??
    (await prisma.purchaseIntent.create({
      data: {
        organizationId: input.organizationId,
        userId: input.userId,
        kind: normalizedKind,
        targetCode: input.targetCode,
        billingCycleMonths: resolved.cycleMonths,
        requiredAmountEtb: resolved.requiredAmountEtb,
        paidAmountEtb: 0,
        status: 'OPEN',
        createdAt: now,
        updatedAt: now,
      },
    }));

  return {
    ok: true as const,
    statusCode: 201,
    intent,
    accounts: getPlatformBillingAccounts(),
  };
}

interface EvaluatedVerification {
  ok: true;
  paidEtb: number;
  receiverMasked: string | null;
  rawSanitized: Record<string, any>;
}

interface FailedVerification {
  ok: false;
  code: string;
  message: string;
  isReceiverMismatch?: boolean;
  maskedActualReceiver?: string | null;
  rawSanitized: Record<string, any>;
}

function evaluateProviderResult(params: {
  verification: BillingVerificationPayload;
  platformAccountNumber: string;
  purchaseStartedAt?: Date | null;
  now: Date;
}): EvaluatedVerification | FailedVerification {
  const { verification, platformAccountNumber, purchaseStartedAt, now } = params;
  const rawSanitized = verification.rawSanitized ?? sanitizeRawResponse(verification as any);

  // 1. Check failed / incomplete provider statuses
  const txStatusRaw = (verification.transactionStatus || '').trim();
  if (txStatusRaw && /fail|cancel|declin|revers|pending|unpaid|error|reject/i.test(txStatusRaw)) {
    return {
      ok: false,
      code: 'INVALID_PAYMENT',
      message: `Transaction status from provider is "${txStatusRaw}" (not completed).`,
      rawSanitized,
    };
  }

  const acceptableReceiptStatuses = new Set([
    'VERIFIED',
    'ACCOUNT_NOT_REGISTERED',
    'WRONG_RECEIVER',
    'AMOUNT_MISMATCH',
  ]);
  if (!acceptableReceiptStatuses.has(verification.status)) {
    return {
      ok: false,
      code: 'INVALID_PAYMENT',
      message:
        scrubSensitiveNumbers(verification.message) ||
        'Transaction reference was not found or not confirmed by the provider.',
      rawSanitized,
    };
  }

  // 2. Strict receiver check against platform account
  const receiverMatches = matchesPlatformReceiver(verification.receiverAccount, platformAccountNumber);
  if (
    verification.status === 'ACCOUNT_NOT_REGISTERED' ||
    verification.status === 'WRONG_RECEIVER' ||
    !receiverMatches
  ) {
    const maskedActual = maskAccount(verification.receiverAccount) || 'unknown';
    const maskedExpected = maskAccount(platformAccountNumber) || 'configured platform account';
    return {
      ok: false,
      code: 'RECEIVER_MISMATCH',
      isReceiverMismatch: true,
      maskedActualReceiver: verification.receiverAccount ? maskAccount(verification.receiverAccount) : null,
      message: `Receiver account mismatch: receipt paid to ${maskedActual}, expected ${maskedExpected}.`,
      rawSanitized,
    };
  }

  // 3. Date check: valid timestamp, optional PAYMENT_MAX_AGE_HOURS (0 = unlimited), and after purchase started
  if (!verification.date || Number.isNaN(new Date(verification.date).getTime())) {
    return {
      ok: false,
      code: 'MISSING_PAYMENT_DATE',
      message: 'Could not verify the payment timestamp from the provider record.',
      rawSanitized,
    };
  }
  const txDate = new Date(verification.date);
  const maxAgeHours = getPaymentMaxAgeHours();
  if (maxAgeHours > 0 && now.getTime() - txDate.getTime() > maxAgeHours * 60 * 60 * 1000) {
    return {
      ok: false,
      code: 'PAYMENT_TOO_OLD',
      message: `This transaction is older than ${maxAgeHours} hours and cannot be redeemed.`,
      rawSanitized,
    };
  }

  // Allow 60 seconds clock skew tolerance between user action and provider timestamp.
  // If provider only gave a date-only midnight value (e.g. processingDate YYYYMMDD -> 00:00:00Z),
  // compare calendar date in Ethiopia time (UTC+3) instead of failing same-day checkouts.
  if (purchaseStartedAt) {
    const isUtcMidnight =
      txDate.getUTCHours() === 0 &&
      txDate.getUTCMinutes() === 0 &&
      txDate.getUTCSeconds() === 0 &&
      txDate.getUTCMilliseconds() === 0;
    const isBefore = isUtcMidnight
      ? txDate.toISOString().slice(0, 10) <
        new Date(purchaseStartedAt.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10)
      : txDate.getTime() < purchaseStartedAt.getTime() - 60_000;

    if (isBefore) {
      return {
        ok: false,
        code: 'PAYMENT_BEFORE_PURCHASE',
        message:
          'This transaction occurred before you started this purchase. Please submit a payment made after selecting the package.',
        rawSanitized,
      };
    }
  }

  const paidEtb = Math.floor(Number(verification.amountExtracted || 0));
  if (paidEtb <= 0) {
    return {
      ok: false,
      code: 'INVALID_AMOUNT',
      message: 'Provider returned a zero or invalid payment amount.',
      rawSanitized,
    };
  }

  return {
    ok: true,
    paidEtb,
    receiverMasked: maskAccount(verification.receiverAccount) || maskAccount(platformAccountNumber),
    rawSanitized,
  };
}

/**
 * Manual submission + automatic provider verification with full anti-abuse,
 * SMS parsing, wrong-provider fallback, underpayment/overpayment, and retry queueing.
 */
export async function verifyAndApplyBillingPayment(
  input: SubmitPaymentInput
): Promise<SubmitPaymentResult> {
  const res = await _verifyAndApplyBillingPaymentImpl(input);
  if (!res.ok && !res.error) {
    res.error = res.message;
  }
  return res;
}

async function _verifyAndApplyBillingPaymentImpl(
  input: SubmitPaymentInput
): Promise<SubmitPaymentResult> {
  const now = input.now ?? new Date();
  const attemptWindowMinutes = getFailedPaymentAttemptWindowMinutes();
  const attemptWindowStart = new Date(now.getTime() - attemptWindowMinutes * 60 * 1000);

  // 1. Resolve package + purchase intent
  let intentRecord: any = null;
  let kind: 'SUBSCRIPTION' | 'TOPUP_PACK';
  let targetCode: string;
  let billingCycleMonths: BillingCycleMonths;
  let requiredAmountEtb: number;
  let previousPaidEtb = 0;
  let purchaseStartedAt: Date | undefined = input.purchaseStartedAt;

  if (input.purchaseIntentId) {
    intentRecord = await prisma.purchaseIntent.findUnique({
      where: { id: input.purchaseIntentId },
    });
    if (!intentRecord || intentRecord.organizationId !== input.organizationId) {
      return { ok: false, statusCode: 404, code: 'INTENT_NOT_FOUND', message: 'Purchase session not found.' };
    }
    if (intentRecord.status === 'COMPLETED') {
      return {
        ok: false,
        statusCode: 409,
        code: 'INTENT_COMPLETED',
        message: 'This purchase has already been completed.',
      };
    }
    if (intentRecord.status === 'EXPIRED' || intentRecord.status === 'CANCELLED') {
      return {
        ok: false,
        statusCode: 400,
        code: 'INTENT_EXPIRED',
        message: 'This purchase session has expired. Please start a new purchase.',
      };
    }
    kind = normalizeKind(intentRecord.kind);
    targetCode = intentRecord.targetCode;
    billingCycleMonths = intentRecord.billingCycleMonths as BillingCycleMonths;
    requiredAmountEtb = intentRecord.requiredAmountEtb;
    previousPaidEtb = intentRecord.paidAmountEtb || 0;
    purchaseStartedAt = purchaseStartedAt ?? new Date(intentRecord.createdAt);
  } else {
    if (!input.kind || !input.targetCode) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_PACKAGE',
        message: 'Select a valid plan or top-up pack before submitting payment.',
      };
    }
    const resolved = resolvePackagePrice({
      kind: input.kind,
      targetCode: input.targetCode,
      billingCycleMonths: input.billingCycleMonths,
    });
    if (!resolved.ok) {
      return { ok: false, statusCode: 400, code: 'INVALID_PACKAGE', message: resolved.message };
    }
    kind = normalizeKind(input.kind);
    targetCode = input.targetCode;
    billingCycleMonths = resolved.cycleMonths;
    requiredAmountEtb = resolved.requiredAmountEtb;
  }

  // 2. Parse proof (transaction reference OR pasted SMS) with wrong-provider fallback
  // Note: format/parse typos do not burn the 5/hour verification attempt quota.
  const rawProof = (input.proofText ?? input.txnReference ?? '').trim();
  const extracted = extractBillingProof(rawProof, input.provider);
  if (!extracted.ok) {
    return { ok: false, statusCode: 400, code: 'INVALID_PROOF_FORMAT', message: extracted.reason };
  }

  const effectiveProvider = extracted.provider;
  const cleanRef = extracted.txnReference;
  const platformAccount = getPlatformBillingAccounts().find((a) => a.provider === effectiveProvider);
  if (!platformAccount?.accountNumber) {
    return {
      ok: false,
      statusCode: 500,
      message: `Platform ${effectiveProvider} receiving account is not configured.`,
    };
  }

  // 3. Duplicate reference lookup (one claim per provider+txnReference globally)
  let existing = await prisma.billingPayment.findUnique({
    where: { provider_txnReference: { provider: effectiveProvider, txnReference: cleanRef } },
  });
  if (
    !existing &&
    effectiveProvider === 'CBE' &&
    /^v2-/i.test(cleanRef) &&
    typeof prisma.billingPayment.findFirst === 'function'
  ) {
    existing = await prisma.billingPayment.findFirst({
      where: {
        provider: effectiveProvider,
        txnReference: { equals: cleanRef, mode: 'insensitive' },
      },
    });
  }

  const isSameUserRetryableExisting = Boolean(
    existing &&
      existing.userId === input.userId &&
      existing.organizationId === input.organizationId &&
      (existing.status === 'PENDING' || existing.status === 'ESCALATED' || existing.status === 'REJECTED')
  );

  // 4. Attempt rate limit (5 failed submissions within cooldown window for new attempts;
  // allow finishing an already-submitted PENDING/ESCALATED/REJECTED payment for the same user)
  const maxFailedAttempts = getMaxFailedPaymentAttemptsPerHour();
  const recentFailedAttempts =
    typeof (prisma.auditLog as any).count === 'function'
      ? await prisma.auditLog.count({
          where: {
            targetUserId: input.userId,
            action: 'PAYMENT_FAILED_ATTEMPT',
            createdAt: { gte: attemptWindowStart },
          },
        })
      : 0;

  if (!isSameUserRetryableExisting && recentFailedAttempts >= maxFailedAttempts) {
    await notifyAdminsSuspiciousPayment({
      type: 'RATE_LIMIT_EXCEEDED',
      userId: input.userId,
      organizationId: input.organizationId,
      provider: effectiveProvider,
      txnReference: cleanRef,
      details: `User reached ${recentFailedAttempts} failed payment submissions within ${attemptWindowMinutes} minutes.`,
    });
    return {
      ok: false,
      statusCode: 429,
      code: 'PAYMENT_ATTEMPT_LIMIT_REACHED',
      message: `Too many failed payment attempts (${maxFailedAttempts} in ${attemptWindowMinutes} minutes). Please wait ${attemptWindowMinutes} minutes and try again — verification is automatic.`,
    };
  }

  let retryingPaymentId: string | null = null;
  if (existing) {
    if (existing.userId !== input.userId || existing.organizationId !== input.organizationId) {
      await prisma.auditLog.create({
        data: {
          actorUserId: input.userId,
          actorRole: 'USER',
          action: 'DUPLICATE_PAYMENT_CLAIM',
          targetOrganizationId: input.organizationId,
          targetUserId: input.userId,
          metadata: {
            provider: effectiveProvider,
            txnReference: cleanRef,
            originalOrganizationId: existing.organizationId,
          },
          createdAt: now,
        },
      });
      await recordFailedAttempt({
        organizationId: input.organizationId,
        userId: input.userId,
        provider: effectiveProvider,
        reason: 'Reference claimed by another user',
        code: 'DUPLICATE_PAYMENT_REFERENCE',
        now,
      });
      await notifyAdminsSuspiciousPayment({
        type: 'DUPLICATE_REFERENCE_CLAIM',
        userId: input.userId,
        organizationId: input.organizationId,
        provider: effectiveProvider,
        txnReference: cleanRef,
        details: `Reference already claimed by org ${existing.organizationId}; second user attempt flagged.`,
      });
      return {
        ok: false,
        statusCode: 409,
        code: 'DUPLICATE_PAYMENT_REFERENCE',
        message: 'This transaction reference has already been used by another account and has been flagged for admin review.',
      };
    }

    if (existing.status === 'PENDING' || existing.status === 'ESCALATED' || existing.status === 'REJECTED') {
      // Allow immediate automatic re-verification against the bank/provider instead of locking or forcing admin approval.
      retryingPaymentId = existing.id;
    } else {
      await recordFailedAttempt({
        organizationId: input.organizationId,
        userId: input.userId,
        provider: effectiveProvider,
        reason: 'Reference already used by same account',
        code: 'DUPLICATE_PAYMENT_REFERENCE',
        now,
      });
      return {
        ok: false,
        statusCode: 409,
        code: 'DUPLICATE_PAYMENT_REFERENCE',
        message: 'This transaction reference has already been submitted.',
      };
    }
  }

  // 5. Verify automatically against provider
  const verifier = input.verifierFn ?? defaultBillingVerifier;
  const remainingNeeded = Math.max(1, requiredAmountEtb - previousPaidEtb);
  let verification: BillingVerificationPayload;
  try {
    verification = await verifier({
      provider: effectiveProvider,
      txnReference: cleanRef,
      rawText: rawProof,
      expectedAmount: remainingNeeded,
      registeredAccounts: [
        { accountNumber: platformAccount.accountNumber, accountHolderName: platformAccount.accountHolderName },
      ],
    });
  } catch (err: any) {
    verification = {
      status: 'FAILED_UPSTREAM',
      amountExtracted: 0,
      message: err?.message || 'Provider lookup error',
    };
  }

  const sanitizedRaw = sanitizeRawResponse({
    ...(verification.rawSanitized ?? verification),
    switchedFromSelected: extracted.switchedFromSelected,
  });

  // 6. Edge Case: Provider lookup failed / timed out -> save/update PENDING for immediate retry or background auto-retry
  if (verification.status === 'FAILED_UPSTREAM') {
    try {
      const pendingData = {
        purchaseIntentId: intentRecord?.id ?? null,
        purchaseStartedAt: purchaseStartedAt ?? null,
        kind,
        targetCode,
        billingCycleMonths,
        amountEtb: 0,
        requiredAmountEtb,
        provider: effectiveProvider,
        txnReference: cleanRef,
        receiverAccount: maskAccount(platformAccount.accountNumber),
        status: 'PENDING' as const,
        verificationResult: 'FAILED_UPSTREAM',
        rawResponseSanitized: sanitizedRaw,
        rejectionReason: scrubSensitiveNumbers(verification.message) || 'Provider lookup timed out',
        nextRetryAt: new Date(now.getTime() + getPendingPaymentRetryDelayMs()),
        updatedAt: now,
      };
      const pendingPayment = retryingPaymentId
        ? await prisma.billingPayment.update({
            where: { id: retryingPaymentId },
            data: pendingData,
          })
        : await prisma.billingPayment.create({
            data: {
              organizationId: input.organizationId,
              userId: input.userId,
              ...pendingData,
              retryCount: 0,
              createdAt: now,
            },
          });
      return {
        ok: false,
        pending: true,
        statusCode: 202,
        code: 'PAYMENT_PENDING',
        paymentId: pendingPayment.id,
        purchaseIntentId: intentRecord?.id,
        switchedFromSelected: extracted.switchedFromSelected,
        fallbackNotice: extracted.fallbackNotice,
        message:
          'We could not reach the bank right now. Your payment reference is saved and will retry automatically — or tap Verify my payment again in a few seconds.',
      };
    } catch (err: any) {
      if (isUniqueConstraintError(err)) {
        return {
          ok: false,
          statusCode: 409,
          code: 'DUPLICATE_PAYMENT_REFERENCE',
          message: 'This transaction reference has already been submitted.',
        };
      }
      throw err;
    }
  }

  // 7. Strict check evaluation (status, receiver match, date recency & after intent, positive amount)
  const evaluation = evaluateProviderResult({
    verification: { ...verification, rawSanitized: sanitizedRaw },
    platformAccountNumber: platformAccount.accountNumber,
    purchaseStartedAt,
    now,
  });

  if (!evaluation.ok) {
    if (!retryingPaymentId) {
      await recordFailedAttempt({
        organizationId: input.organizationId,
        userId: input.userId,
        provider: effectiveProvider,
        reason: evaluation.message,
        code: evaluation.code,
        now,
      });
    }
    if (evaluation.isReceiverMismatch) {
      await prisma.auditLog.create({
        data: {
          actorUserId: input.userId,
          actorRole: 'USER',
          action: 'PAYMENT_RECEIVER_MISMATCH',
          targetOrganizationId: input.organizationId,
          targetUserId: input.userId,
          metadata: {
            provider: effectiveProvider,
            txnReference: cleanRef,
            actualReceiver: evaluation.maskedActualReceiver,
            expectedReceiver: maskAccount(platformAccount.accountNumber),
          },
          createdAt: now,
        },
      });
      await notifyAdminsSuspiciousPayment({
        type: 'RECEIVER_MISMATCH',
        userId: input.userId,
        organizationId: input.organizationId,
        provider: effectiveProvider,
        txnReference: cleanRef,
        maskedReceiver: evaluation.maskedActualReceiver,
        details: evaluation.message,
      });
    }
    if (retryingPaymentId) {
      await prisma.billingPayment.update({
        where: { id: retryingPaymentId },
        data: {
          txnReference: cleanRef,
          status: 'REJECTED',
          verificationResult: evaluation.code,
          rawResponseSanitized: evaluation.rawSanitized,
          rejectionReason: scrubSensitiveNumbers(evaluation.message),
          updatedAt: now,
        },
      });
    }
    return {
      ok: false,
      statusCode: 400,
      code: evaluation.code,
      message: evaluation.message,
      switchedFromSelected: extracted.switchedFromSelected,
      fallbackNotice: extracted.fallbackNotice,
    };
  }

  const cumulativePaidEtb = previousPaidEtb + evaluation.paidEtb;

  // 8. Edge Case: Underpayment -> do NOT activate, persist UNDERPAID + PurchaseIntent shortfall
  if (cumulativePaidEtb < requiredAmountEtb) {
    const shortfallEtb = requiredAmountEtb - cumulativePaidEtb;
    try {
      const underpaidResult = await prisma.$transaction(async (tx) => {
        let intentId = intentRecord?.id as string | undefined;
        if (intentId) {
          await tx.purchaseIntent.update({
            where: { id: intentId },
            data: { paidAmountEtb: cumulativePaidEtb, status: 'UNDERPAID', updatedAt: now },
          });
        } else {
          const createdIntent = await tx.purchaseIntent.create({
            data: {
              organizationId: input.organizationId,
              userId: input.userId,
              kind,
              targetCode,
              billingCycleMonths,
              requiredAmountEtb,
              paidAmountEtb: cumulativePaidEtb,
              status: 'UNDERPAID',
              createdAt: now,
              updatedAt: now,
            },
          });
          intentId = createdIntent.id;
        }

        const underpaidData = {
          purchaseIntentId: intentId,
          purchaseStartedAt: purchaseStartedAt ?? null,
          kind,
          targetCode,
          billingCycleMonths,
          amountEtb: evaluation.paidEtb,
          requiredAmountEtb,
          provider: effectiveProvider,
          txnReference: cleanRef,
          receiverAccount: evaluation.receiverMasked,
          status: 'UNDERPAID' as const,
          verificationResult: 'UNDERPAID',
          rawResponseSanitized: evaluation.rawSanitized,
          rejectionReason: `Underpaid by ${shortfallEtb} ETB`,
          updatedAt: now,
        };
        const payment = retryingPaymentId
          ? await tx.billingPayment.update({
              where: { id: retryingPaymentId },
              data: underpaidData,
            })
          : await tx.billingPayment.create({
              data: {
                organizationId: input.organizationId,
                userId: input.userId,
                ...underpaidData,
                createdAt: now,
              },
            });

        await tx.auditLog.create({
          data: {
            actorUserId: input.userId,
            actorRole: 'USER',
            action: 'PAYMENT_UNDERPAID',
            targetOrganizationId: input.organizationId,
            targetUserId: input.userId,
            metadata: {
              paymentId: payment.id,
              purchaseIntentId: intentId,
              paidEtb: cumulativePaidEtb,
              requiredAmountEtb,
              shortfallEtb,
              provider: effectiveProvider,
              txnReference: cleanRef,
            },
            createdAt: now,
          },
        });

        return { payment, intentId };
      });

      return {
        ok: false,
        statusCode: 400,
        code: 'UNDERPAID',
        paymentId: underpaidResult.payment.id,
        purchaseIntentId: underpaidResult.intentId,
        paidEtb: cumulativePaidEtb,
        requiredAmountEtb,
        shortfallEtb,
        switchedFromSelected: extracted.switchedFromSelected,
        fallbackNotice: extracted.fallbackNotice,
        message: `Underpayment: verified ${cumulativePaidEtb} ETB out of ${requiredAmountEtb} ETB. Shortfall: ${shortfallEtb} ETB. Please pay the remaining ${shortfallEtb} ETB and submit the second reference, or contact admin for review.`,
      };
    } catch (err: any) {
      if (isUniqueConstraintError(err)) {
        return {
          ok: false,
          statusCode: 409,
          code: 'DUPLICATE_PAYMENT_REFERENCE',
          message: 'This transaction reference has already been submitted.',
        };
      }
      throw err;
    }
  }

  // 9. Atomic & idempotent activation in ONE database transaction
  const overpaymentEtb = cumulativePaidEtb - requiredAmountEtb;
  let txResult: { payment: any; balance: QuotaBalanceSummary };
  try {
    txResult = await prisma.$transaction(async (tx) => {
      const verifiedData = {
        purchaseIntentId: intentRecord?.id ?? null,
        purchaseStartedAt: purchaseStartedAt ?? null,
        kind,
        targetCode,
        billingCycleMonths,
        amountEtb: evaluation.paidEtb,
        requiredAmountEtb,
        provider: effectiveProvider,
        txnReference: cleanRef,
        receiverAccount: evaluation.receiverMasked,
        status: 'VERIFIED' as const,
        verificationResult: 'VERIFIED',
        rawResponseSanitized: evaluation.rawSanitized,
        rejectionReason: null,
        verifiedByUserId: input.userId,
        verifiedAt: now,
        updatedAt: now,
      };
      const payment = retryingPaymentId
        ? await tx.billingPayment.update({
            where: { id: retryingPaymentId },
            data: verifiedData,
          })
        : await tx.billingPayment.create({
            data: {
              organizationId: input.organizationId,
              userId: input.userId,
              ...verifiedData,
              createdAt: now,
            },
          });

      if (intentRecord?.id) {
        await tx.billingPayment.updateMany({
          where: { purchaseIntentId: intentRecord.id, status: 'UNDERPAID' },
          data: { status: 'VERIFIED', verifiedAt: now, verifiedByUserId: input.userId, rejectionReason: null },
        });
        await tx.purchaseIntent.update({
          where: { id: intentRecord.id },
          data: { status: 'COMPLETED', paidAmountEtb: cumulativePaidEtb, updatedAt: now },
        });
      }

      const balance = await activatePackageInTx(tx, {
        organizationId: input.organizationId,
        userId: input.userId,
        kind,
        targetCode,
        billingCycleMonths,
        paidEtb: cumulativePaidEtb,
        provider: effectiveProvider,
        txnReference: cleanRef,
        paymentId: payment.id,
        now,
      });

      if (overpaymentEtb > 0) {
        await tx.auditLog.create({
          data: {
            actorUserId: input.userId,
            actorRole: 'USER',
            action: 'PAYMENT_OVERPAYMENT',
            targetOrganizationId: input.organizationId,
            targetUserId: input.userId,
            metadata: {
              paymentId: payment.id,
              overpaymentEtb,
              paidEtb: cumulativePaidEtb,
              requiredAmountEtb,
              provider: effectiveProvider,
              txnReference: cleanRef,
            },
            createdAt: now,
          },
        });
      }

      return { payment, balance };
    });
  } catch (err: any) {
    if (isUniqueConstraintError(err)) {
      return {
        ok: false,
        statusCode: 409,
        code: 'DUPLICATE_PAYMENT_REFERENCE',
        message: 'This transaction reference has already been submitted.',
      };
    }
    throw err;
  }

  if (overpaymentEtb > 0) {
    await notifyAdminsSuspiciousPayment({
      type: 'PAYMENT_OVERPAYMENT',
      userId: input.userId,
      organizationId: input.organizationId,
      provider: effectiveProvider,
      txnReference: cleanRef,
      maskedReceiver: evaluation.receiverMasked,
      details: `Overpayment of ${overpaymentEtb} ETB detected (${cumulativePaidEtb} ETB paid vs ${requiredAmountEtb} ETB required for ${targetCode}). Package activated and difference logged.`,
    });
  }

  return {
    ok: true,
    statusCode: 200,
    payment: txResult.payment,
    balance: txResult.balance,
    paymentId: txResult.payment.id,
    purchaseIntentId: intentRecord?.id,
    overpaymentEtb,
    switchedFromSelected: extracted.switchedFromSelected,
    fallbackNotice: extracted.fallbackNotice,
    message:
      overpaymentEtb > 0
        ? `Payment verified and package activated. Note: an overpayment of ${overpaymentEtb} ETB was logged for admin review.`
        : 'Payment verified and applied successfully.',
  };
}

async function sendTelegramUserNotification(userId: string, text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { telegramUserId: true, telegramId: true },
    });
    const chatId = user?.telegramUserId ?? user?.telegramId;
    if (!chatId) return;
    const api = new Api(token);
    await api.sendMessage(chatId.toString(), text, { parse_mode: 'HTML' }).catch(() => {});
  } catch {
    // Non-blocking notification
  }
}

/**
 * Background retry job for PENDING payments whose provider lookup timed out.
 * Escalates to ESCALATED + alerts admin after max retries.
 */
export async function runPendingPaymentsRetryJob(
  verifierFn: BillingVerifierFn = defaultBillingVerifier,
  now: Date = new Date()
): Promise<{ checked: number; verified: number; escalated: number; rejected: number }> {
  const duePayments = await prisma.billingPayment.findMany({
    where: {
      status: 'PENDING',
      OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
    },
    take: 20,
    orderBy: { createdAt: 'asc' },
  });

  const maxRetries = getPendingPaymentMaxRetries();
  const baseDelayMs = getPendingPaymentRetryDelayMs();
  let verified = 0;
  let escalated = 0;
  let rejected = 0;

  for (const payment of duePayments) {
    const provider = payment.provider as PaymentProvider;
    const platformAccount = getPlatformBillingAccounts().find((a) => a.provider === provider);
    if (!platformAccount?.accountNumber) continue;

    let intentRecord: any = null;
    if (payment.purchaseIntentId) {
      intentRecord = await prisma.purchaseIntent.findUnique({ where: { id: payment.purchaseIntentId } });
    }
    const previousPaid = intentRecord?.paidAmountEtb || 0;
    const requiredAmountEtb = payment.requiredAmountEtb || payment.amountEtb || 0;

    let verification: BillingVerificationPayload;
    try {
      verification = await verifierFn({
        provider,
        txnReference: payment.txnReference,
        expectedAmount: Math.max(1, requiredAmountEtb - previousPaid),
        registeredAccounts: [
          { accountNumber: platformAccount.accountNumber, accountHolderName: platformAccount.accountHolderName },
        ],
      });
    } catch (err: any) {
      verification = {
        status: 'FAILED_UPSTREAM',
        amountExtracted: 0,
        message: err?.message || 'Retry provider error',
      };
    }

    if (verification.status === 'FAILED_UPSTREAM') {
      const nextCount = (payment.retryCount || 0) + 1;
      if (nextCount >= maxRetries) {
        await prisma.billingPayment.update({
          where: { id: payment.id },
          data: {
            status: 'ESCALATED',
            retryCount: nextCount,
            escalatedAt: now,
            nextRetryAt: null,
            rejectionReason: 'Provider verification timed out after multiple retries; escalated to admin.',
            updatedAt: now,
          },
        });
        await prisma.auditLog.create({
          data: {
            actorRole: 'SYSTEM',
            action: 'PAYMENT_ESCALATED',
            targetOrganizationId: payment.organizationId,
            targetUserId: payment.userId,
            metadata: { paymentId: payment.id, provider, txnReference: payment.txnReference, retries: nextCount },
            createdAt: now,
          },
        });
        await notifyAdminsSuspiciousPayment({
          type: 'PENDING_ESCALATED',
          userId: payment.userId,
          organizationId: payment.organizationId,
          provider,
          txnReference: payment.txnReference,
          details: `Pending payment failed automatic lookup ${nextCount} times and has been escalated for manual admin review.`,
        });
        await sendTelegramUserNotification(
          payment.userId,
          `⏳ <b>Payment Under Admin Review</b>\nWe could not reach ${provider} automatically for reference <code>${payment.txnReference}</code>. An admin has been notified to review it.`
        );
        escalated++;
      } else {
        await prisma.billingPayment.update({
          where: { id: payment.id },
          data: {
            retryCount: nextCount,
            nextRetryAt: new Date(now.getTime() + baseDelayMs * nextCount),
            updatedAt: now,
          },
        });
      }
      continue;
    }

    const evaluation = evaluateProviderResult({
      verification,
      platformAccountNumber: platformAccount.accountNumber,
      purchaseStartedAt: payment.purchaseStartedAt ?? intentRecord?.createdAt ?? null,
      now,
    });

    if (!evaluation.ok) {
      await prisma.billingPayment.update({
        where: { id: payment.id },
        data: {
          status: 'REJECTED',
          verificationResult: evaluation.code,
          rawResponseSanitized: evaluation.rawSanitized,
          rejectionReason: evaluation.message,
          nextRetryAt: null,
          updatedAt: now,
        },
      });
      await sendTelegramUserNotification(
        payment.userId,
        `❌ <b>Payment Rejected</b>\nReference <code>${payment.txnReference}</code> (${provider}) could not be approved:\n${evaluation.message}`
      );
      rejected++;
      continue;
    }

    const cumulativePaid = previousPaid + evaluation.paidEtb;
    if (requiredAmountEtb > 0 && cumulativePaid < requiredAmountEtb) {
      const shortfall = requiredAmountEtb - cumulativePaid;
      await prisma.$transaction(async (tx) => {
        if (intentRecord?.id) {
          await tx.purchaseIntent.update({
            where: { id: intentRecord.id },
            data: { paidAmountEtb: cumulativePaid, status: 'UNDERPAID', updatedAt: now },
          });
        }
        await tx.billingPayment.update({
          where: { id: payment.id },
          data: {
            status: 'UNDERPAID',
            amountEtb: evaluation.paidEtb,
            receiverAccount: evaluation.receiverMasked,
            verificationResult: 'UNDERPAID',
            rawResponseSanitized: evaluation.rawSanitized,
            rejectionReason: `Underpaid by ${shortfall} ETB`,
            nextRetryAt: null,
            updatedAt: now,
          },
        });
      });
      await sendTelegramUserNotification(
        payment.userId,
        `⚠️ <b>Partial Payment Verified</b>\nReference <code>${payment.txnReference}</code> verified <b>${evaluation.paidEtb} ETB</b>. Shortfall: <b>${shortfall} ETB</b>. Please pay the remaining amount and submit your second reference.`
      );
      continue;
    }

    const overpayment = Math.max(0, cumulativePaid - requiredAmountEtb);
    const balance = await prisma.$transaction(async (tx) => {
      await tx.billingPayment.update({
        where: { id: payment.id },
        data: {
          status: 'VERIFIED',
          amountEtb: evaluation.paidEtb,
          receiverAccount: evaluation.receiverMasked,
          verificationResult: 'VERIFIED',
          rawResponseSanitized: evaluation.rawSanitized,
          rejectionReason: null,
          nextRetryAt: null,
          verifiedByUserId: payment.userId,
          verifiedAt: now,
          updatedAt: now,
        },
      });
      if (intentRecord?.id) {
        await tx.billingPayment.updateMany({
          where: { purchaseIntentId: intentRecord.id, status: 'UNDERPAID' },
          data: { status: 'VERIFIED', verifiedAt: now, rejectionReason: null },
        });
        await tx.purchaseIntent.update({
          where: { id: intentRecord.id },
          data: { status: 'COMPLETED', paidAmountEtb: cumulativePaid, updatedAt: now },
        });
      }
      return activatePackageInTx(tx, {
        organizationId: payment.organizationId,
        userId: payment.userId,
        kind: payment.kind as 'PLAN' | 'TOPUP_PACK',
        targetCode: payment.targetCode,
        billingCycleMonths: payment.billingCycleMonths as BillingCycleMonths,
        paidEtb: cumulativePaid,
        provider,
        txnReference: payment.txnReference,
        paymentId: payment.id,
        now,
      });
    });

    if (overpayment > 0) {
      await notifyAdminsSuspiciousPayment({
        type: 'PAYMENT_OVERPAYMENT',
        userId: payment.userId,
        organizationId: payment.organizationId,
        provider,
        txnReference: payment.txnReference,
        details: `Overpayment of ${overpayment} ETB detected on retried pending payment.`,
      });
    }

    await sendTelegramUserNotification(
      payment.userId,
      `✅ <b>Payment Verified!</b>\nYour ${payment.targetCode} purchase via ${provider} (<code>${payment.txnReference}</code>) is now active.\nRemaining verifications: <b>${balance.totalRemaining}</b>.`
    );
    verified++;
  }

  return { checked: duePayments.length, verified, escalated, rejected };
}

let paymentRetryTimer: NodeJS.Timeout | null = null;

export function startPaymentRetryScheduler(): void {
  if (paymentRetryTimer) return;
  const intervalMs = 2 * 60 * 1000;
  paymentRetryTimer = setInterval(async () => {
    try {
      const res = await runPendingPaymentsRetryJob();
      if (res.checked > 0) {
        logger.info(
          `[PaymentRetry] Processed pending billing payments: checked=${res.checked}, verified=${res.verified}, escalated=${res.escalated}, rejected=${res.rejected}`
        );
      }
    } catch (err: any) {
      logger.error(`[PaymentRetry] Background job error: ${err?.message || err}`);
    }
  }, intervalMs);
  paymentRetryTimer.unref();
}

export function stopPaymentRetryScheduler(): void {
  if (paymentRetryTimer) {
    clearInterval(paymentRetryTimer);
    paymentRetryTimer = null;
  }
}

/**
 * Admin: List billing payments with masked phones/accounts for review.
 */
export async function adminListPayments(params?: { status?: string; limit?: number }) {
  const status = params?.status?.trim().toUpperCase();
  const limit = Math.min(Math.max(params?.limit ?? 50, 1), 200);
  const rows = await prisma.billingPayment.findMany({
    where: status ? { status } : undefined,
    include: {
      organization: { select: { id: true, name: true, phone: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });

  return rows.map((p: any) => ({
    id: p.id,
    organizationId: p.organizationId,
    organizationName: p.organization?.name ?? null,
    organizationPhoneMasked: maskPhone(p.organization?.phone),
    userId: p.userId,
    purchaseIntentId: p.purchaseIntentId,
    kind: p.kind,
    targetCode: p.targetCode,
    billingCycleMonths: p.billingCycleMonths,
    amountEtb: p.amountEtb,
    requiredAmountEtb: p.requiredAmountEtb,
    provider: p.provider,
    txnReference: p.txnReference,
    receiverAccountMasked: maskAccount(p.receiverAccount),
    status: p.status,
    verificationResult: p.verificationResult,
    rejectionReason: scrubSensitiveNumbers(p.rejectionReason),
    retryCount: p.retryCount,
    escalatedAt: p.escalatedAt,
    verifiedAt: p.verifiedAt,
    createdAt: p.createdAt,
  }));
}

/**
 * Admin: Manually approve a pending/escalated/underpaid/rejected payment and activate package.
 */
export async function adminApprovePayment(params: {
  paymentId: string;
  actorUserId?: string;
  actorTelegramId?: bigint;
  note?: string;
  now?: Date;
}) {
  const now = params.now ?? new Date();
  const result = await prisma.$transaction(async (tx) => {
    const payment = await tx.billingPayment.findUnique({ where: { id: params.paymentId } });
    if (!payment) {
      return { ok: false as const, statusCode: 404, message: 'Payment record not found.' };
    }
    if (payment.status === 'VERIFIED') {
      return { ok: false as const, statusCode: 409, message: 'Payment is already verified.' };
    }
    if (payment.status === 'REFUNDED') {
      return { ok: false as const, statusCode: 409, message: 'Refunded payments cannot be approved.' };
    }

    const updatedPayment = await tx.billingPayment.update({
      where: { id: payment.id },
      data: {
        status: 'VERIFIED',
        verificationResult: 'ADMIN_APPROVED',
        rejectionReason: params.note ? `Admin approved: ${params.note}` : null,
        verifiedByUserId: params.actorUserId ?? 'ADMIN_TELEGRAM',
        verifiedAt: now,
        nextRetryAt: null,
        updatedAt: now,
      },
    });

    if (payment.purchaseIntentId) {
      await tx.billingPayment.updateMany({
        where: { purchaseIntentId: payment.purchaseIntentId, status: 'UNDERPAID' },
        data: { status: 'VERIFIED', verifiedAt: now },
      });
      await tx.purchaseIntent.update({
        where: { id: payment.purchaseIntentId },
        data: { status: 'COMPLETED', updatedAt: now },
      });
    }

    const balance = await activatePackageInTx(tx, {
      organizationId: payment.organizationId,
      userId: payment.userId,
      kind: payment.kind as 'PLAN' | 'TOPUP_PACK',
      targetCode: payment.targetCode,
      billingCycleMonths: payment.billingCycleMonths as BillingCycleMonths,
      paidEtb: payment.requiredAmountEtb || payment.amountEtb,
      provider: payment.provider,
      txnReference: payment.txnReference,
      paymentId: payment.id,
      now,
    });

    await tx.auditLog.create({
      data: {
        actorUserId: params.actorUserId ?? null,
        actorTelegramId: params.actorTelegramId ?? null,
        actorRole: 'SUPER_ADMIN',
        action: 'ADMIN_APPROVE_PAYMENT',
        targetOrganizationId: payment.organizationId,
        targetUserId: payment.userId,
        metadata: {
          paymentId: payment.id,
          txnReference: payment.txnReference,
          note: params.note ?? null,
        },
        createdAt: now,
      },
    });

    return { ok: true as const, statusCode: 200, payment: updatedPayment, balance };
  });

  if (result.ok) {
    await sendTelegramUserNotification(
      result.payment.userId,
      `✅ <b>Payment Approved by Admin</b>\nYour ${result.payment.targetCode} payment (<code>${result.payment.txnReference}</code>) has been approved.\nRemaining verifications: <b>${result.balance.totalRemaining}</b>.`
    );
  }
  return result;
}

/**
 * Admin: Reject a pending/escalated/underpaid payment.
 */
export async function adminRejectPayment(params: {
  paymentId: string;
  actorUserId?: string;
  actorTelegramId?: bigint;
  reason: string;
  now?: Date;
}) {
  const now = params.now ?? new Date();
  const payment = await prisma.billingPayment.findUnique({ where: { id: params.paymentId } });
  if (!payment) {
    return { ok: false as const, statusCode: 404, message: 'Payment record not found.' };
  }
  if (payment.status === 'VERIFIED' || payment.status === 'REFUNDED') {
    return {
      ok: false as const,
      statusCode: 409,
      message: `Cannot reject a payment in ${payment.status} status. Use refund instead.`,
    };
  }

  const safeReason = scrubSensitiveNumbers(params.reason) || 'Rejected by admin';
  const updated = await prisma.billingPayment.update({
    where: { id: payment.id },
    data: {
      status: 'REJECTED',
      verificationResult: 'ADMIN_REJECTED',
      rejectionReason: safeReason,
      nextRetryAt: null,
      updatedAt: now,
    },
  });

  await prisma.auditLog.create({
    data: {
      actorUserId: params.actorUserId ?? null,
      actorTelegramId: params.actorTelegramId ?? null,
      actorRole: 'SUPER_ADMIN',
      action: 'ADMIN_REJECT_PAYMENT',
      targetOrganizationId: payment.organizationId,
      targetUserId: payment.userId,
      metadata: { paymentId: payment.id, txnReference: payment.txnReference, reason: safeReason },
      createdAt: now,
    },
  });

  await sendTelegramUserNotification(
    payment.userId,
    `❌ <b>Payment Rejected</b>\nReference <code>${payment.txnReference}</code> was rejected by admin review.\nReason: ${safeReason}`
  );

  return { ok: true as const, statusCode: 200, payment: updated };
}

/**
 * Admin: Refund a verified payment and revoke unspent credits / downgrade active paid plan to FREE.
 */
export async function adminRefundPayment(params: {
  paymentId: string;
  actorUserId?: string;
  actorTelegramId?: bigint;
  reason: string;
  now?: Date;
}) {
  const now = params.now ?? new Date();
  const safeReason = scrubSensitiveNumbers(params.reason) || 'Refunded by admin';

  const result = await prisma.$transaction(async (tx) => {
    const payment = await tx.billingPayment.findUnique({ where: { id: params.paymentId } });
    if (!payment) {
      return { ok: false as const, statusCode: 404, message: 'Payment record not found.' };
    }
    if (payment.status === 'REFUNDED') {
      return { ok: false as const, statusCode: 409, message: 'Payment has already been refunded.' };
    }
    if (payment.status !== 'VERIFIED') {
      return { ok: false as const, statusCode: 400, message: 'Only VERIFIED payments can be refunded.' };
    }

    const updatedPayment = await tx.billingPayment.update({
      where: { id: payment.id },
      data: {
        status: 'REFUNDED',
        verificationResult: 'ADMIN_REFUNDED',
        rejectionReason: safeReason,
        updatedAt: now,
      },
    });

    if (payment.kind === 'TOPUP_PACK') {
      const { sub: curSub, activePacks: activePacksBefore } = await syncSubscriptionAndPacksInTx(
        tx,
        payment.organizationId,
        now
      );
      const balBefore = computeBalanceSummary(curSub, activePacksBefore);
      const packs = await tx.creditPack.findMany({
        where: { organizationId: payment.organizationId, sourcePaymentId: payment.id, status: 'ACTIVE' },
      });
      let revokedTotal = 0;
      for (const pack of packs) {
        const revoked = pack.remainingCredits || 0;
        await tx.creditPack.update({
          where: { id: pack.id },
          data: { remainingCredits: 0, status: 'REFUNDED' },
        });
        if (revoked > 0) {
          revokedTotal += revoked;
          await tx.usageLedger.create({
            data: {
              organizationId: payment.organizationId,
              userId: payment.userId,
              idempotencyKey: `refund:${payment.id}:${pack.id}`,
              entryType: 'ADMIN_ADJUSTMENT',
              allowanceSource: 'TOPUP',
              delta: -revoked,
              planDelta: 0,
              topupDelta: -revoked,
              balanceAfter: Math.max(0, balBefore.totalRemaining - revokedTotal),
              creditPackId: pack.id,
              reason: `Admin refund for payment ${payment.txnReference}: ${safeReason}`,
              createdAt: now,
            },
          });
        }
      }
    } else if (normalizeKind(payment.kind as any) === 'SUBSCRIPTION') {
      const freePlan = getPlanDefinition('FREE')!;
      const sub = await ensureSubscriptionInTx(
        tx,
        payment.organizationId,
        { ownerUserId: payment.userId },
        now
      );
      if (sub.planCode === payment.targetCode) {
        await tx.subscription.update({
          where: { organizationId: payment.organizationId },
          data: {
            planCode: 'FREE',
            billingCycleMonths: 1,
            monthlyAllowance: freePlan.monthlyLimit,
            usedInPeriod: Math.min(sub.usedInPeriod, freePlan.monthlyLimit),
            pendingPlanCode: null,
            pendingBillingCycleMonths: null,
          },
        });
      }
    }

    await tx.auditLog.create({
      data: {
        actorUserId: params.actorUserId ?? null,
        actorTelegramId: params.actorTelegramId ?? null,
        actorRole: 'SUPER_ADMIN',
        action: 'ADMIN_REFUND_PAYMENT',
        targetOrganizationId: payment.organizationId,
        targetUserId: payment.userId,
        metadata: { paymentId: payment.id, txnReference: payment.txnReference, reason: safeReason },
        createdAt: now,
      },
    });

    const syncedAfter = await syncSubscriptionAndPacksInTx(tx, payment.organizationId, now);
    const balance = computeBalanceSummary(syncedAfter.sub, syncedAfter.activePacks);
    return { ok: true as const, statusCode: 200, payment: updatedPayment, balance };
  });

  if (result.ok) {
    await sendTelegramUserNotification(
      result.payment.userId,
      `↩️ <b>Payment Refunded</b>\nYour payment (<code>${result.payment.txnReference}</code>) has been refunded and adjusted.\nReason: ${safeReason}`
    );
  }
  return result;
}
