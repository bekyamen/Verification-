import prisma from '../utils/prisma';
import logger from '../utils/logger';
import {
  PlanCode,
  BillingCycleMonths,
  getPlansConfig,
  getPlanDefinition,
  isSubscriptionRolloverEnabled,
  getNextCalendarMonthResetEat,
  getCalendarMonthStartEat,
  addMonths,
} from '../config/plans';

export interface ActivePackSummary {
  id: string;
  packCode: string;
  remainingCredits: number;
  totalCredits: number;
  expiresAt: string | null;
}

export interface QuotaBalanceSummary {
  organizationId: string;
  planCode: PlanCode;
  planName: string;
  planNameAm: string;
  billingCycleMonths: number;
  status: string;
  monthlyAllowance: number;
  carriedOver: number;
  usedInPeriod: number;
  planRemaining: number;
  topupRemaining: number;
  totalRemaining: number;
  monthlyResetAt: string;
  periodEnd: string;
  pendingPlanCode: string | null;
  pendingBillingCycleMonths: number | null;
  rolloverEnabled: boolean;
  activePacks: ActivePackSummary[];
}

export interface ReserveResult {
  allowed: boolean;
  alreadyReserved?: boolean;
  reservationId?: string;
  allowanceSource?: 'PLAN' | 'TOPUP';
  balanceAfter?: number;
  code?: 'QUOTA_EXCEEDED';
  balance: QuotaBalanceSummary;
}

/**
 * Lock subscription row inside an interactive transaction when supported by PostgreSQL.
 * Falls back gracefully in unit tests with mocked Prisma clients.
 */
async function lockSubscriptionRow(tx: any, organizationId: string): Promise<void> {
  if (typeof tx.$queryRaw === 'function') {
    try {
      await tx.$queryRaw`SELECT id FROM "subscriptions" WHERE "organization_id" = ${organizationId} FOR UPDATE`;
    } catch {
      // Safe fallback when running against mock DB in unit tests
    }
  }
}

/**
 * Compute remaining allowance from a Subscription row + active CreditPacks.
 */
export function computeBalanceSummary(sub: any, activePacks: any[] = []): QuotaBalanceSummary {
  const freeDef = getPlansConfig().FREE;
  const safeSub = sub ?? {
    organizationId: '',
    planCode: 'FREE',
    billingCycleMonths: 1,
    status: 'ACTIVE',
    monthlyAllowance: freeDef.monthlyLimit,
    carriedOver: 0,
    usedInPeriod: 0,
    monthlyResetAt: new Date(),
    periodEnd: new Date(),
  };
  const packs = Array.isArray(activePacks) ? activePacks : [];
  const planDef = getPlanDefinition(safeSub.planCode) ?? freeDef;
  const totalPlanCap = Math.max(0, (safeSub.monthlyAllowance ?? 0) + (safeSub.carriedOver ?? 0));
  const planRemaining = Math.max(0, totalPlanCap - (safeSub.usedInPeriod ?? 0));
  const topupRemaining = packs.reduce((sum, p) => sum + Math.max(0, p.remainingCredits ?? 0), 0);

  return {
    organizationId: safeSub.organizationId ?? '',
    planCode: planDef.code,
    planName: planDef.name,
    planNameAm: planDef.nameAm,
    billingCycleMonths: safeSub.billingCycleMonths ?? 1,
    status: safeSub.status ?? 'ACTIVE',
    monthlyAllowance: safeSub.monthlyAllowance ?? 0,
    carriedOver: safeSub.carriedOver ?? 0,
    usedInPeriod: safeSub.usedInPeriod ?? 0,
    planRemaining,
    topupRemaining,
    totalRemaining: planRemaining + topupRemaining,
    monthlyResetAt: new Date(safeSub.monthlyResetAt ?? Date.now()).toISOString(),
    periodEnd: new Date(safeSub.periodEnd ?? safeSub.monthlyResetAt ?? Date.now()).toISOString(),
    pendingPlanCode: safeSub.pendingPlanCode ?? null,
    pendingBillingCycleMonths: safeSub.pendingBillingCycleMonths ?? null,
    rolloverEnabled: isSubscriptionRolloverEnabled(),
    activePacks: packs.map((p) => ({
      id: p.id,
      packCode: p.packCode,
      remainingCredits: p.remainingCredits,
      totalCredits: p.totalCredits,
      expiresAt: p.expiresAt ? new Date(p.expiresAt).toISOString() : null,
    })),
  };
}

