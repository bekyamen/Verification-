import '../src/polyfills';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/utils/prisma';
import {
  extractBillingProof,
  maskAccount,
  maskPhone,
  matchesPlatformReceiver,
  sanitizeRawResponse,
} from '../src/services/paymentProofParser';
import {
  adminApprovePayment,
  adminListPayments,
  adminRefundPayment,
  adminRejectPayment,
  createPurchaseIntent,
  runPendingPaymentsRetryJob,
  verifyAndApplyBillingPayment,
} from '../src/services/paymentVerification.service';
import { parseCBEDate } from '../src/services/verifyCBE';
import { getOrganizationBalance } from '../src/services/quota.service';

interface TestDbState {
  organizations: Map<string, any>;
  subscriptions: Map<string, any>;
  creditPacks: Map<string, any>;
  usageLedger: any[];
  billingPayments: Map<string, any>;
  purchaseIntents: Map<string, any>;
  auditLogs: any[];
  freeTierClaims: Map<string, any>;
  users: Map<string, any>;
  seq: number;
}

function buildTestDb() {
  const state: TestDbState = {
    organizations: new Map(),
    subscriptions: new Map(),
    creditPacks: new Map(),
    usageLedger: [],
    billingPayments: new Map(),
    purchaseIntents: new Map(),
    auditLogs: [],
    freeTierClaims: new Map(),
    users: new Map(),
    seq: 1,
  };
  let txChain: Promise<any> = Promise.resolve();
  const nextId = (prefix: string) => `${prefix}_${state.seq++}`;

  const txClient: any = {
    subscription: {
      findUnique: async ({ where }: any) => state.subscriptions.get(where.organizationId) ?? null,
      create: async ({ data }: any) => {
        const rec = { id: nextId('sub'), createdAt: new Date(), updatedAt: new Date(), ...data };
        state.subscriptions.set(rec.organizationId, rec);
        return { ...rec };
      },
      update: async ({ where, data }: any) => {
        const cur = state.subscriptions.get(where.organizationId);
        if (!cur) throw new Error('Subscription not found');
        const next = { ...cur, ...data, updatedAt: new Date() };
        state.subscriptions.set(where.organizationId, next);
        return { ...next };
      },
    },
    creditPack: {
      findMany: async ({ where }: any = {}) =>
        Array.from(state.creditPacks.values()).filter((p) => {
          if (where?.organizationId && p.organizationId !== where.organizationId) return false;
          if (where?.sourcePaymentId && p.sourcePaymentId !== where.sourcePaymentId) return false;
          if (where?.status && p.status !== where.status) return false;
          if (where?.remainingCredits?.gt !== undefined && !(p.remainingCredits > where.remainingCredits.gt)) {
            return false;
          }
          if (where?.expiresAt?.lte) {
            if (!p.expiresAt || new Date(p.expiresAt) > where.expiresAt.lte) return false;
          }
          if (where?.OR) {
            const matchesOr = where.OR.some((cond: any) => {
              if (cond.expiresAt === null) return p.expiresAt == null;
              if (cond.expiresAt?.gt) return p.expiresAt != null && new Date(p.expiresAt) > cond.expiresAt.gt;
              return false;
            });
            if (!matchesOr) return false;
          }
          return true;
        }),
      create: async ({ data }: any) => {
        const rec = { id: nextId('pack'), createdAt: new Date(), ...data };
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
          if (where?.organizationId && cur.organizationId !== where.organizationId) continue;
          if (where?.id?.in && !where.id.in.includes(cur.id)) continue;
          state.creditPacks.set(id, { ...cur, ...data });
          count++;
        }
        return { count };
      },
    },
    usageLedger: {
      findMany: async () => [...state.usageLedger],
      create: async ({ data }: any) => {
        if (data.idempotencyKey && state.usageLedger.some((l) => l.idempotencyKey === data.idempotencyKey)) {
          const err: any = new Error('Unique constraint');
          err.code = 'P2002';
          throw err;
        }
        const rec = { id: nextId('led'), createdAt: new Date(), ...data };
        state.usageLedger.push(rec);
        return { ...rec };
      },
    },
    purchaseIntent: {
      findUnique: async ({ where }: any) => state.purchaseIntents.get(where.id) ?? null,
      findFirst: async ({ where }: any = {}) => {
        const list = Array.from(state.purchaseIntents.values()).filter((p) => {
          if (where?.organizationId && p.organizationId !== where.organizationId) return false;
          if (where?.userId && p.userId !== where.userId) return false;
          if (where?.kind && p.kind !== where.kind) return false;
          if (where?.targetCode && p.targetCode !== where.targetCode) return false;
          if (where?.billingCycleMonths !== undefined && p.billingCycleMonths !== where.billingCycleMonths) return false;
          if (where?.status?.in && !where.status.in.includes(p.status)) return false;
          if (where?.createdAt?.gte && new Date(p.createdAt) < where.createdAt.gte) return false;
          return true;
        });
        list.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
        return list[0] ? { ...list[0] } : null;
      },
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
            if (v.id === where.id) return { ...v };
          }
          return null;
        }
        if (where.provider_txnReference) {
          const k = `${where.provider_txnReference.provider}:${where.provider_txnReference.txnReference}`;
          const found = state.billingPayments.get(k);
          return found ? { ...found } : null;
        }
        return null;
      },
      findFirst: async ({ where }: any = {}) => {
        for (const v of state.billingPayments.values()) {
          if (where?.provider && v.provider !== where.provider) continue;
          if (where?.txnReference?.equals) {
            const cmp =
              where.txnReference.mode === 'insensitive'
                ? v.txnReference.toLowerCase() === String(where.txnReference.equals).toLowerCase()
                : v.txnReference === where.txnReference.equals;
            if (!cmp) continue;
          }
          return { ...v };
        }
        return null;
      },
      findMany: async ({ where }: any = {}) => {
        return Array.from(state.billingPayments.values())
          .filter((p) => {
            if (where?.status && p.status !== where.status) return false;
            if (where?.OR) {
              const matchesOr = where.OR.some((cond: any) => {
                if (cond.nextRetryAt === null) return p.nextRetryAt === null;
                if (cond.nextRetryAt?.lte) {
                  return p.nextRetryAt != null && new Date(p.nextRetryAt) <= cond.nextRetryAt.lte;
                }
                return false;
              });
              if (!matchesOr) return false;
            }
            return true;
          })
          .map((p) => ({
            ...p,
            organization: state.organizations.get(p.organizationId) ?? null,
          }));
      },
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
            const nextKey = `${next.provider}:${next.txnReference}`;
            if (nextKey !== k) {
              state.billingPayments.delete(k);
            }
            state.billingPayments.set(nextKey, next);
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
      count: async ({ where }: any = {}) =>
        state.auditLogs.filter((l) => {
          if (where?.targetUserId && l.targetUserId !== where.targetUserId) return false;
          if (where?.action && l.action !== where.action) return false;
          if (where?.createdAt?.gte && new Date(l.createdAt) < where.createdAt.gte) return false;
          return true;
        }).length,
      create: async ({ data }: any) => {
        const rec = { id: nextId('audit'), createdAt: new Date(), ...data };
        state.auditLogs.push(rec);
        return rec;
      },
    },
    freeTierClaim: {
      findUnique: async ({ where }: any) => state.freeTierClaims.get(where.telegramUserId.toString()) ?? null,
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
      findUnique: async ({ where }: any) => state.users.get(where.id) ?? null,
    },
  };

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

