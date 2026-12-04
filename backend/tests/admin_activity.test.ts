import '../src/polyfills';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveActivityWindow,
  classifyVerificationOutcome,
  classifyActivityLevel,
  getUsersActivityReport,
  getUserActivityDetail,
  CORE_PROVIDER_ORDER,
} from '../src/services/adminActivity.service';

const NOW_EAT = new Date('2026-12-05T15:00:00.000+03:00'); // 2026-12-05 in EAT

function buildMockDb(fixtures: {
  users: any[];
  records: any[];
  ledgers: any[];
}): any {
  return {
    user: {
      findMany: async () => fixtures.users,
      findUnique: async ({ where }: any) =>
        fixtures.users.find((u) => u.id === where.id) ?? null,
    },
    verificationRecord: {
      findMany: async ({ where, orderBy }: any) => {
        const gte = where?.createdAt?.gte ? new Date(where.createdAt.gte).getTime() : -Infinity;
        const lte = where?.createdAt?.lte ? new Date(where.createdAt.lte).getTime() : Infinity;
        let items = fixtures.records.filter((r) => {
          const ts = new Date(r.createdAt).getTime();
          if (ts < gte || ts > lte) return false;
          if (where?.cashierId && typeof where.cashierId === 'string') {
            return r.cashierId === where.cashierId;
          }
          if (where?.cashierId?.not === null) {
            return r.cashierId !== null && r.cashierId !== undefined;
          }
          return true;
        });
        if (orderBy?.createdAt === 'desc') {
          items = [...items].sort(
            (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
          );
        }
        return items;
      },
      groupBy: async () => {
        const grouped = new Map<string, { last: Date; count: number }>();
        for (const r of fixtures.records) {
          if (!r.cashierId) continue;
          const d = new Date(r.createdAt);
          const cur = grouped.get(r.cashierId);
          if (!cur) grouped.set(r.cashierId, { last: d, count: 1 });
          else {
            cur.count += 1;
            if (d > cur.last) cur.last = d;
          }
        }
        return Array.from(grouped.entries()).map(([cashierId, val]) => ({
          cashierId,
          _max: { createdAt: val.last },
          _count: { _all: val.count },
        }));
      },
      aggregate: async ({ where }: any) => {
        const items = fixtures.records.filter((r) => r.cashierId === where.cashierId);
        let maxDate: Date | null = null;
        for (const r of items) {
          const d = new Date(r.createdAt);
          if (!maxDate || d > maxDate) maxDate = d;
        }
        return {
          _max: { createdAt: maxDate },
          _count: { _all: items.length },
        };
      },
    },
    usageLedger: {
      findMany: async ({ where }: any) => {
        const gte = where?.createdAt?.gte ? new Date(where.createdAt.gte).getTime() : -Infinity;
        const lte = where?.createdAt?.lte ? new Date(where.createdAt.lte).getTime() : Infinity;
        return fixtures.ledgers.filter((l) => {
          if (where?.entryType && l.entryType !== where.entryType) return false;
          const ts = new Date(l.createdAt).getTime();
          if (ts < gte || ts > lte) return false;
          if (Array.isArray(where?.OR)) {
            return where.OR.some((cond: any) => {
              if (cond.userId) return l.userId === cond.userId;
              if (cond.telegramUserId !== undefined) {
                return (
                  l.telegramUserId !== null &&
                  l.telegramUserId !== undefined &&
                  String(l.telegramUserId) === String(cond.telegramUserId)
                );
              }
              return false;
            });
          }
          return true;
        });
      },
    },
  };
}

function makeSampleFixtures() {
  const users = [
    {
      id: 'u_active',
      fullName: 'Abebe Bikila',
      role: 'CASHIER',
      phone: '0911111111',
      telegramId: BigInt(1001),
      telegramUserId: BigInt(1001),
      branchId: 'b1',
      branch: { id: 'b1', name: 'Bole Main' },
      organizationId: 'org1',
      organization: {
        id: 'org1',
        name: 'Addis Cafe',
        subscription: {
          planCode: 'BASIC',
          monthlyAllowance: 400,
          usedInPeriod: 20,
          carriedOver: 0,
          periodStart: new Date('2026-12-01T00:00:00+03:00'),
          periodEnd: new Date('2027-01-01T00:00:00+03:00'),
          monthlyResetAt: new Date('2027-01-01T00:00:00+03:00'),
        },
        creditPacks: [
          { remainingCredits: 50, status: 'ACTIVE', expiresAt: null, purchasedAt: new Date('2026-12-01') },
        ],
      },
      createdAt: new Date('2026-10-01T10:00:00+03:00'),
    },
    {
      id: 'u_low',
      fullName: 'Sara Tadesse',
      role: 'ADMIN',
      phone: '0922222222',
      telegramId: BigInt(1002),
      telegramUserId: BigInt(1002),
      branchId: 'b2',
      branch: { id: 'b2', name: 'Piassa Branch' },
      organizationId: 'org2',
      organization: {
        id: 'org2',
        name: 'Piassa Mart',
        subscription: {
          planCode: 'FREE',
          monthlyAllowance: 15,
          usedInPeriod: 3,
          carriedOver: 0,
          periodStart: new Date('2026-12-01T00:00:00+03:00'),
          periodEnd: new Date('2027-01-01T00:00:00+03:00'),
          monthlyResetAt: new Date('2027-01-01T00:00:00+03:00'),
        },
        creditPacks: [],
      },
      createdAt: new Date('2026-11-01T10:00:00+03:00'),
    },
    {
      id: 'u_stale',
      fullName: 'Dawit Bekele',
      role: 'CASHIER',
      phone: '0933333333',
      telegramId: null,
      telegramUserId: null,
      branchId: 'b1',
      branch: { id: 'b1', name: 'Bole Main' },
      organizationId: 'org1',
      organization: {
        id: 'org1',
        name: 'Addis Cafe',
        subscription: {
          planCode: 'BASIC',
          monthlyAllowance: 400,
          usedInPeriod: 20,
          carriedOver: 0,
          periodStart: new Date('2026-12-01T00:00:00+03:00'),
          periodEnd: new Date('2027-01-01T00:00:00+03:00'),
          monthlyResetAt: new Date('2027-01-01T00:00:00+03:00'),
        },
        creditPacks: [],
      },
      createdAt: new Date('2026-09-01T10:00:00+03:00'),
    },
    {
      id: 'u_never',
      fullName: 'Hanna Girma',
      role: 'CASHIER',
      phone: '0944444444',
      telegramId: BigInt(1004),
      telegramUserId: BigInt(1004),
      branchId: 'b2',
      branch: { id: 'b2', name: 'Piassa Branch' },
      organizationId: 'org2',
      organization: {
        id: 'org2',
        name: 'Piassa Mart',
        subscription: {
          planCode: 'FREE',
          monthlyAllowance: 15,
          usedInPeriod: 0,
          carriedOver: 0,
          periodStart: new Date('2026-12-01T00:00:00+03:00'),
          periodEnd: new Date('2027-01-01T00:00:00+03:00'),
          monthlyResetAt: new Date('2027-01-01T00:00:00+03:00'),
        },
        creditPacks: [],
      },
      createdAt: new Date('2026-12-03T10:00:00+03:00'),
    },
  ];

  // 7d window relative to 2026-12-05 is 2026-11-29 .. 2026-12-05
  const records = [
    // u_active: 5 records across 3 distinct EAT days (3 verified, 1 failed, 1 unverifiable)
    {
      id: 'r1',
      cashierId: 'u_active',
      provider: 'TELEBIRR',
      txnReference: 'TB001',
      amount: 500,
      expectedAmount: 500,
      payerName: 'Customer A',
      receivingAccount: '0911000001',
      status: 'VERIFIED',
      resultCode: 'VERIFIED',
      mismatchReason: null,
      createdAt: new Date('2026-12-05T10:00:00+03:00'),
      verifiedAt: new Date('2026-12-05T10:00:00+03:00'),
    },
    {
      id: 'r2',
      cashierId: 'u_active',
      provider: 'CBE',
      txnReference: 'FT26002',
      amount: 1200,
      expectedAmount: 1200,
      payerName: 'Customer B',
      receivingAccount: '10001234',
      status: 'VERIFIED',
      resultCode: 'VERIFIED',
      mismatchReason: null,
      createdAt: new Date('2026-12-04T11:00:00+03:00'),
      verifiedAt: new Date('2026-12-04T11:00:00+03:00'),
    },
    {
      id: 'r3',
      cashierId: 'u_active',
      provider: 'AWASH',
      txnReference: 'AW003',
      amount: 300,
      expectedAmount: 300,
      payerName: 'Customer C',
      receivingAccount: '01320001',
      status: 'VERIFIED',
      resultCode: 'VERIFIED',
      mismatchReason: null,
      createdAt: new Date('2026-12-03T09:30:00+03:00'),
      verifiedAt: new Date('2026-12-03T09:30:00+03:00'),
    },
    {
      id: 'r4',
      cashierId: 'u_active',
      provider: 'BOA',
      txnReference: 'BOA004',
      amount: 450,
      expectedAmount: 500,
      payerName: 'Customer D',
      receivingAccount: null,
      status: 'AMOUNT_MISMATCH',
      resultCode: 'AMOUNT_MISMATCH',
      mismatchReason: 'UNDERPAID',
      createdAt: new Date('2026-12-05T12:00:00+03:00'),
      verifiedAt: null,
    },
    {
      id: 'r5',
      cashierId: 'u_active',
      provider: 'DASHEN',
      txnReference: 'DS005',
      amount: 0,
      expectedAmount: 250,
      payerName: null,
      receivingAccount: null,
      status: 'INVALID_RECEIPT',
      resultCode: 'UNVERIFIABLE',
      mismatchReason: 'UNREADABLE_SCREENSHOT',
      createdAt: new Date('2026-12-05T13:00:00+03:00'),
      verifiedAt: null,
    },
    // u_low: 2 records on 1 day (1 verified, 1 unverifiable via FAILED_UPSTREAM)
    {
      id: 'r6',
      cashierId: 'u_low',
      provider: 'CBE_BIRR',
      txnReference: 'CB006',
      amount: 150,
      expectedAmount: 150,
      payerName: 'Customer E',
      receivingAccount: null,
      status: 'VERIFIED',
      resultCode: 'VERIFIED',
      mismatchReason: null,
      createdAt: new Date('2026-12-02T14:00:00+03:00'),
      verifiedAt: new Date('2026-12-02T14:00:00+03:00'),
    },
    {
      id: 'r7',
      cashierId: 'u_low',
      provider: 'TELEBIRR',
      txnReference: 'TB007',
      amount: 0,
      expectedAmount: 100,
      payerName: null,
      receivingAccount: null,
      status: 'FAILED_UPSTREAM',
      resultCode: 'PROVIDER_ERROR',
      mismatchReason: null,
      createdAt: new Date('2026-12-02T14:05:00+03:00'),
      verifiedAt: null,
    },
    // u_stale: historical record 15 days ago (outside 7d window -> 0 requests in 7d, 15d inactive)
    {
      id: 'r8',
      cashierId: 'u_stale',
      provider: 'CBE',
      txnReference: 'FT25008',
      amount: 900,
      expectedAmount: 900,
      payerName: 'Old Customer',
      receivingAccount: null,
      status: 'VERIFIED',
      resultCode: 'VERIFIED',
      mismatchReason: null,
      createdAt: new Date('2026-11-20T10:00:00+03:00'),
      verifiedAt: new Date('2026-11-20T10:00:00+03:00'),
    },
  ];

  const ledgers = [
    // u_active deductions (3 via userId, 1 via telegramUserId only, plus 1 RELEASED which must NOT count)
    {
      entryType: 'DEDUCTION',
      userId: 'u_active',
      telegramUserId: null,
      verificationRecordId: 'r1',
      delta: -1,
      createdAt: new Date('2026-12-05T10:00:00+03:00'),
    },
    {
      entryType: 'DEDUCTION',
      userId: 'u_active',
      telegramUserId: null,
      verificationRecordId: 'r2',
      delta: -1,
      createdAt: new Date('2026-12-04T11:00:00+03:00'),
    },
    {
      entryType: 'DEDUCTION',
      userId: null,
      telegramUserId: BigInt(1001),
      verificationRecordId: 'r3',
      delta: -1,
      createdAt: new Date('2026-12-03T09:30:00+03:00'),
    },
    {
      entryType: 'DEDUCTION',
      userId: 'u_active',
      telegramUserId: null,
      verificationRecordId: 'r4',
      delta: -1,
      createdAt: new Date('2026-12-05T12:00:00+03:00'),
    },
    {
      entryType: 'RELEASED',
      userId: 'u_active',
      telegramUserId: null,
      verificationRecordId: 'r5',
      delta: 1,
      createdAt: new Date('2026-12-05T13:00:00+03:00'),
    },
    // u_low deduction
    {
      entryType: 'DEDUCTION',
      userId: 'u_low',
      telegramUserId: null,
      verificationRecordId: 'r6',
      delta: -1,
      createdAt: new Date('2026-12-02T14:00:00+03:00'),
    },
  ];

  return { users, records, ledgers };
}

describe('Admin User Activity & Usage Management service', () => {
  it('resolves today, 7d, 30d, and custom EAT date windows accurately', () => {
    const today = resolveActivityWindow({ range: 'today', now: NOW_EAT });
    assert.equal(today.startDate, '2026-12-05');
    assert.equal(today.endDate, '2026-12-05');
    assert.equal(today.periodDays, 1);

    const seven = resolveActivityWindow({ range: '7d', now: NOW_EAT });
    assert.equal(seven.startDate, '2026-11-29');
    assert.equal(seven.endDate, '2026-12-05');
    assert.equal(seven.periodDays, 7);

    const thirty = resolveActivityWindow({ range: '30d', now: NOW_EAT });
    assert.equal(thirty.startDate, '2026-11-06');
    assert.equal(thirty.endDate, '2026-12-05');
    assert.equal(thirty.periodDays, 30);

    // Inverted custom dates should swap cleanly
    const custom = resolveActivityWindow({
      range: 'custom',
      startDate: '2026-12-05',
      endDate: '2026-12-01',
      now: NOW_EAT,
    });
    assert.equal(custom.startDate, '2026-12-01');
    assert.equal(custom.endDate, '2026-12-05');
    assert.equal(custom.periodDays, 5);
  });

  it('classifies Verified, Failed, and Unverifiable outcomes separately', () => {
    assert.equal(classifyVerificationOutcome({ status: 'VERIFIED' }), 'VERIFIED');
    assert.equal(classifyVerificationOutcome({ status: 'AMOUNT_MISMATCH' }), 'FAILED');
    assert.equal(classifyVerificationOutcome({ status: 'FLAGGED_DUPLICATE' }), 'FAILED');
    assert.equal(
      classifyVerificationOutcome({ status: 'INVALID_RECEIPT', resultCode: 'INVALID_REF' }),
      'FAILED'
    );
    assert.equal(classifyVerificationOutcome({ status: 'FAILED_UPSTREAM' }), 'UNVERIFIABLE');
    assert.equal(
      classifyVerificationOutcome({ status: 'INVALID_RECEIPT', resultCode: 'UNVERIFIABLE' }),
      'UNVERIFIABLE'
    );
    assert.equal(
      classifyVerificationOutcome({
        status: 'INVALID_RECEIPT',
        resultCode: 'PROVIDER_ERROR',
      }),
      'UNVERIFIABLE'
    );
    assert.equal(
      classifyVerificationOutcome({
        status: 'INVALID',
        mismatchReason: 'UNREADABLE_SCREENSHOT',
      }),
      'UNVERIFIABLE'
    );
  });

  it('classifies activity levels according to period thresholds', () => {
    assert.equal(classifyActivityLevel(0, 0, 7), 'INACTIVE');
    assert.equal(classifyActivityLevel(2, 1, 7), 'LOW');
    assert.equal(classifyActivityLevel(5, 3, 7), 'ACTIVE'); // >= 3 active days in 7d
    assert.equal(classifyActivityLevel(10, 1, 7), 'ACTIVE'); // >= 10 requests in 7d
    assert.equal(classifyActivityLevel(3, 1, 1), 'ACTIVE'); // >= 3 requests today
    assert.equal(classifyActivityLevel(1, 1, 1), 'LOW');
  });

  it('aggregates user report sorted by totalRequests desc with separate counts & credits consumed', async () => {
    const db = buildMockDb(makeSampleFixtures());
    const report = await getUsersActivityReport({ range: '7d' }, { db, now: NOW_EAT });

    assert.equal(report.users.length, 4);
    assert.deepEqual(
      report.users.map((u) => u.userId),
      ['u_active', 'u_low', 'u_stale', 'u_never']
    );

    const active = report.users[0];
    assert.equal(active.totalRequests, 5);
    assert.equal(active.verifiedCount, 3);
    assert.equal(active.failedCount, 1);
    assert.equal(active.unverifiableCount, 1);
    assert.equal(active.successRatePct, 60);
    assert.equal(active.verifiedAmountEtb, 2000); // 500 + 1200 + 300
    assert.equal(active.creditsConsumed, 4); // 4 DEDUCTION rows (RELEASED ignored)
    assert.equal(active.activeDays, 3);
    assert.equal(active.activityLevel, 'ACTIVE');
    assert.equal(active.totalRemainingCredits, 430); // (400 - 20) + 50 pack

    const low = report.users[1];
    assert.equal(low.totalRequests, 2);
    assert.equal(low.verifiedCount, 1);
    assert.equal(low.failedCount, 0);
    assert.equal(low.unverifiableCount, 1);
    assert.equal(low.creditsConsumed, 1);
    assert.equal(low.activityLevel, 'LOW');

    assert.equal(report.totals.totalRequests, 7);
    assert.equal(report.totals.verifiedCount, 4);
    assert.equal(report.totals.failedCount, 1);
    assert.equal(report.totals.unverifiableCount, 2);
    assert.equal(report.totals.creditsConsumed, 5);
    assert.equal(report.totals.neverUsedUsers, 1);
  });

  it('filters Never used and Inactive for N days users accurately', async () => {
    const db = buildMockDb(makeSampleFixtures());

    const neverUsed = await getUsersActivityReport(
      { range: '7d', inactivityFilter: 'never_used' },
      { db, now: NOW_EAT }
    );
    assert.deepEqual(
      neverUsed.users.map((u) => u.userId),
      ['u_never']
    );

    // Both u_stale (15 days inactive) and u_never (null lastActiveAt) match >= 14 days inactive
    const inactive14 = await getUsersActivityReport(
      { range: '7d', inactivityFilter: 'inactive_days', inactiveDays: 14 },
      { db, now: NOW_EAT }
    );
    assert.deepEqual(
      inactive14.users.map((u) => u.userId),
      ['u_stale', 'u_never']
    );
  });

  it('builds user detail with daily chart series and all 6 required provider breakdowns', async () => {
    const db = buildMockDb(makeSampleFixtures());
    const detail = await getUserActivityDetail('u_active', { range: '7d' }, { db, now: NOW_EAT });

    assert.ok(detail);
    assert.equal(detail.dailySeries.length, 7);
    const dec05 = detail.dailySeries.find((d) => d.date === '2026-12-05')!;
    assert.equal(dec05.totalRequests, 3);
    assert.equal(dec05.verifiedCount, 1);
    assert.equal(dec05.failedCount, 1);
    assert.equal(dec05.unverifiableCount, 1);
    assert.equal(dec05.creditsConsumed, 2);

    assert.deepEqual(
      detail.providerBreakdown.map((p) => p.provider),
      [...CORE_PROVIDER_ORDER]
    );
    const telebirr = detail.providerBreakdown.find((p) => p.provider === 'TELEBIRR')!;
    assert.equal(telebirr.verifiedCount, 1);
    assert.equal(telebirr.verifiedAmountEtb, 500);

    const dashen = detail.providerBreakdown.find((p) => p.provider === 'DASHEN')!;
    assert.equal(dashen.unverifiableCount, 1);

    assert.equal(detail.recentVerifications.length, 5);
    assert.equal(detail.recentVerifications[0].outcomeBucket, 'UNVERIFIABLE');
  });
});
