import '../src/polyfills';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/utils/prisma';
import {
  getPublicCatalog,
  getNextCalendarMonthResetEat,
  getCalendarMonthStartEat,
  addMonths,
} from '../src/config/plans';
import {
  reserveVerificationCredit,
  commitVerificationCredit,
  releaseVerificationCredit,
  runMonthlyResetJob,
  runPackExpiryJob,
  ensureSubscriptionInTx,
} from '../src/services/quota.service';
import { submitPaymentAndApply, schedulePlanChange } from '../src/services/billing.service';
import { processVerification } from '../src/services/verification.service';
import { verifierRegistry } from '../src/services/verificationEngine';
import { accountsCache } from '../src/utils/verifyCache';
import { buildQuotaExceededApiMessage, formatQuotaExceededTelegram } from '../src/telegram/billingMessages';

interface InMemoryState {
  subscriptions: Map<string, any>;
  creditPacks: Map<string, any>;
  usageLedger: any[];
  billingPayments: Map<string, any>;
  purchaseIntents: Map<string, any>;
  auditLogs: any[];
  freeTierClaims: Map<string, any>;
  users: Map<string, any>;
  branches: Map<string, any>;
  seq: number;
}

function createInMemoryDb() {
  const state: InMemoryState = {
    subscriptions: new Map(),
    creditPacks: new Map(),
    usageLedger: [],
    billingPayments: new Map(),
    purchaseIntents: new Map(),
    auditLogs: [],
    freeTierClaims: new Map(),
    users: new Map(),
    branches: new Map(),
    seq: 1,
  };

  let txChain: Promise<any> = Promise.resolve();

  const nextId = (prefix: string) => `${prefix}_${state.seq++}`;

  const txClient: any = {
    subscription: {
      findUnique: async ({ where }: any) => {
        return state.subscriptions.get(where.organizationId) ?? null;
      },
      findMany: async ({ where }: any = {}) => {
        return Array.from(state.subscriptions.values()).filter((s) => {
          if (where?.status && s.status !== where.status) return false;
          if (where?.monthlyResetAt?.lte && new Date(s.monthlyResetAt) > where.monthlyResetAt.lte) return false;
          return true;
        });
      },
      create: async ({ data }: any) => {
        const rec = { id: nextId('sub'), createdAt: new Date(), updatedAt: new Date(), ...data };
        state.subscriptions.set(rec.organizationId, rec);
        return { ...rec };
      },
      update: async ({ where, data }: any) => {
        const cur = state.subscriptions.get(where.organizationId);
        if (!cur) throw new Error('Subscription not found');
        const next = { ...cur };
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === 'object' && 'increment' in (v as any)) {
            next[k] = (next[k] ?? 0) + (v as any).increment;
          } else {
            next[k] = v;
          }
        }
        next.updatedAt = new Date();
        state.subscriptions.set(where.organizationId, next);
        return { ...next };
      },
    },
    creditPack: {
      findUnique: async ({ where }: any) => state.creditPacks.get(where.id) ?? null,
      findMany: async ({ where, orderBy }: any = {}) => {
        let rows = Array.from(state.creditPacks.values()).filter((p) => {
          if (where?.organizationId && p.organizationId !== where.organizationId) return false;
          if (where?.status && p.status !== where.status) return false;
          if (where?.remainingCredits?.gt !== undefined && !(p.remainingCredits > where.remainingCredits.gt)) {
            return false;
          }
          if (where?.expiresAt?.lte) {
            if (!p.expiresAt || new Date(p.expiresAt) > where.expiresAt.lte) return false;
          }
          if (where?.OR) {
            const matchesOr = where.OR.some((cond: any) => {
              if (cond.expiresAt === null) return p.expiresAt === null;
              if (cond.expiresAt?.gt) return p.expiresAt !== null && new Date(p.expiresAt) > cond.expiresAt.gt;
              return false;
            });
            if (!matchesOr) return false;
          }
          return true;
        });

        if (orderBy) {
          rows.sort((a, b) => {
            const ea = a.expiresAt ? new Date(a.expiresAt).getTime() : Number.MAX_SAFE_INTEGER;
            const eb = b.expiresAt ? new Date(b.expiresAt).getTime() : Number.MAX_SAFE_INTEGER;
            if (ea !== eb) return ea - eb;
            return new Date(a.purchasedAt).getTime() - new Date(b.purchasedAt).getTime();
          });
        }
        return rows.map((r) => ({ ...r }));
      },
      create: async ({ data }: any) => {
        const rec = { id: nextId('pack'), purchasedAt: new Date(), ...data };
        state.creditPacks.set(rec.id, rec);
        return { ...rec };
      },
      update: async ({ where, data }: any) => {
        const cur = state.creditPacks.get(where.id);
        if (!cur) throw new Error('Pack not found');
        const next = { ...cur, ...data };
        state.creditPacks.set(where.id, next);
        return { ...next };
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const [id, cur] of state.creditPacks.entries()) {
          if (where.id && cur.id !== where.id) continue;
          if (where.status && cur.status !== where.status) continue;
          state.creditPacks.set(id, { ...cur, ...data });
          count++;
        }
        return { count };
      },
    },
    usageLedger: {
      findUnique: async ({ where }: any) => {
        if (where.id) return state.usageLedger.find((l) => l.id === where.id) ?? null;
        if (where.idempotencyKey) {
          return state.usageLedger.find((l) => l.idempotencyKey === where.idempotencyKey) ?? null;
        }
        return null;
      },
      create: async ({ data }: any) => {
        if (data.idempotencyKey && state.usageLedger.some((l) => l.idempotencyKey === data.idempotencyKey)) {
          const err: any = new Error('Unique constraint failed');
          err.code = 'P2002';
          throw err;
        }
        const rec = { id: nextId('led'), createdAt: new Date(), ...data };
        state.usageLedger.push(rec);
        return { ...rec };
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (let i = 0; i < state.usageLedger.length; i++) {
          const cur = state.usageLedger[i];
          if (where.id && cur.id !== where.id) continue;
          if (where.entryType && cur.entryType !== where.entryType) continue;
          state.usageLedger[i] = { ...cur, ...data };
          count++;
        }
        return { count };
      },
    },
    purchaseIntent: {
      findUnique: async ({ where }: any) => state.purchaseIntents.get(where.id) ?? null,
      create: async ({ data }: any) => {
        const rec = { id: nextId('intent'), createdAt: new Date(), updatedAt: new Date(), ...data };
        state.purchaseIntents.set(rec.id, rec);
        return { ...rec };
      },
      update: async ({ where, data }: any) => {
        const cur = state.purchaseIntents.get(where.id);
        if (!cur) throw new Error('PurchaseIntent not found');
        const next = { ...cur, ...data };
        state.purchaseIntents.set(where.id, next);
        return { ...next };
      },
    },
    billingPayment: {
      findUnique: async ({ where }: any) => {
        if (where.id) {
          for (const v of state.billingPayments.values()) {
            if (v.id === where.id) return v;
          }
          return null;
        }
        if (where.provider_txnReference) {
          const k = `${where.provider_txnReference.provider}:${where.provider_txnReference.txnReference}`;
          return state.billingPayments.get(k) ?? null;
        }
        return null;
      },
      findMany: async () => Array.from(state.billingPayments.values()),
      create: async ({ data }: any) => {
        const k = `${data.provider}:${data.txnReference}`;
        if (state.billingPayments.has(k)) {
          const err: any = new Error('Unique constraint failed');
          err.code = 'P2002';
          throw err;
        }
        const rec = { id: nextId('pay'), createdAt: new Date(), updatedAt: new Date(), ...data };
        state.billingPayments.set(k, rec);
        return { ...rec };
      },
      update: async ({ where, data }: any) => {
        for (const [k, v] of state.billingPayments.entries()) {
          if (v.id === where.id) {
            const next = { ...v, ...data };
            state.billingPayments.set(k, next);
            return { ...next };
          }
        }
        throw new Error('Payment not found');
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const [k, v] of state.billingPayments.entries()) {
          if (where.purchaseIntentId && v.purchaseIntentId !== where.purchaseIntentId) continue;
          if (where.status && v.status !== where.status) continue;
          state.billingPayments.set(k, { ...v, ...data });
          count++;
        }
        return { count };
      },
    },
    auditLog: {
      count: async ({ where }: any = {}) => {
        return state.auditLogs.filter((l) => {
          if (where?.targetUserId && l.targetUserId !== where.targetUserId) return false;
          if (where?.action && l.action !== where.action) return false;
          if (where?.createdAt?.gte && new Date(l.createdAt) < where.createdAt.gte) return false;
          return true;
        }).length;
      },
      create: async ({ data }: any) => {
        const rec = { id: nextId('audit'), createdAt: new Date(), ...data };
        state.auditLogs.push(rec);
        return rec;
      },
    },
    freeTierClaim: {
      findUnique: async ({ where }: any) => {
        return state.freeTierClaims.get(where.telegramUserId.toString()) ?? null;
      },
      create: async ({ data }: any) => {
        const k = data.telegramUserId.toString();
        const rec = { claimedAt: new Date(), ...data };
        state.freeTierClaims.set(k, rec);
        return rec;
      },
    },
    user: {
      findFirst: async ({ where }: any) => {
        for (const u of state.users.values()) {
          if (where?.organizationId && u.organizationId !== where.organizationId) continue;
          return { ...u };
        }
        return null;
      },
      findUnique: async ({ where }: any) => {
        return state.users.get(where.id) ?? null;
      },
      update: async ({ where, data }: any) => {
        const cur = state.users.get(where.id) ?? { id: where.id };
        const next = { ...cur, ...data };
        state.users.set(where.id, next);
        return next;
      },
    },
    branch: {
      findUnique: async ({ where }: any) => {
        return state.branches.get(where.id) ?? null;
      },
    },
  };

  // Serialize transactions to mirror PostgreSQL row locks on Subscription
  const runTx = async (cb: (tx: any) => Promise<any>) => {
    const prev = txChain;
    let release!: () => void;
    txChain = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await cb(txClient);
    } finally {
      release();
    }
  };

  return { state, txClient, runTx };
}

