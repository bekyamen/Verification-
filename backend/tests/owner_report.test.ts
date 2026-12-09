import '../src/polyfills';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/utils/prisma';
import { requireAdmin } from '../src/middleware/auth.middleware';
import { getOwnerTransactionReportHandler } from '../src/controllers/ownerReport.controller';
import {
  getOwnerTransactionReport,
  OwnerReportValidationError,
} from '../src/services/ownerReport.service';

function createMockRes() {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined,
    setHeader(key: string, value: string) {
      this.headers[key] = value;
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe('Owner Transaction Report with Per-Cashier Breakdown', () => {
  let origBranchFindMany: any;
  let origUserFindMany: any;
  let origUserFindUnique: any;
  let origRecordFindMany: any;

  beforeEach(() => {
    origBranchFindMany = prisma.branch.findMany;
    origUserFindMany = prisma.user.findMany;
    origUserFindUnique = prisma.user.findUnique;
    origRecordFindMany = prisma.verificationRecord.findMany;
  });

  afterEach(() => {
    (prisma.branch as any).findMany = origBranchFindMany;
    (prisma.user as any).findMany = origUserFindMany;
    (prisma.user as any).findUnique = origUserFindUnique;
    (prisma.verificationRecord as any).findMany = origRecordFindMany;
  });

  it('aggregates organization summary, provider breakdown, and per-cashier metrics accurately', async () => {
    const branches = [
      { id: 'br-1', name: 'Bole Branch', location: 'Bole', status: 'ACTIVE', archivedAt: null },
      { id: 'br-2', name: 'Piassa Branch', location: 'Piassa', status: 'ACTIVE', archivedAt: null },
    ];
    const users = [
      {
        id: 'usr-owner',
        fullName: 'Abebe Owner',
        role: 'OWNER',
        phone: '+251911000001',
        lockedUntil: null,
        branchId: 'br-1',
        branch: { name: 'Bole Branch' },
      },
      {
        id: 'usr-c1',
        fullName: 'Sara Cashier',
        role: 'CASHIER',
        phone: null,
        lockedUntil: null,
        branchId: 'br-1',
        branch: { name: 'Bole Branch' },
      },
      {
        id: 'usr-c2',
        fullName: 'Dawit Cashier',
        role: 'CASHIER',
        phone: null,
        lockedUntil: new Date(Date.now() + 86400000),
        branchId: 'br-2',
        branch: { name: 'Piassa Branch' },
      },
    ];

    const t1 = new Date('2026-12-08T10:15:00.000Z');
    const t2 = new Date('2026-12-08T09:30:00.000Z');
    const t3 = new Date('2026-12-08T09:00:00.000Z');
    const t4 = new Date('2026-12-08T08:10:00.000Z');
    const t5 = new Date('2026-12-08T07:45:00.000Z');

    const records = [
      {
        id: 'rec-1',
        branchId: 'br-1',
        cashierId: 'usr-c1',
        provider: 'TELEBIRR',
        txnReference: 'TB001',
        amount: 1200,
        expectedAmount: 1200,
        payerName: 'Meron',
        payerPhone: '0911111111',
        receivingAccount: '0911000001',
        status: 'VERIFIED',
        resultCode: 'OK',
        mismatchReason: null,
        verifiedAt: t1,
        createdAt: t1,
      },
      {
        id: 'rec-2',
        branchId: 'br-1',
        cashierId: 'usr-c1',
        provider: 'CBE',
        txnReference: 'FT002',
        amount: 800,
        expectedAmount: 800,
        payerName: 'Kebede',
        payerPhone: null,
        receivingAccount: '100012345',
        status: 'VERIFIED',
        resultCode: 'OK',
        mismatchReason: null,
        verifiedAt: t2,
        createdAt: t2,
      },
      {
        id: 'rec-3',
        branchId: 'br-1',
        cashierId: 'usr-c1',
        provider: 'TELEBIRR',
        txnReference: 'TB001',
        amount: 1200,
        expectedAmount: 1200,
        payerName: 'Meron',
        payerPhone: null,
        receivingAccount: '0911000001',
        status: 'FLAGGED_DUPLICATE',
        resultCode: 'DUPLICATE',
        mismatchReason: 'Duplicate receipt',
        verifiedAt: null,
        createdAt: t3,
      },
      {
        id: 'rec-4',
        branchId: 'br-1',
        cashierId: 'usr-owner',
        provider: 'CBE',
        txnReference: 'FT004',
        amount: 500,
        expectedAmount: 600,
        payerName: 'Hana',
        payerPhone: null,
        receivingAccount: '100012345',
        status: 'AMOUNT_MISMATCH',
        resultCode: 'AMOUNT_MISMATCH',
        mismatchReason: 'Underpaid',
        verifiedAt: null,
        createdAt: t4,
      },
      {
        id: 'rec-5',
        branchId: 'br-2',
        cashierId: 'SYSTEM_API',
        provider: 'AWASH',
        txnReference: 'AW005',
        amount: 500,
        expectedAmount: 500,
        payerName: 'Kassa',
        payerPhone: null,
        receivingAccount: '01320001',
        status: 'VERIFIED',
        resultCode: 'OK',
        mismatchReason: null,
        verifiedAt: t5,
        createdAt: t5,
      },
    ];

    (prisma.branch as any).findMany = async () => branches;
    (prisma.user as any).findMany = async () => users;
    (prisma.verificationRecord as any).findMany = async () => records;

    const report = await getOwnerTransactionReport({
      organizationId: 'org-1',
      range: '7d',
      cashierId: 'usr-c1',
    });

    assert.equal(report.window.range, '7d');
    assert.equal(report.branches.length, 2);
    assert.equal(report.summary.totalRequests, 5);
    assert.equal(report.summary.verifiedCount, 3);
    assert.equal(report.summary.verifiedAmountEtb, 2500);
    assert.equal(report.summary.duplicateCount, 1);
    assert.equal(report.summary.mismatchCount, 1);
    assert.equal(report.summary.unverifiableCount, 0);
    assert.equal(report.summary.failedCount, 0);
    assert.equal(report.summary.successRatePct, 60);
    assert.equal(report.summary.activeCashiersCount, 3);
    assert.equal(report.summary.totalCashiersCount, 4); // 3 org users + SYSTEM_API

    // Top cashier should be Sara Cashier with 2000 ETB (80% of 2500)
    const sara = report.cashiers[0];
    assert.equal(sara.cashierId, 'usr-c1');
    assert.equal(sara.fullName, 'Sara Cashier');
    assert.equal(sara.isActive, true);
    assert.equal(sara.verifiedCount, 2);
    assert.equal(sara.verifiedAmountEtb, 2000);
    assert.equal(sara.duplicateCount, 1);
    assert.equal(sara.totalRequests, 3);
    assert.equal(sara.amountSharePct, 80);
    assert.equal(sara.byProvider.length, 2);

    // Zero-activity disabled cashier Dawit should still appear as inactive in the breakdown
    const dawit = report.cashiers.find((c) => c.cashierId === 'usr-c2');
    assert.ok(dawit);
    assert.equal(dawit.isActive, false);
    assert.equal(dawit.totalRequests, 0);
    assert.equal(dawit.verifiedAmountEtb, 0);

    // Transactions list should be filtered by requested cashierId=usr-c1
    assert.equal(report.transactionsTotalMatched, 3);
    assert.equal(report.transactions.length, 3);
    assert.ok(report.transactions.every((tx) => tx.cashierId === 'usr-c1'));
  });

  it('rejects requests for a branch outside the owner organization', async () => {
    (prisma.branch as any).findMany = async () => [
      { id: 'br-own', name: 'Own Branch', location: null, status: 'ACTIVE', archivedAt: null },
    ];
    (prisma.user as any).findMany = async () => [];
    (prisma.verificationRecord as any).findMany = async () => [];

    await assert.rejects(
      () =>
        getOwnerTransactionReport({
          organizationId: 'org-1',
          range: 'today',
          branchId: 'br-foreign',
        }),
      (err: any) => err instanceof OwnerReportValidationError && err.statusCode === 404
    );
  });

  it('enforces admin-only guard on controller route and returns report for owner', async () => {
    const cashierReq: any = { user: { userId: 'u-cash', role: 'CASHIER', organizationId: 'org-1' } };
    const cashierRes = createMockRes();
    let nextCalled = false;
    requireAdmin(cashierReq, cashierRes, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(cashierRes.statusCode, 403);

    (prisma.branch as any).findMany = async () => [];
    (prisma.user as any).findMany = async () => [];
    (prisma.verificationRecord as any).findMany = async () => [];

    const ownerReq: any = {
      user: { userId: 'u-own', role: 'OWNER', organizationId: 'org-1' },
      query: { range: 'all' },
    };
    const ownerRes = createMockRes();
    await getOwnerTransactionReportHandler(ownerReq, ownerRes);
    assert.equal(ownerRes.statusCode, 200);
    assert.equal(ownerRes.body.window.range, 'all');
    assert.equal(ownerRes.body.summary.totalRequests, 0);
  });
});