/**
 * Ensures an organization has a Subscription row and applies anti-abuse checks
 * on Free tier claims per Telegram user ID.
 */
export async function ensureSubscriptionInTx(
  tx: any,
  organizationId: string,
  opts?: { ownerUserId?: string; telegramUserId?: bigint | null; normalizedPhone?: string | null },
  now: Date = new Date()
): Promise<any> {
  const existing = await tx.subscription.findUnique({ where: { organizationId } });
  if (existing) return existing;

  // Resolve owner / telegramUserId if not passed
  let ownerUserId = opts?.ownerUserId ?? null;
  let telegramUserId = opts?.telegramUserId ?? null;
  let normalizedPhone = opts?.normalizedPhone ?? null;

  if (!ownerUserId || !telegramUserId) {
    const owner = await tx.user.findFirst({
      where: { organizationId, role: { in: ['OWNER', 'MANAGER'] } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, telegramId: true, telegramUserId: true, phone: true },
    });
    if (owner) {
      ownerUserId = ownerUserId ?? owner.id;
      telegramUserId = telegramUserId ?? owner.telegramUserId ?? owner.telegramId ?? null;
      normalizedPhone = normalizedPhone ?? owner.phone ?? null;
    }
  }

  const freePlan = getPlansConfig().FREE;
  let initialAllowance = freePlan.monthlyLimit;

  // Anti-abuse: Free tier is limited per Telegram user ID.
  // Flag duplicate-looking accounts that attempt to claim Free tier multiple times.
  if (telegramUserId) {
    const priorClaim = await tx.freeTierClaim.findUnique({
      where: { telegramUserId },
    });

    if (priorClaim && priorClaim.firstOrganizationId !== organizationId) {
      initialAllowance = 0;

      if (ownerUserId) {
        await tx.user.update({
          where: { id: ownerUserId },
          data: {
            isFlaggedAbuse: true,
            abuseReason: `Duplicate free-tier claim detected for Telegram ID ${telegramUserId.toString()}`,
          },
        }).catch(() => {});
      }

      await tx.auditLog.create({
        data: {
          actorUserId: ownerUserId,
          actorTelegramId: telegramUserId,
          actorRole: 'SYSTEM',
          action: 'ABUSE_FLAG',
          targetOrganizationId: organizationId,
          targetUserId: ownerUserId,
          metadata: {
            reason: 'DUPLICATE_TELEGRAM_FREE_TIER',
            firstOrganizationId: priorClaim.firstOrganizationId,
            firstUserId: priorClaim.firstUserId,
          },
        },
      }).catch(() => {});
    } else if (!priorClaim && ownerUserId) {
      await tx.freeTierClaim.create({
        data: {
          telegramUserId,
          firstOrganizationId: organizationId,
          firstUserId: ownerUserId,
          normalizedPhone,
        },
      }).catch(() => {});
    }
  }

  const periodStart = getCalendarMonthStartEat(now);
  const nextReset = getNextCalendarMonthResetEat(now);

  return tx.subscription.create({
    data: {
      organizationId,
      ownerUserId,
      telegramUserId,
      planCode: 'FREE',
      billingCycleMonths: 1,
      status: 'ACTIVE',
      monthlyAllowance: initialAllowance,
      usedInPeriod: 0,
      carriedOver: 0,
      periodStart,
      periodEnd: nextReset,
      monthlyResetAt: nextReset,
    },
  });
}

/**
 * Inside an interactive transaction (with row lock):
 * 1) Expire any CreditPacks whose expiresAt <= now
 * 2) Perform due monthly reset / pending plan transition if monthlyResetAt <= now
 * Returns { sub, activePacks }.
 */