describe('Manual Payment Submission + Automatic Verification', () => {
  const saved: Record<string, any> = {};
  const savedEnv: Record<string, string | undefined> = {};
  let db: ReturnType<typeof buildTestDb>;

  beforeEach(() => {
    db = buildTestDb();
    saved.transaction = prisma.$transaction;
    saved.subscription = prisma.subscription;
    saved.creditPack = prisma.creditPack;
    saved.usageLedger = prisma.usageLedger;
    saved.billingPayment = prisma.billingPayment;
    saved.purchaseIntent = (prisma as any).purchaseIntent;
    saved.auditLog = prisma.auditLog;
    saved.freeTierClaim = prisma.freeTierClaim;
    saved.user = prisma.user;

    (prisma as any).$transaction = db.runTx;
    (prisma as any).subscription = db.txClient.subscription;
    (prisma as any).creditPack = db.txClient.creditPack;
    (prisma as any).usageLedger = db.txClient.usageLedger;
    (prisma as any).billingPayment = db.txClient.billingPayment;
    (prisma as any).purchaseIntent = db.txClient.purchaseIntent;
    (prisma as any).auditLog = db.txClient.auditLog;
    (prisma as any).freeTierClaim = db.txClient.freeTierClaim;
    (prisma as any).user = db.txClient.user;

    for (const k of [
      'BILLING_CBE_ACCOUNT',
      'BILLING_CBE_HOLDER',
      'BILLING_TELEBIRR_ACCOUNT',
      'BILLING_TELEBIRR_HOLDER',
      'TELEGRAM_BOT_TOKEN',
      'PAYMENT_MAX_AGE_HOURS',
      'PAYMENT_MAX_FAILED_ATTEMPTS_PER_HOUR',
      'PAYMENT_PENDING_MAX_RETRIES',
      'PAYMENT_PENDING_RETRY_MS',
    ]) {
      savedEnv[k] = process.env[k];
    }

    process.env.BILLING_CBE_ACCOUNT = '1000554433221';
    process.env.BILLING_CBE_HOLDER = 'Paycheck Billing';
    process.env.BILLING_TELEBIRR_ACCOUNT = '0911223344';
    process.env.BILLING_TELEBIRR_HOLDER = 'Paycheck Billing';
    delete process.env.TELEGRAM_BOT_TOKEN;
    process.env.PAYMENT_MAX_AGE_HOURS = '24';
    process.env.PAYMENT_MAX_FAILED_ATTEMPTS_PER_HOUR = '5';
    process.env.PAYMENT_PENDING_MAX_RETRIES = '3';
    process.env.PAYMENT_PENDING_RETRY_MS = '60000';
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
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('extracts CBE and Telebirr references from SMS/URLs and falls back once on wrong provider', () => {
    const cbeSms =
      'Dear Abebe your Account 1000****1122 has been Debited ETB 250.00. Ref No FT26088XYZ12. https://apps.cbe.com.et:100/?id=FT26088XYZ12';
    const r1 = extractBillingProof(cbeSms, 'CBE');
    assert.equal(r1.ok, true);
    if (r1.ok) {
      assert.equal(r1.provider, 'CBE');
      assert.equal(r1.txnReference, 'FT26088XYZ12');
      assert.equal(r1.switchedFromSelected, false);
    }

    const tbSms =
      'You have transferred ETB 250.00 to Paycheck Billing (251911223344) on 02/12/2026. Your transaction number is DBL9988771.';
    const r2 = extractBillingProof(tbSms, 'CBE'); // user picked CBE by mistake
    assert.equal(r2.ok, true);
    if (r2.ok) {
      assert.equal(r2.provider, 'TELEBIRR');
      assert.equal(r2.txnReference, 'DBL9988771');
      assert.equal(r2.switchedFromSelected, true);
    }

    const r3 = extractBillingProof('FT2611223344', 'TELEBIRR'); // user picked TELEBIRR with CBE FT ref
    assert.equal(r3.ok, true);
    if (r3.ok) {
      assert.equal(r3.provider, 'CBE');
      assert.equal(r3.txnReference, 'FT2611223344');
      assert.equal(r3.switchedFromSelected, true);
    }
  });

  it('strictly matches platform receiver including masked CBE/Telebirr accounts and masks sensitive raw logs', () => {
    assert.equal(matchesPlatformReceiver('1000****3221', '1000554433221'), true);
    assert.equal(matchesPlatformReceiver('2519****3344', '0911223344'), true);
    assert.equal(matchesPlatformReceiver('251911223344', '0911223344'), true);
    assert.equal(matchesPlatformReceiver('1000****9999', '1000554433221'), false);
    assert.equal(matchesPlatformReceiver(undefined, '1000554433221'), false);

    assert.equal(maskPhone('0911223344'), '0911****44');
    assert.equal(maskAccount('1000554433221'), '1000****3221');

    const sanitized = sanitizeRawResponse({
      status: 'VERIFIED',
      receiverAccount: '1000554433221',
      payerPhone: '0911223344',
      rawText: 'MUST NOT BE PERSISTED',
      message: 'Transferred from 0911223344 to 1000554433221',
    });
    assert.equal(sanitized.receiverAccount, '1000****3221');
    assert.equal(sanitized.payerPhone, '0911****44');
    assert.equal(sanitized.rawText, undefined);
    assert.ok(!String(sanitized.message).includes('0911223344'));
    assert.ok(!String(sanitized.message).includes('1000554433221'));
  });

  it('enforces receiver match, 24h recency, completed status, and after-purchase-started timestamp', async () => {
    const t0 = new Date('2026-12-02T10:00:00Z');
    const orgId = 'org-checks';
    const userId = 'usr-checks';
    db.state.organizations.set(orgId, { id: orgId, name: 'Test Biz', phone: '+251911223344' });

    const intentRes = await createPurchaseIntent({
      organizationId: orgId,
      userId,
      kind: 'TOPUP_PACK',
      targetCode: 'PACK_250',
      now: t0,
    });
    assert.equal(intentRes.ok, true);
    if (!intentRes.ok) return;

    // Wrong receiver rejected & flagged
    const wrongRecv = await verifyAndApplyBillingPayment({
      organizationId: orgId,
      userId,
      provider: 'CBE',
      proofText: 'FT2600000001',
      purchaseIntentId: intentRes.intent.id,
      now: new Date(t0.getTime() + 60_000),
      verifierFn: async () => ({
        status: 'VERIFIED',
        amountExtracted: 250,
        receiverAccount: '1000999988887',
        date: new Date(t0.getTime() + 30_000),
      }),
    });
    assert.equal(wrongRecv.ok, false);
    assert.equal(wrongRecv.code, 'RECEIVER_MISMATCH');
    assert.ok(db.state.auditLogs.some((a) => a.action === 'PAYMENT_RECEIVER_MISMATCH'));

    // Before purchaseStartedAt (5 minutes earlier) rejected
    const beforeStart = await verifyAndApplyBillingPayment({
      organizationId: orgId,
      userId,
      provider: 'CBE',
      proofText: 'FT2600000002',
      purchaseIntentId: intentRes.intent.id,
      now: new Date(t0.getTime() + 60_000),
      verifierFn: async () => ({
        status: 'VERIFIED',
        amountExtracted: 250,
        receiverAccount: '1000554433221',
        date: new Date(t0.getTime() - 5 * 60_000),
      }),
    });
    assert.equal(beforeStart.ok, false);
    assert.equal(beforeStart.code, 'PAYMENT_BEFORE_PURCHASE');

    // Older than 24h rejected when PAYMENT_MAX_AGE_HOURS=24
    const staleRes = await verifyAndApplyBillingPayment({
      organizationId: orgId,
      userId,
      provider: 'CBE',
      proofText: 'FT2600000003',
      kind: 'TOPUP_PACK',
      targetCode: 'PACK_250',
      now: t0,
      verifierFn: async () => ({
        status: 'VERIFIED',
        amountExtracted: 250,
        receiverAccount: '1000554433221',
        date: new Date(t0.getTime() - 25 * 3600 * 1000),
      }),
    });
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.code, 'PAYMENT_TOO_OLD');

    // Without PAYMENT_MAX_AGE_HOURS set (default 0 = unlimited), older transactions (e.g. 5 days old) are accepted
    delete process.env.PAYMENT_MAX_AGE_HOURS;
    const oldAllowedRes = await verifyAndApplyBillingPayment({
      organizationId: orgId,
      userId,
      provider: 'CBE',
      proofText: 'FT2600000003B',
      kind: 'TOPUP_PACK',
      targetCode: 'PACK_250',
      now: t0,
      verifierFn: async () => ({
        status: 'VERIFIED',
        amountExtracted: 250,
        receiverAccount: '1000554433221',
        date: new Date(t0.getTime() - 5 * 24 * 3600 * 1000),
      }),
    });
    assert.equal(oldAllowedRes.ok, true);
    assert.equal(oldAllowedRes.statusCode, 200);
    process.env.PAYMENT_MAX_AGE_HOURS = '24';

    // Cancelled / non-completed status rejected
    const cancelledRes = await verifyAndApplyBillingPayment({
      organizationId: orgId,
      userId,
      provider: 'CBE',
      proofText: 'FT00000004',
      purchaseIntentId: intentRes.intent.id,
      now: new Date(t0.getTime() + 60_000),
      verifierFn: async () => ({
        status: 'VERIFIED',
        amountExtracted: 250,
        receiverAccount: '1000554433221',
        date: new Date(t0.getTime() + 30_000),
        transactionStatus: 'Cancelled',
      }),
    });
    assert.equal(cancelledRes.ok, false);
    assert.equal(cancelledRes.code, 'INVALID_PAYMENT');
  });

  it('strictly rejects payments below the selected package price and activates full payment (logging overpayment)', async () => {
    const t0 = new Date('2026-12-02T10:00:00Z');
    const orgId = 'org-split';
    const userId = 'usr-split';
    const intentRes = await createPurchaseIntent({
      organizationId: orgId,
      userId,
      kind: 'TOPUP_PACK',
      targetCode: 'PACK_250',
      now: t0,
    });
    assert.equal(intentRes.ok, true);
    if (!intentRes.ok) return;

    // 1st payment: 150 ETB (< 250 ETB required -> must REJECT immediately, no partial credit/accumulation)
    const rejectedUnder = await verifyAndApplyBillingPayment({
      organizationId: orgId,
      userId,
      provider: 'CBE',
      proofText: 'FT26UNDER001',
      purchaseIntentId: intentRes.intent.id,
      now: new Date(t0.getTime() + 60_000),
      verifierFn: async () => ({
        status: 'VERIFIED',
        amountExtracted: 150,
        receiverAccount: '1000****3221',
        date: new Date(t0.getTime() + 30_000),
      }),
    });
    assert.equal(rejectedUnder.ok, false);
    assert.equal(rejectedUnder.statusCode, 400);
    assert.equal(rejectedUnder.code, 'AMOUNT_MISMATCH');
    assert.match(rejectedUnder.message || '', /below the required 250 ETB/i);
    assert.equal(db.state.purchaseIntents.get(intentRes.intent.id)?.status, 'OPEN');
    assert.equal(db.state.purchaseIntents.get(intentRes.intent.id)?.paidAmountEtb, 0);

    // 2nd payment: 270 ETB (>= 250 required -> activates + logs 20 ETB overpayment)
    const completed = await verifyAndApplyBillingPayment({
      organizationId: orgId,
      userId,
      provider: 'CBE',
      proofText: 'Your Ref No is FT26UNDER002',
      purchaseIntentId: intentRes.intent.id,
      now: new Date(t0.getTime() + 120_000),
      verifierFn: async () => ({
        status: 'VERIFIED',
        amountExtracted: 270,
        receiverAccount: '1000****3221',
        date: new Date(t0.getTime() + 90_000),
      }),
    });
    assert.equal(completed.ok, true);
    assert.equal(completed.overpaymentEtb, 20);
    assert.equal(completed.balance?.topupRemaining, 330);
    assert.ok(db.state.auditLogs.some((a) => a.action === 'PAYMENT_OVERPAYMENT'));
    assert.equal(db.state.purchaseIntents.get(intentRes.intent.id)?.status, 'COMPLETED');
  });

  it('queues FAILED_UPSTREAM as PENDING, retries automatically, escalates after max retries, and supports admin approve/reject/refund', async () => {
    const t0 = new Date('2026-12-02T10:00:00Z');
    const orgId = 'org-retry';
    const userId = 'usr-retry';
    db.state.organizations.set(orgId, { id: orgId, name: 'Retry Biz', phone: '+251911000011' });

    // Submit 1: upstream fails -> queued PENDING (202)
    const pendingRes = await verifyAndApplyBillingPayment({
      organizationId: orgId,
      userId,
      kind: 'TOPUP_PACK',
      targetCode: 'PACK_250',
      provider: 'CBE',
      proofText: 'FT26PENDING01',
      now: t0,
      verifierFn: async () => ({ status: 'FAILED_UPSTREAM', amountExtracted: 0, message: 'Timeout' }),
    });
    assert.equal(pendingRes.ok, false);
    assert.equal(pendingRes.statusCode, 202);
    assert.equal(pendingRes.pending, true);
    assert.equal(pendingRes.code, 'PAYMENT_PENDING');

    // Retry 1 & 2 still fail; Retry 3 escalates to ESCALATED
    for (let i = 1; i <= 3; i++) {
      const retryRun = await runPendingPaymentsRetryJob(
        async () => ({ status: 'FAILED_UPSTREAM', amountExtracted: 0, message: 'Still down' }),
        new Date(t0.getTime() + i * 10 * 60_000)
      );
      assert.equal(retryRun.checked, 1);
      if (i === 3) assert.equal(retryRun.escalated, 1);
    }

    const adminQueue = await adminListPayments({ status: 'ESCALATED' });
    assert.equal(adminQueue.length, 1);
    assert.equal(adminQueue[0].organizationPhoneMasked, '2519****11');
    assert.equal(adminQueue[0].receiverAccountMasked, '1000****3221');

    // Admin approves escalated payment -> credits 330 verifications
    const appRes = await adminApprovePayment({
      paymentId: pendingRes.paymentId!,
      actorUserId: 'admin-1',
      note: 'Verified manually on bank portal',
      now: new Date(t0.getTime() + 40 * 60_000),
    });
    assert.equal(appRes.ok, true);
    if (appRes.ok) {
      assert.equal(appRes.balance.topupRemaining, 330);
    }

    // Admin refunds verified payment -> revokes remaining 330 credits
    const refundRes = await adminRefundPayment({
      paymentId: pendingRes.paymentId!,
      actorUserId: 'admin-1',
      reason: 'Customer requested refund',
      now: new Date(t0.getTime() + 50 * 60_000),
    });
    assert.equal(refundRes.ok, true);
    if (refundRes.ok) {
      assert.equal(refundRes.balance.topupRemaining, 0);
    }

    // Submit 2: another upstream timeout resolves automatically on first retry!
    const pending2 = await verifyAndApplyBillingPayment({
      organizationId: orgId,
      userId,
      kind: 'TOPUP_PACK',
      targetCode: 'PACK_500',
      provider: 'CBE',
      proofText: 'FT26RETRYWIN1',
      now: new Date(t0.getTime() + 60 * 60_000),
      verifierFn: async () => ({ status: 'FAILED_UPSTREAM', amountExtracted: 0 }),
    });
    assert.equal(pending2.statusCode, 202);

    const retryWin = await runPendingPaymentsRetryJob(
      async () => ({
        status: 'VERIFIED',
        amountExtracted: 500,
        receiverAccount: '1000****3221',
        date: new Date(t0.getTime() + 61 * 60_000),
      }),
      new Date(t0.getTime() + 65 * 60_000)
    );
    assert.equal(retryWin.verified, 1);
    const bal = await getOrganizationBalance(orgId);
    assert.equal(bal.topupRemaining, 700);

    // Submit 3 & admin reject
    const pending3 = await verifyAndApplyBillingPayment({
      organizationId: orgId,
      userId,
      kind: 'TOPUP_PACK',
      targetCode: 'PACK_250',
      provider: 'CBE',
      proofText: 'FT26PENDING03',
      now: new Date(t0.getTime() + 70 * 60_000),
      verifierFn: async () => ({ status: 'FAILED_UPSTREAM', amountExtracted: 0 }),
    });
    assert.equal(pending3.statusCode, 202);
    const rejRes = await adminRejectPayment({
      paymentId: pending3.paymentId!,
      actorUserId: 'admin-1',
      reason: 'Fake proof',
    });
    assert.equal(rejRes.ok, true);
  });

  it('blocks duplicate claims across different users and enforces 5 failed attempts/hour limit', async () => {
    const t0 = new Date('2026-12-02T10:00:00Z');
    // User A claims ref
    const win = await verifyAndApplyBillingPayment({
      organizationId: 'org-u1',
      userId: 'user-1',
      kind: 'TOPUP_PACK',
      targetCode: 'PACK_250',
      provider: 'CBE',
      proofText: 'FT26SHARED01',
      now: t0,
      verifierFn: async () => ({
        status: 'VERIFIED',
        amountExtracted: 250,
        receiverAccount: '1000554433221',
        date: t0,
      }),
    });
    assert.equal(win.ok, true);

    // User B tries same reference -> blocked + flagged
    const hijack = await verifyAndApplyBillingPayment({
      organizationId: 'org-u2',
      userId: 'user-2',
      kind: 'TOPUP_PACK',
      targetCode: 'PACK_250',
      provider: 'CBE',
      proofText: 'FT26SHARED01',
      now: new Date(t0.getTime() + 1000),
      verifierFn: async () => ({
        status: 'VERIFIED',
        amountExtracted: 250,
        receiverAccount: '1000554433221',
        date: t0,
      }),
    });
    assert.equal(hijack.ok, false);
    assert.equal(hijack.statusCode, 409);
    assert.equal(hijack.code, 'DUPLICATE_PAYMENT_REFERENCE');
    assert.ok(db.state.auditLogs.some((a) => a.action === 'DUPLICATE_PAYMENT_CLAIM'));

    // 5 failed attempts by user-rate in 1 hour -> 6th blocked with 429
    for (let i = 1; i <= 5; i++) {
      const fail = await verifyAndApplyBillingPayment({
        organizationId: 'org-rate',
        userId: 'user-rate',
        kind: 'TOPUP_PACK',
        targetCode: 'PACK_250',
        provider: 'CBE',
        proofText: `FT26FAIL000${i}`,
        now: new Date(t0.getTime() + i * 1000),
        verifierFn: async () => ({ status: 'INVALID_RECEIPT', amountExtracted: 0, message: 'Not found' }),
      });
      assert.equal(fail.ok, false);
      assert.equal(fail.statusCode, 400);
    }

    const sixth = await verifyAndApplyBillingPayment({
      organizationId: 'org-rate',
      userId: 'user-rate',
      kind: 'TOPUP_PACK',
      targetCode: 'PACK_250',
      provider: 'CBE',
      proofText: 'FT26GOODAFTER',
      now: new Date(t0.getTime() + 10_000),
      verifierFn: async () => ({
        status: 'VERIFIED',
        amountExtracted: 250,
        receiverAccount: '1000554433221',
        date: t0,
      }),
    });
    assert.equal(sixth.ok, false);
    assert.equal(sixth.statusCode, 429);
    assert.equal(sixth.code, 'PAYMENT_ATTEMPT_LIMIT_REACHED');

    // After the 15-minute cooldown window elapses, user can complete automatically without admin unlock
    const afterCooldown = await verifyAndApplyBillingPayment({
      organizationId: 'org-rate',
      userId: 'user-rate',
      kind: 'TOPUP_PACK',
      targetCode: 'PACK_250',
      provider: 'CBE',
      proofText: 'FT26GOODAFTER',
      now: new Date(t0.getTime() + 16 * 60_000),
      verifierFn: async () => ({
        status: 'VERIFIED',
        amountExtracted: 250,
        receiverAccount: '1000554433221',
        date: new Date(t0.getTime() + 15 * 60_000),
      }),
    });
    assert.equal(afterCooldown.ok, true);
    assert.equal(afterCooldown.statusCode, 200);
  });

  it('preserves exact mixed case for CBE v2 receipt links/tokens and activates BASIC 250 ETB immediately', async () => {
    const t0 = new Date('2026-12-02T10:00:00Z');
    const mixedCaseToken = 'v2-hfHCxOnpnN6xwckswwLw';

    const fromUrl = extractBillingProof(`https://mbreceipt.cbe.com.et/${mixedCaseToken}`, 'CBE');
    assert.equal(fromUrl.ok, true);
    if (fromUrl.ok) {
      assert.equal(fromUrl.provider, 'CBE');
      assert.equal(fromUrl.txnReference, mixedCaseToken);
    }

    const fromBareWrongProvider = extractBillingProof(mixedCaseToken, 'TELEBIRR');
    assert.equal(fromBareWrongProvider.ok, true);
    if (fromBareWrongProvider.ok) {
      assert.equal(fromBareWrongProvider.provider, 'CBE');
      assert.equal(fromBareWrongProvider.txnReference, mixedCaseToken);
      assert.equal(fromBareWrongProvider.switchedFromSelected, true);
    }

    let seenRef = '';
    const subRes = await verifyAndApplyBillingPayment({
      organizationId: 'org-v2',
      userId: 'user-v2',
      kind: 'SUBSCRIPTION',
      targetCode: 'BASIC',
      billingCycleMonths: 1,
      provider: 'CBE',
      proofText: `Paid via https://mbreceipt.cbe.com.et/${mixedCaseToken}`,
      now: t0,
      verifierFn: async ({ txnReference }) => {
        seenRef = txnReference;
        return {
          status: 'VERIFIED',
          amountExtracted: 250,
          receiverAccount: '1000554433221',
          date: t0,
          reference: txnReference,
        };
      },
    });

    assert.equal(seenRef, mixedCaseToken);
    assert.equal(subRes.ok, true);
    assert.equal(subRes.statusCode, 200);
    assert.equal(subRes.balance?.planCode, 'BASIC');
  });

  it('automatically re-verifies PENDING or ESCALATED payment when re-submitted by same user', async () => {
    const t0 = new Date('2026-12-02T11:00:00Z');
    const orgId = 'org-escalated-retry';
    const userId = 'user-escalated-retry';
    const mixedCaseToken = 'v2-hfHCxOnpnN6xwckswwLw';

    // Simulate an existing ESCALATED record previously stuck under uppercased V2-...
    const stuck = await db.txClient.billingPayment.create({
      data: {
        organizationId: orgId,
        userId,
        kind: 'SUBSCRIPTION',
        targetCode: 'BASIC',
        billingCycleMonths: 1,
        amountEtb: 0,
        requiredAmountEtb: 250,
        provider: 'CBE',
        txnReference: mixedCaseToken.toUpperCase(),
        receiverAccount: '1000*****3221',
        status: 'ESCALATED',
        verificationResult: 'FAILED_UPSTREAM',
        retryCount: 3,
      },
    });

    const retried = await verifyAndApplyBillingPayment({
      organizationId: orgId,
      userId,
      kind: 'SUBSCRIPTION',
      targetCode: 'BASIC',
      billingCycleMonths: 1,
      provider: 'CBE',
      proofText: mixedCaseToken,
      now: new Date(t0.getTime() + 5 * 60_000),
      verifierFn: async ({ txnReference }) => ({
        status: 'VERIFIED',
        amountExtracted: 250,
        receiverAccount: '1000554433221',
        date: t0,
        reference: txnReference,
      }),
    });

    assert.equal(retried.ok, true);
    assert.equal(retried.statusCode, 200);
    assert.equal(retried.paymentId, stuck.id);
    assert.equal(retried.balance?.planCode, 'BASIC');
    const updatedRow = await db.txClient.billingPayment.findUnique({ where: { id: stuck.id } });
    assert.equal(updatedRow?.status, 'VERIFIED');
    assert.equal(updatedRow?.txnReference, mixedCaseToken);
  });

  it('parses Ethiopian DD/MM/YYYY CBE dates, reuses open PurchaseIntent, and completes previously REJECTED/PENDING payment even after 5 failures', async () => {
    // 1. DD/MM/YYYY must parse 02/12/2026 as December 2, not February 12 (EAT UTC+3)
    const decDate = parseCBEDate('02/12/2026, 9:45:00 PM');
    assert.ok(decDate);
    assert.equal(decDate!.toISOString(), '2026-12-02T18:45:00.000Z');

    // Date-only processingDate "20261202" must pass same-day purchaseStartedAt check
    const dateOnly = parseCBEDate('20261202');
    assert.ok(dateOnly);
    assert.equal(dateOnly!.toISOString(), '2026-12-02T00:00:00.000Z');

    // 2. Full CBE SMS with mbreciept link + feedback link extracts exact v2 token
    const sms =
      'Dear Yordanos Lulu Kibret You have successfully transferred ETB 200.00 from account 1**0763 to account 1**9374 (Bereket Terefe Ayele). Service charge of ETB 0.50 and VAT(15%) of ETB 0.08 and Disaster Recovery(5%) of 0.03 with total of ETB 200.61. Your current balance is ETB 170,390.11. Thanks for Banking with CBE. https://mbreciept.cbe.com.et/v2-hfHCxOnPNN6XWCksWwlW  for feedback: https://forms.gle/kGNGQpG3mQCCk3iD6';
    const parsed = extractBillingProof(sms, 'CBE');
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.provider, 'CBE');
      assert.equal(parsed.txnReference, 'v2-hfHCxOnPNN6XWCksWwlW');
    }

    // 3. Reopening checkout reuses existing OPEN intent (keeps original createdAt)
    const orgId = 'org-reuse-intent';
    const userId = 'usr-reuse-intent';
    const t0 = new Date('2026-12-02T18:30:00.000Z');
    const firstIntent = await createPurchaseIntent({
      organizationId: orgId,
      userId,
      kind: 'SUBSCRIPTION',
      targetCode: 'BASIC',
      billingCycleMonths: 1,
      now: t0,
    });
    assert.equal(firstIntent.ok, true);
    const secondIntent = await createPurchaseIntent({
      organizationId: orgId,
      userId,
      kind: 'SUBSCRIPTION',
      targetCode: 'BASIC',
      billingCycleMonths: 1,
      now: new Date(t0.getTime() + 20 * 60_000),
    });
    assert.equal(secondIntent.ok, true);
    if (firstIntent.ok && secondIntent.ok) {
      assert.equal(secondIntent.intent.id, firstIntent.intent.id);
    }

    // 4. Even if user previously hit 5 failed attempts AND their payment row was REJECTED,
    // retrying that existing reference completes verification automatically.
    for (let i = 1; i <= 5; i++) {
      await verifyAndApplyBillingPayment({
        organizationId: orgId,
        userId,
        kind: 'SUBSCRIPTION',
        targetCode: 'BASIC',
        billingCycleMonths: 1,
        provider: 'CBE',
        proofText: `FT26LOCKED0${i}`,
        now: new Date(t0.getTime() + i * 1000),
        verifierFn: async () => ({ status: 'INVALID_RECEIPT', amountExtracted: 0 }),
      });
    }

    await db.txClient.billingPayment.create({
      data: {
        organizationId: orgId,
        userId,
        kind: 'SUBSCRIPTION',
        targetCode: 'BASIC',
        billingCycleMonths: 1,
        amountEtb: 0,
        requiredAmountEtb: 250,
        provider: 'CBE',
        txnReference: 'V2-HFHCXONPNN6XWCksWwlW'.toUpperCase(),
        receiverAccount: '1********3221',
        status: 'REJECTED',
        verificationResult: 'PAYMENT_BEFORE_PURCHASE',
      },
    });

    const recovered = await verifyAndApplyBillingPayment({
      organizationId: orgId,
      userId,
      kind: 'SUBSCRIPTION',
      targetCode: 'BASIC',
      billingCycleMonths: 1,
      provider: 'CBE',
      proofText: sms,
      purchaseIntentId: firstIntent.ok ? firstIntent.intent.id : undefined,
      now: new Date('2026-12-02T19:28:00.000Z'),
      verifierFn: async ({ txnReference }) => ({
        status: 'VERIFIED',
        amountExtracted: 250,
        receiverAccount: '1**3221',
        date: dateOnly, // 2026-12-02T00:00:00.000Z same-day midnight processingDate
        reference: txnReference,
      }),
    });

    assert.equal(recovered.ok, true);
    assert.equal(recovered.statusCode, 200);
    assert.equal(recovered.balance?.planCode, 'BASIC');
  });

  it('enforces CBE-only billing payments and excludes Telebirr from platform billing accounts', async () => {
    const { getPlatformBillingAccounts } = await import('../src/config/plans');
    const accounts = getPlatformBillingAccounts();
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]?.provider, 'CBE');

    const rejectedDirectTelebirr = await verifyAndApplyBillingPayment({
      organizationId: 'org-cbe-only',
      userId: 'user-cbe-only',
      kind: 'SUBSCRIPTION',
      targetCode: 'BASIC',
      billingCycleMonths: 1,
      provider: 'TELEBIRR',
      proofText: 'https://transactioninfo.ethiotelecom.et/receipt/DL484Q5S1Y',
    });
    assert.equal(rejectedDirectTelebirr.ok, false);
    assert.equal(rejectedDirectTelebirr.statusCode, 400);
    assert.equal(rejectedDirectTelebirr.code, 'PROVIDER_NOT_SUPPORTED');

    const rejectedPastedTelebirrSms = await verifyAndApplyBillingPayment({
      organizationId: 'org-cbe-only',
      userId: 'user-cbe-only',
      kind: 'SUBSCRIPTION',
      targetCode: 'BASIC',
      billingCycleMonths: 1,
      provider: 'CBE',
      proofText:
        'Dear SADA You have transferred ETB 250.00 to bereket TEREFE. https://transactioninfo.ethiotelecom.et/receipt/DL484Q5S1Y',
    });
    assert.equal(rejectedPastedTelebirrSms.ok, false);
    assert.equal(rejectedPastedTelebirrSms.statusCode, 400);
    assert.equal(rejectedPastedTelebirrSms.code, 'PROVIDER_NOT_SUPPORTED');
  });
});