describe('Plans, Usage Limits & Top-Up Billing System', () => {
  const saved: Record<string, any> = {};
  let db: ReturnType<typeof createInMemoryDb>;

  beforeEach(() => {
    db = createInMemoryDb();
    saved.transaction = prisma.$transaction;
    saved.subscription = prisma.subscription;
    saved.creditPack = prisma.creditPack;
    saved.usageLedger = prisma.usageLedger;
    saved.billingPayment = prisma.billingPayment;
    saved.purchaseIntent = (prisma as any).purchaseIntent;
    saved.auditLog = prisma.auditLog;
    saved.freeTierClaim = prisma.freeTierClaim;
    saved.user = prisma.user;
    saved.branch = prisma.branch;
    saved.verificationRecord = prisma.verificationRecord;
    saved.dailyReport = prisma.dailyReport;
    saved.cbeVerifier = verifierRegistry.CBE;

    (prisma as any).$transaction = db.runTx;
    (prisma as any).subscription = db.txClient.subscription;
    (prisma as any).creditPack = db.txClient.creditPack;
    (prisma as any).usageLedger = db.txClient.usageLedger;
    (prisma as any).billingPayment = db.txClient.billingPayment;
    (prisma as any).purchaseIntent = db.txClient.purchaseIntent;
    (prisma as any).auditLog = db.txClient.auditLog;
    (prisma as any).freeTierClaim = db.txClient.freeTierClaim;
    (prisma as any).user = db.txClient.user;
    (prisma as any).branch = db.txClient.branch;

    delete process.env.ALLOW_SUBSCRIPTION_ROLLOVER;
    delete process.env.TOPUP_EXPIRY_MONTHS;
    process.env.BILLING_CBE_ACCOUNT = '1000554433221';
    process.env.BILLING_CBE_HOLDER = 'Paycheck Billing';
    process.env.BILLING_TELEBIRR_ACCOUNT = '0911223344';
    process.env.BILLING_TELEBIRR_HOLDER = 'Paycheck Billing';
    delete process.env.TELEGRAM_BOT_TOKEN;
  });

  afterEach(() => {
    (prisma as any).$transaction = saved.transaction;
    (prisma as any).subscription = saved.subscription;
    (prisma as any).creditPack = saved.creditPack;
    (prisma as any).usageLedger = saved.usageLedger;
    (prisma as any).billingPayment = saved.billingPayment;
    (prisma as any).purchaseIntent = saved.purchaseIntent;
    (prisma as any).auditLog = saved.auditLog;
    (prisma as any).freeTierClaim = saved.freeTierClaim;
    (prisma as any).user = saved.user;
    (prisma as any).branch = saved.branch;
    (prisma as any).verificationRecord = saved.verificationRecord;
    (prisma as any).dailyReport = saved.dailyReport;
    verifierRegistry.CBE = saved.cbeVerifier;
    accountsCache.delete('branch:branch-fail-1');
  });

  it('enforces Free tier limit (15/month), blocks 16th with reset date & plans, and never exposes per-verification price', async () => {
    const orgId = 'org-free-1';
    db.state.users.set('usr-1', { id: 'usr-1', organizationId: orgId, role: 'OWNER', telegramId: BigInt(10001) });

    for (let i = 1; i <= 15; i++) {
      const r = await reserveVerificationCredit({
        organizationId: orgId,
        userId: 'usr-1',
        idempotencyKey: `req-${i}`,
      });
      assert.equal(r.allowed, true);
      assert.equal(r.allowanceSource, 'PLAN');
      await commitVerificationCredit(r.reservationId, {
        provider: 'CBE',
        txnReference: `FT00${i}`,
        verificationResult: 'VERIFIED',
      });
    }

    const blocked = await reserveVerificationCredit({
      organizationId: orgId,
      userId: 'usr-1',
      idempotencyKey: 'req-16',
    });

    assert.equal(blocked.allowed, false);
    assert.equal(blocked.code, 'QUOTA_EXCEEDED');
    assert.equal(blocked.balance.totalRemaining, 0);

    const apiMsg = buildQuotaExceededApiMessage(blocked.balance);
    const tgMsg = formatQuotaExceededTelegram(blocked.balance, 'both');
    const catalog = getPublicCatalog();

    // Must include bilingual notice, packs & reset date, and NEVER per-verification prices
    assert.match(apiMsg, /Verification limit reached/i);
    assert.match(apiMsg, /የማረጋገጫ ገደብዎ አልቋል/);
    assert.match(apiMsg, /250 ETB = 330 verifications/);
    assert.match(tgMsg, /250 ETB/);
    assert.doesNotMatch(apiMsg, /per verification|\/verification|ETB each/i);
    assert.doesNotMatch(tgMsg, /per verification|\/verification|ETB each/i);
    assert.equal((catalog as any).payproofCostEtb, undefined);
    assert.deepEqual(catalog.plans.map((p) => p.code), ['FREE', 'BASIC', 'BUSINESS']);
  });

  it('does NOT count failed checks (FAILED_UPSTREAM, UNSUPPORTED_BANK, pre-bank missing accounts)', async () => {
    const branchId = 'branch-fail-1';
    const orgId = 'org-fail-1';
    db.state.branches.set(branchId, {
      id: branchId,
      organizationId: orgId,
      organization: {
        id: orgId,
        bankSettlementAccounts: [{ bankName: 'CBE', accountNumber: '1000123456789', accountHolderName: 'Test Biz', isActive: true }],
      },
    });
    db.state.users.set('usr-fail-1', { id: 'usr-fail-1', organizationId: orgId, role: 'OWNER' });

    // Stub verificationRecord & dailyReport for processVerification
    (prisma as any).verificationRecord = {
      findUnique: async () => null,
      findFirst: async () => null,
    };
    (prisma as any).branch = {
      findUnique: async () => db.state.branches.get(branchId),
    };

    // 1. Unsupported bank -> 422 UNSUPPORTED_BANK, 0 credits deducted
    const unsupported = await processVerification({
      branchId,
      cashierId: 'usr-fail-1',
      organizationId: orgId,
      provider: 'UNKNOWN_BANK' as any,
      txnReference: 'REF123',
    });
    assert.equal(unsupported.status, 422);

    // 2. Upstream timeout / FAILED_UPSTREAM -> 502, credit reserved & refunded
    verifierRegistry.CBE = {
      verify: async () => ({
        status: 'FAILED_UPSTREAM',
        amountExtracted: 0,
        message: 'Bank timeout',
      }),
    };
    const upstreamFail = await processVerification({
      branchId,
      cashierId: 'usr-fail-1',
      organizationId: orgId,
      provider: 'CBE',
      txnReference: 'FT2611111111',
    });
    assert.equal(upstreamFail.status, 502);

    const sub = db.state.subscriptions.get(orgId);
    assert.equal(sub.usedInPeriod, 0);
    assert.ok(db.state.usageLedger.some((l) => l.entryType === 'REFUND'));
  });

  it('handles concurrent requests atomically without race condition or double-deduct on retry', async () => {
    const orgId = 'org-conc-1';
    db.state.users.set('usr-conc-1', { id: 'usr-conc-1', organizationId: orgId, role: 'OWNER' });

    await db.runTx(async (tx) => {
      await ensureSubscriptionInTx(tx, orgId, { ownerUserId: 'usr-conc-1' });
      await tx.subscription.update({
        where: { organizationId: orgId },
        data: { monthlyAllowance: 3, usedInPeriod: 0 },
      });
    });

    // Fire 10 concurrent reservations for a user with only 3 credits left
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        reserveVerificationCredit({
          organizationId: orgId,
          userId: 'usr-conc-1',
          idempotencyKey: `conc-${i}`,
        })
      )
    );

    const allowed = results.filter((r) => r.allowed);
    const blocked = results.filter((r) => !r.allowed);
    assert.equal(allowed.length, 3);
    assert.equal(blocked.length, 7);
    assert.equal(db.state.subscriptions.get(orgId).usedInPeriod, 3);

    // Retry with same idempotencyKey must NOT deduct again or fail
    const retry = await reserveVerificationCredit({
      organizationId: orgId,
      userId: 'usr-conc-1',
      idempotencyKey: 'conc-0',
    });
    assert.equal(retry.allowed, true);
    assert.equal(retry.alreadyReserved, true);
    assert.equal(db.state.subscriptions.get(orgId).usedInPeriod, 3);
  });

  it('performs monthly reset (no rollover by default, optional rollover, and applies pending downgrade)', async () => {
    const orgId = 'org-reset-1';
    const past = new Date('2026-10-01T00:00:00Z');
    const resetDue = new Date('2026-11-01T00:00:00Z');

    await db.txClient.subscription.create({
      data: {
        organizationId: orgId,
        ownerUserId: 'usr-r1',
        planCode: 'BASIC',
        billingCycleMonths: 1,
        status: 'ACTIVE',
        monthlyAllowance: 400,
        usedInPeriod: 120,
        carriedOver: 0,
        periodStart: past,
        periodEnd: resetDue,
        monthlyResetAt: resetDue,
        pendingPlanCode: 'FREE',
        pendingBillingCycleMonths: 1,
      },
    });

    const jobRes = await runMonthlyResetJob(new Date('2026-11-02T00:00:00Z'));
    assert.equal(jobRes.processed, 1);

    const updated = db.state.subscriptions.get(orgId);
    assert.equal(updated.planCode, 'FREE');
    assert.equal(updated.monthlyAllowance, 15);
    assert.equal(updated.usedInPeriod, 0);
    assert.equal(updated.carriedOver, 0);
    assert.equal(updated.pendingPlanCode, null);

    // Now test optional rollover when ALLOW_SUBSCRIPTION_ROLLOVER=true within active multi-month term
    process.env.ALLOW_SUBSCRIPTION_ROLLOVER = 'true';
    const orgRoll = 'org-roll-1';
    await db.txClient.subscription.create({
      data: {
        organizationId: orgRoll,
        ownerUserId: 'usr-r2',
        planCode: 'BASIC',
        billingCycleMonths: 3,
        status: 'ACTIVE',
        monthlyAllowance: 400,
        usedInPeriod: 100,
        carriedOver: 0,
        periodStart: past,
        periodEnd: new Date('2027-01-01T00:00:00Z'),
        monthlyResetAt: resetDue,
      },
    });

    await runMonthlyResetJob(new Date('2026-11-02T00:00:00Z'));
    const rolled = db.state.subscriptions.get(orgRoll);
    assert.equal(rolled.usedInPeriod, 0);
    assert.equal(rolled.carriedOver, 300);
  });

  it('deducts plan allowance before top-up credits and expires old packs via runPackExpiryJob', async () => {
    const orgId = 'org-pack-1';
    const now = new Date('2026-11-15T10:00:00Z');
    const futureReset = getNextCalendarMonthResetEat(now);

    await db.txClient.subscription.create({
      data: {
        organizationId: orgId,
        ownerUserId: 'usr-p1',
        planCode: 'FREE',
        billingCycleMonths: 1,
        status: 'ACTIVE',
        monthlyAllowance: 1,
        usedInPeriod: 0,
        carriedOver: 0,
        periodStart: getCalendarMonthStartEat(now),
        periodEnd: futureReset,
        monthlyResetAt: futureReset,
      },
    });

    // Two top-up packs: earlier expiring pack should be consumed first, expired pack should be skipped/expired
    const packSoon = await db.txClient.creditPack.create({
      data: {
        organizationId: orgId,
        packCode: 'PACK_250',
        totalCredits: 330,
        remainingCredits: 1,
        priceEtb: 250,
        purchasedAt: addMonths(now, -5),
        expiresAt: addMonths(now, 1),
        status: 'ACTIVE',
      },
    });

    const packStale = await db.txClient.creditPack.create({
      data: {
        organizationId: orgId,
        packCode: 'PACK_250',
        totalCredits: 330,
        remainingCredits: 50,
        priceEtb: 250,
        purchasedAt: addMonths(now, -7),
        expiresAt: addMonths(now, -1), // already expired
        status: 'ACTIVE',
      },
    });

    // 1st deduction must come from PLAN
    const first = await reserveVerificationCredit({ organizationId: orgId, now });
    assert.equal(first.allowed, true);
    assert.equal(first.allowanceSource, 'PLAN');

    // 2nd deduction must come from TOPUP (packSoon) and stale pack must have been expired
    const second = await reserveVerificationCredit({ organizationId: orgId, now });
    assert.equal(second.allowed, true);
    assert.equal(second.allowanceSource, 'TOPUP');
    assert.equal((await db.txClient.creditPack.findUnique({ where: { id: packSoon.id } })).remainingCredits, 0);
    assert.equal((await db.txClient.creditPack.findUnique({ where: { id: packStale.id } })).status, 'EXPIRED');

    // Standalone expiry job check
    const packToExpire = await db.txClient.creditPack.create({
      data: {
        organizationId: orgId,
        packCode: 'PACK_500',
        totalCredits: 700,
        remainingCredits: 200,
        priceEtb: 500,
        purchasedAt: addMonths(now, -8),
        expiresAt: addMonths(now, -2),
        status: 'ACTIVE',
      },
    });
    const expRes = await runPackExpiryJob(now);
    assert.equal(expRes.expiredPacks, 1);
    assert.equal(expRes.expiredCredits, 200);
    assert.equal((await db.txClient.creditPack.findUnique({ where: { id: packToExpire.id } })).status, 'EXPIRED');
  });

  it('blocks duplicate payment reference reuse and supports immediate upgrade vs scheduled downgrade', async () => {
    const orgId = 'org-pay-1';
    const userId = 'usr-pay-1';
    db.state.users.set(userId, { id: userId, organizationId: orgId, role: 'OWNER' });

    const mockVerifier = async ({ txnReference, expectedAmount, registeredAccounts }: any) => ({
      status: 'VERIFIED',
      amountExtracted: expectedAmount,
      reference: txnReference,
      receiverAccount: registeredAccounts?.[0]?.accountNumber || '1000123456789',
      date: new Date(),
      transactionStatus: 'Completed',
    });

    // 1. Purchase top-up pack PACK_250 (250 ETB -> 330 verifications)
    const buyRes = await submitPaymentAndApply({
      organizationId: orgId,
      userId,
      kind: 'TOPUP_PACK',
      targetCode: 'PACK_250',
      provider: 'CBE',
      txnReference: 'FT2699988877',
      verifierFn: mockVerifier,
    });
    assert.equal(buyRes.ok, true);
    assert.equal(buyRes.balance?.topupRemaining, 330);

    // 2. Duplicate payment reference must be rejected with 409
    const dupRes = await submitPaymentAndApply({
      organizationId: orgId,
      userId,
      kind: 'TOPUP_PACK',
      targetCode: 'PACK_250',
      provider: 'CBE',
      txnReference: 'ft2699988877', // lowercase variant must still collide
      verifierFn: mockVerifier,
    });
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.statusCode, 409);
    assert.equal(dupRes.code, 'DUPLICATE_PAYMENT_REFERENCE');

    // 3. Upgrade to BUSINESS immediately
    const upgRes = await submitPaymentAndApply({
      organizationId: orgId,
      userId,
      kind: 'SUBSCRIPTION',
      targetCode: 'BUSINESS',
      billingCycleMonths: 1,
      provider: 'TELEBIRR',
      txnReference: 'TB88776655',
      verifierFn: mockVerifier,
    });
    assert.equal(upgRes.ok, true);
    assert.equal(upgRes.balance?.planCode, 'BUSINESS');
    assert.equal(upgRes.balance?.planRemaining, 1000);

    // 4. Downgrade to BASIC schedules for next billing period without removing current BUSINESS quota
    const downRes = await schedulePlanChange({
      organizationId: orgId,
      userId,
      targetPlanCode: 'BASIC',
      billingCycleMonths: 1,
    });
    assert.equal(downRes.ok, true);
    assert.equal(downRes.immediate, false);
    assert.equal(downRes.balance?.planCode, 'BUSINESS');
    assert.equal(downRes.balance?.pendingPlanCode, 'BASIC');
  });

  it('prevents Free tier abuse across duplicate accounts sharing a Telegram user ID', async () => {
    const sharedTgId = BigInt(777888999);
    db.state.users.set('usr-a', { id: 'usr-a', organizationId: 'org-a', role: 'OWNER', telegramId: sharedTgId });
    db.state.users.set('usr-b', { id: 'usr-b', organizationId: 'org-b', role: 'OWNER', telegramId: sharedTgId });

    const subA = await ensureSubscriptionInTx(db.txClient, 'org-a', {
      ownerUserId: 'usr-a',
      telegramUserId: sharedTgId,
    });
    assert.equal(subA.monthlyAllowance, 15);

    const subB = await ensureSubscriptionInTx(db.txClient, 'org-b', {
      ownerUserId: 'usr-b',
      telegramUserId: sharedTgId,
    });
    assert.equal(subB.monthlyAllowance, 0);
    assert.equal(db.state.users.get('usr-b').isFlaggedAbuse, true);
    assert.ok(db.state.auditLogs.some((a) => a.action === 'ABUSE_FLAG'));
  });
});