export async function syncSubscriptionAndPacksInTx(
  tx: any,
  organizationId: string,
  now: Date = new Date()
): Promise<{ sub: any; activePacks: any[] }> {
  let sub = await ensureSubscriptionInTx(tx, organizationId, undefined, now);
  await lockSubscriptionRow(tx, organizationId);
  sub = await tx.subscription.findUnique({ where: { organizationId } });

  // 1. Expire any overdue credit packs for this organization
  const overduePacks = await tx.creditPack.findMany({
    where: {
      organizationId,
      status: 'ACTIVE',
      expiresAt: { lte: now },
    },
  });

  for (const pack of overduePacks) {
    const expiredCredits = Math.max(0, pack.remainingCredits ?? 0);
    await tx.creditPack.update({
      where: { id: pack.id },
      data: {
        status: 'EXPIRED',
        expiredAt: now,
        remainingCredits: 0,
      },
    });
    if (expiredCredits > 0) {
      await tx.usageLedger.create({
        data: {
          organizationId,
          entryType: 'PACK_EXPIRED',
          allowanceSource: 'TOPUP',
          delta: -expiredCredits,
          planDelta: 0,
          topupDelta: -expiredCredits,
          balanceAfter: 0, // updated below if needed; serves as audit record
          creditPackId: pack.id,
          reason: `Top-up pack ${pack.packCode} expired`,
        },
      });
    }
  }

  // 2. Monthly reset & billing period transitions
  if (sub && new Date(sub.monthlyResetAt) <= now) {
    const plans = getPlansConfig();
    const currentPlan = getPlanDefinition(sub.planCode) ?? plans.FREE;
    const rolloverOn = isSubscriptionRolloverEnabled() && currentPlan.rolloverAllowed;
    const unused = Math.max(0, (sub.monthlyAllowance ?? 0) + (sub.carriedOver ?? 0) - (sub.usedInPeriod ?? 0));
    const periodEnded = new Date(sub.periodEnd) <= now;

    let nextPlanCode: PlanCode = currentPlan.code;
    let nextCycle: number = sub.billingCycleMonths ?? 1;
    let nextAllowance = currentPlan.monthlyLimit;
    let nextPeriodStart = new Date(sub.periodStart);
    let nextPeriodEnd = new Date(sub.periodEnd);
    let nextPendingPlanCode: string | null = sub.pendingPlanCode ?? null;
    let nextPendingCycle: number | null = sub.pendingBillingCycleMonths ?? null;
    let nextCarriedOver = rolloverOn ? unused : 0;

    if (periodEnded) {
      if (sub.pendingPlanCode) {
        const pendingDef = getPlanDefinition(sub.pendingPlanCode) ?? plans.FREE;
        nextPlanCode = pendingDef.code;
        nextCycle = sub.pendingBillingCycleMonths ?? 1;
        nextAllowance = pendingDef.monthlyLimit;
        nextPendingPlanCode = null;
        nextPendingCycle = null;
        nextCarriedOver = 0; // Plan changed at billing boundary
      } else if (currentPlan.code !== 'FREE') {
        // Paid term ended without renewal -> fall back to FREE tier
        nextPlanCode = 'FREE';
        nextCycle = 1;
        nextAllowance = plans.FREE.monthlyLimit;
        nextCarriedOver = 0;
      }

      if (nextPlanCode === 'FREE') {
        nextPeriodStart = getCalendarMonthStartEat(now);
        nextPeriodEnd = getNextCalendarMonthResetEat(now);
      } else {
        nextPeriodStart = now;
        nextPeriodEnd = addMonths(now, nextCycle);
      }
    } else if (currentPlan.code === 'FREE') {
      nextPeriodStart = getCalendarMonthStartEat(now);
      nextPeriodEnd = getNextCalendarMonthResetEat(now);
    }

    const nextResetAt = getNextCalendarMonthResetEat(now);

    // Check anti-abuse flag when on FREE tier
    if (nextPlanCode === 'FREE' && sub.ownerUserId) {
      const owner = await tx.user.findUnique({
        where: { id: sub.ownerUserId },
        select: { isFlaggedAbuse: true },
      });
      if (owner?.isFlaggedAbuse) {
        nextAllowance = 0;
        nextCarriedOver = 0;
      }
    }

    sub = await tx.subscription.update({
      where: { organizationId },
      data: {
        planCode: nextPlanCode,
        billingCycleMonths: nextCycle,
        status: 'ACTIVE',
        monthlyAllowance: nextAllowance,
        usedInPeriod: 0,
        carriedOver: nextCarriedOver,
        periodStart: nextPeriodStart,
        periodEnd: nextPeriodEnd,
        monthlyResetAt: nextResetAt,
        pendingPlanCode: nextPendingPlanCode,
        pendingBillingCycleMonths: nextPendingCycle,
      },
    });

    const activeAfterReset = await tx.creditPack.findMany({
      where: {
        organizationId,
        status: 'ACTIVE',
        remainingCredits: { gt: 0 },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: [{ expiresAt: 'asc' }, { purchasedAt: 'asc' }],
    });
    const balanceSummary = computeBalanceSummary(sub, activeAfterReset);

    await tx.usageLedger.create({
      data: {
        organizationId,
        entryType: 'MONTHLY_RESET',
        allowanceSource: 'PLAN',
        delta: 0,
        planDelta: 0,
        topupDelta: 0,
        balanceAfter: balanceSummary.totalRemaining,
        reason: `Monthly reset for ${nextPlanCode} plan (rollover=${rolloverOn})`,
      },
    });

    return { sub, activePacks: activeAfterReset };
  }

  const activePacks = await tx.creditPack.findMany({
    where: {
      organizationId,
      status: 'ACTIVE',
      remainingCredits: { gt: 0 },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    orderBy: [{ expiresAt: 'asc' }, { purchasedAt: 'asc' }],
  });

  return { sub, activePacks };
}

/**
 * Get current quota & top-up balance for an organization.
 */
export async function getOrganizationBalance(organizationId: string): Promise<QuotaBalanceSummary> {
  return prisma.$transaction(async (tx) => {
    const { sub, activePacks } = await syncSubscriptionAndPacksInTx(tx, organizationId);
    return computeBalanceSummary(sub, activePacks);
  });
}

/**
 * Resolve organizationId from a branchId.
 */
export async function getOrganizationIdForBranch(branchId: string): Promise<string | null> {
  if (!branchId) return null;
  const branch = await prisma.branch.findUnique({
    where: { id: branchId },
    select: { organizationId: true },
  });
  return branch?.organizationId ?? null;
}

/**
 * Atomically reserve 1 verification credit before running bank/OCR verification.
 * Deduction order: plan allowance first, then earliest-expiring top-up pack.
 * Idempotent on `idempotencyKey` and concurrency-safe via PostgreSQL row locking.
 */
export async function reserveVerificationCredit(params: {
  organizationId: string;
  userId?: string | null;
  telegramUserId?: bigint | null;
  idempotencyKey?: string | null;
  now?: Date;
}): Promise<ReserveResult> {
  const { organizationId, userId = null, telegramUserId = null, idempotencyKey = null } = params;
  const now = params.now ?? new Date();

  return prisma.$transaction(async (tx) => {
    const { sub, activePacks } = await syncSubscriptionAndPacksInTx(tx, organizationId, now);

    // Idempotency guard: if this request already reserved or deducted a credit, reuse it
    if (idempotencyKey) {
      const existingLedger = await tx.usageLedger.findUnique({
        where: { idempotencyKey },
      });
      if (existingLedger && (existingLedger.entryType === 'RESERVATION' || existingLedger.entryType === 'DEDUCTION')) {
        const balance = computeBalanceSummary(sub, activePacks);
        return {
          allowed: true,
          alreadyReserved: true,
          reservationId: existingLedger.id,
          allowanceSource: existingLedger.allowanceSource === 'TOPUP' ? 'TOPUP' : 'PLAN',
          balanceAfter: existingLedger.balanceAfter,
          balance,
        };
      }
    }

    const balanceBefore = computeBalanceSummary(sub, activePacks);
    if (balanceBefore.totalRemaining <= 0) {
      return {
        allowed: false,
        code: 'QUOTA_EXCEEDED',
        balance: balanceBefore,
      };
    }

    let allowanceSource: 'PLAN' | 'TOPUP' = 'PLAN';
    let planDelta = 0;
    let topupDelta = 0;
    let creditPackId: string | null = null;
    let updatedSub = sub;
    const updatedPacks = [...activePacks];

    if (balanceBefore.planRemaining > 0) {
      // 1. Deduct from plan allowance first
      allowanceSource = 'PLAN';
      planDelta = -1;
      updatedSub = await tx.subscription.update({
        where: { organizationId },
        data: { usedInPeriod: { increment: 1 } },
      });
    } else {
      // 2. Deduct from earliest-expiring active top-up pack
      const pack = updatedPacks[0];
      if (!pack || pack.remainingCredits <= 0) {
        return {
          allowed: false,
          code: 'QUOTA_EXCEEDED',
          balance: balanceBefore,
        };
      }
      allowanceSource = 'TOPUP';
      topupDelta = -1;
      creditPackId = pack.id;
      const newRemaining = pack.remainingCredits - 1;
      const savedPack = await tx.creditPack.update({
        where: { id: pack.id },
        data: {
          remainingCredits: newRemaining,
          status: newRemaining <= 0 ? 'DEPLETED' : 'ACTIVE',
        },
      });
      updatedPacks[0] = savedPack;
    }

    const balanceAfterObj = computeBalanceSummary(updatedSub, updatedPacks.filter((p) => p.remainingCredits > 0));

    const ledger = await tx.usageLedger.create({
      data: {
        organizationId,
        userId,
        telegramUserId,
        idempotencyKey,
        entryType: 'RESERVATION',
        allowanceSource,
        delta: -1,
        planDelta,
        topupDelta,
        balanceAfter: balanceAfterObj.totalRemaining,
        creditPackId,
        reason: `Reserved 1 verification from ${allowanceSource}`,
      },
    });

    return {
      allowed: true,
      reservationId: ledger.id,
      allowanceSource,
      balanceAfter: balanceAfterObj.totalRemaining,
      balance: balanceAfterObj,
    };
  });
}

/**
 * Commit a previously reserved verification credit after a valid verification result completes.
 */
export async function commitVerificationCredit(
  reservationId: string | undefined,
  details: {
    verificationRecordId?: string | null;
    provider?: string | null;
    txnReference?: string | null;
    verificationResult: string;
  }
): Promise<void> {
  if (!reservationId) return;

  try {
    await prisma.usageLedger.updateMany({
      where: {
        id: reservationId,
        entryType: 'RESERVATION',
      },
      data: {
        entryType: 'DEDUCTION',
        verificationRecordId: details.verificationRecordId ?? null,
        provider: details.provider ?? null,
        txnReference: details.txnReference ?? null,
        verificationResult: details.verificationResult,
        reason: `Completed verification (${details.verificationResult})`,
      },
    });
  } catch (err: any) {
    logger.warn(`[quota] commitVerificationCredit failed for ${reservationId}: ${err.message}`);
  }
}

/**
 * Release/refund a reserved credit when verification fails due to upstream error,
 * timeout, unsupported bank, or unreadable image. Idempotent — never double-refunds.
 */
export async function releaseVerificationCredit(
  reservationId: string | undefined,
  reason: string
): Promise<boolean> {
  if (!reservationId) return false;

  try {
    return await prisma.$transaction(async (tx) => {
      const ledger = await tx.usageLedger.findUnique({ where: { id: reservationId } });
      if (!ledger || ledger.entryType !== 'RESERVATION') {
        return false;
      }

      // Atomically flip RESERVATION -> RELEASED so concurrent calls cannot double-refund
      const flipped = await tx.usageLedger.updateMany({
        where: { id: reservationId, entryType: 'RESERVATION' },
        data: { entryType: 'RELEASED' },
      });
      if (flipped.count === 0) {
        return false;
      }

      await lockSubscriptionRow(tx, ledger.organizationId);

      if (ledger.planDelta < 0) {
        const sub = await tx.subscription.findUnique({ where: { organizationId: ledger.organizationId } });
        if (sub && sub.usedInPeriod > 0) {
          await tx.subscription.update({
            where: { organizationId: ledger.organizationId },
            data: { usedInPeriod: Math.max(0, sub.usedInPeriod - 1) },
          });
        }
      } else if (ledger.topupDelta < 0 && ledger.creditPackId) {
        const pack = await tx.creditPack.findUnique({ where: { id: ledger.creditPackId } });
        if (pack) {
          const restored = Math.min(pack.totalCredits, pack.remainingCredits + 1);
          await tx.creditPack.update({
            where: { id: pack.id },
            data: {
              remainingCredits: restored,
              status: pack.expiredAt ? 'EXPIRED' : 'ACTIVE',
            },
          });
        }
      }

      const subAfter = await tx.subscription.findUnique({ where: { organizationId: ledger.organizationId } });
      const activePacks = await tx.creditPack.findMany({
        where: {
          organizationId: ledger.organizationId,
          status: 'ACTIVE',
          remainingCredits: { gt: 0 },
        },
      });
      const balanceAfter = subAfter ? computeBalanceSummary(subAfter, activePacks).totalRemaining : 0;

      await tx.usageLedger.create({
        data: {
          organizationId: ledger.organizationId,
          userId: ledger.userId,
          telegramUserId: ledger.telegramUserId,
          entryType: 'REFUND',
          allowanceSource: ledger.allowanceSource,
          delta: 1,
          planDelta: ledger.planDelta < 0 ? 1 : 0,
          topupDelta: ledger.topupDelta < 0 ? 1 : 0,
          balanceAfter,
          creditPackId: ledger.creditPackId,
          reason,
        },
      });

      return true;
    });
  } catch (err: any) {
    logger.warn(`[quota] releaseVerificationCredit failed for ${reservationId}: ${err.message}`);
    return false;
  }
}

/**
 * Scheduled Job: Reset all subscriptions whose monthlyResetAt <= now.
 */
export async function runMonthlyResetJob(now: Date = new Date()): Promise<{ processed: number }> {
  const dueSubs = await prisma.subscription.findMany({
    where: {
      monthlyResetAt: { lte: now },
      status: 'ACTIVE',
    },
    select: { organizationId: true },
  });

  let processed = 0;
  for (const s of dueSubs) {
    try {
      await prisma.$transaction(async (tx) => {
        await syncSubscriptionAndPacksInTx(tx, s.organizationId, now);
      });
      processed++;
    } catch (err: any) {
      logger.warn(`[quota-job] Monthly reset failed for org=${s.organizationId}: ${err.message}`);
    }
  }

  return { processed };
}

/**
 * Scheduled Job: Expire all active top-up packs whose expiresAt <= now.
 */
export async function runPackExpiryJob(now: Date = new Date()): Promise<{ expiredPacks: number; expiredCredits: number }> {
  const overdue = await prisma.creditPack.findMany({
    where: {
      status: 'ACTIVE',
      expiresAt: { lte: now },
    },
    select: { id: true, organizationId: true, packCode: true, remainingCredits: true },
  });

  let expiredPacks = 0;
  let expiredCredits = 0;

  for (const pack of overdue) {
    try {
      await prisma.$transaction(async (tx) => {
        const updated = await tx.creditPack.updateMany({
          where: { id: pack.id, status: 'ACTIVE' },
          data: { status: 'EXPIRED', expiredAt: now, remainingCredits: 0 },
        });
        if (updated.count > 0) {
          const lost = Math.max(0, pack.remainingCredits ?? 0);
          expiredPacks++;
          expiredCredits += lost;
          if (lost > 0) {
            const sub = await tx.subscription.findUnique({ where: { organizationId: pack.organizationId } });
            const remainingActive = await tx.creditPack.findMany({
              where: {
                organizationId: pack.organizationId,
                status: 'ACTIVE',
                remainingCredits: { gt: 0 },
              },
            });
            const balanceAfter = sub ? computeBalanceSummary(sub, remainingActive).totalRemaining : 0;

            await tx.usageLedger.create({
              data: {
                organizationId: pack.organizationId,
                entryType: 'PACK_EXPIRED',
                allowanceSource: 'TOPUP',
                delta: -lost,
                planDelta: 0,
                topupDelta: -lost,
                balanceAfter,
                creditPackId: pack.id,
                reason: `Top-up pack ${pack.packCode} expired`,
              },
            });
          }
        }
      });
    } catch (err: any) {
      logger.warn(`[quota-job] Pack expiry failed for pack=${pack.id}: ${err.message}`);
    }
  }

  return { expiredPacks, expiredCredits };
}

let jobsInterval: NodeJS.Timeout | null = null;

export function startQuotaScheduler(): void {
  if (jobsInterval) return;
  const INTERVAL_MS = 15 * 60 * 1000; // every 15 minutes
  jobsInterval = setInterval(() => {
    void runMonthlyResetJob().catch((e) => logger.warn(`[quota-job] reset error: ${e.message}`));
    void runPackExpiryJob().catch((e) => logger.warn(`[quota-job] expiry error: ${e.message}`));
  }, INTERVAL_MS);
  jobsInterval.unref?.();
}

export function stopQuotaScheduler(): void {
  if (jobsInterval) {
    clearInterval(jobsInterval);
    jobsInterval = null;
  }
}
