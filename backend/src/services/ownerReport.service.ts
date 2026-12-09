import prisma from '../utils/prisma';
import {
  classifyVerificationOutcome,
  OutcomeBucket,
  PROVIDER_LABELS,
  resolveActivityWindow,
} from './adminActivity.service';

export type OwnerReportRange = 'today' | '7d' | '30d' | 'all' | 'custom';

export interface OwnerReportQuery {
  organizationId: string;
  range?: string;
  startDate?: string;
  endDate?: string;
  branchId?: string;
  cashierId?: string;
  provider?: string;
  status?: string;
  limit?: number;
}

export interface OwnerReportBranchOption {
  id: string;
  name: string;
  location: string | null;
  status: string;
}

export interface OwnerReportProviderBreakdown {
  provider: string;
  label: string;
  totalRequests: number;
  verifiedCount: number;
  verifiedAmountEtb: number;
  duplicateCount: number;
  mismatchCount: number;
  unverifiableCount: number;
  failedCount: number;
}

export interface CashierBreakdownRow {
  cashierId: string;
  fullName: string;
  role: string;
  phone: string | null;
  isActive: boolean;
  branchId: string | null;
  branchName: string;
  totalRequests: number;
  verifiedCount: number;
  verifiedAmountEtb: number;
  duplicateCount: number;
  mismatchCount: number;
  unverifiableCount: number;
  failedCount: number;
  successRatePct: number;
  amountSharePct: number;
  lastActiveAt: string | null;
  byProvider: Array<{
    provider: string;
    label: string;
    totalRequests: number;
    verifiedCount: number;
    verifiedAmountEtb: number;
  }>;
}

export interface OwnerTransactionRow {
  id: string;
  provider: string;
  providerLabel: string;
  txnReference: string;
  amount: number;
  expectedAmount: number | null;
  payerName: string | null;
  payerPhone: string | null;
  receivingAccount: string | null;
  status: string;
  outcomeBucket: OutcomeBucket;
  resultCode: string | null;
  mismatchReason: string | null;
  branchId: string | null;
  branchName: string;
  cashierId: string;
  cashierName: string;
  cashierRole: string;
  createdAt: string;
  verifiedAt: string | null;
}

export interface OwnerTransactionReportResult {
  window: {
    range: OwnerReportRange;
    startDate: string | null;
    endDate: string | null;
    periodDays: number | null;
  };
  filters: {
    branchId: string;
    cashierId: string;
    provider: string;
    status: string;
  };
  branches: OwnerReportBranchOption[];
  summary: {
    totalRequests: number;
    verifiedCount: number;
    verifiedAmountEtb: number;
    duplicateCount: number;
    mismatchCount: number;
    unverifiableCount: number;
    failedCount: number;
    successRatePct: number;
    activeCashiersCount: number;
    totalCashiersCount: number;
  };
  byProvider: OwnerReportProviderBreakdown[];
  cashiers: CashierBreakdownRow[];
  transactionsTotalMatched: number;
  transactions: OwnerTransactionRow[];
}

export class OwnerReportValidationError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function normalizeReportRange(raw?: string): OwnerReportRange {
  const val = String(raw || 'today').trim().toLowerCase();
  if (val === 'all') return 'all';
  if (val === 'week' || val === '7d') return '7d';
  if (val === 'month' || val === '30d') return '30d';
  if (val === 'custom') return 'custom';
  return 'today';
}

function formatCashierFallbackName(cashierId: string): { name: string; role: string } {
  if (!cashierId || cashierId === 'SYSTEM_API') {
    return { name: 'API / External', role: 'API' };
  }
  return { name: 'Former Staff', role: 'CASHIER' };
}

function getProviderLabel(provider: string): string {
  return PROVIDER_LABELS[provider] || provider || 'Other';
}

export async function getOwnerTransactionReport(
  query: OwnerReportQuery
): Promise<OwnerTransactionReportResult> {
  if (!query.organizationId) {
    throw new OwnerReportValidationError('Organization context is required.', 403);
  }

  const normalizedRange = normalizeReportRange(query.range);
  const windowInfo =
    normalizedRange === 'all'
      ? null
      : resolveActivityWindow({
          range: normalizedRange,
          startDate: query.startDate,
          endDate: query.endDate,
        });

  const requestedBranchId = String(query.branchId || 'all').trim();
  const requestedCashierId = String(query.cashierId || 'all').trim();
  const requestedProvider = String(query.provider || 'ALL').trim().toUpperCase();
  const requestedStatus = String(query.status || 'ALL').trim().toUpperCase();
  const limitRaw = Number(query.limit ?? 50);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;

  const [allBranches, orgUsers] = await Promise.all([
    prisma.branch.findMany({
      where: { organizationId: query.organizationId },
      select: {
        id: true,
        name: true,
        location: true,
        status: true,
        archivedAt: true,
      },
      orderBy: [{ archivedAt: 'asc' }, { createdAt: 'asc' }],
    }),
    prisma.user.findMany({
      where: { organizationId: query.organizationId },
      select: {
        id: true,
        fullName: true,
        role: true,
        phone: true,
        lockedUntil: true,
        branchId: true,
        branch: { select: { name: true } },
      },
      orderBy: [{ role: 'asc' }, { fullName: 'asc' }],
    }),
  ]);

  const branchMap = new Map(allBranches.map((b) => [b.id, b]));
  const activeBranches: OwnerReportBranchOption[] = allBranches
    .filter((b) => !b.archivedAt)
    .map((b) => ({
      id: b.id,
      name: b.name,
      location: b.location ?? null,
      status: b.status,
    }));

  if (requestedBranchId !== 'all' && !branchMap.has(requestedBranchId)) {
    throw new OwnerReportValidationError('Selected branch does not belong to your business.', 404);
  }

  const allBranchIds = allBranches.map((b) => b.id);
  const orgScopeFilter =
    requestedBranchId !== 'all'
      ? { branchId: requestedBranchId }
      : {
          OR: [
            { organizationId: query.organizationId },
            ...(allBranchIds.length > 0 ? [{ branchId: { in: allBranchIds } }] : []),
          ],
        };

  const whereClause: any = {
    ...orgScopeFilter,
  };

  if (windowInfo) {
    whereClause.createdAt = {
      gte: windowInfo.windowStart,
      lte: windowInfo.windowEnd,
    };
  }

  if (requestedProvider && requestedProvider !== 'ALL') {
    whereClause.provider = requestedProvider;
  }

  const records = await prisma.verificationRecord.findMany({
    where: whereClause,
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      branchId: true,
      cashierId: true,
      provider: true,
      txnReference: true,
      amount: true,
      expectedAmount: true,
      payerName: true,
      payerPhone: true,
      receivingAccount: true,
      status: true,
      resultCode: true,
      mismatchReason: true,
      verifiedAt: true,
      createdAt: true,
    },
  });

  const userMap = new Map(orgUsers.map((u) => [u.id, u]));

  // Aggregate org summary, provider breakdown, and per-cashier breakdown
  let totalRequests = 0;
  let verifiedCount = 0;
  let verifiedAmountEtb = 0;
  let duplicateCount = 0;
  let mismatchCount = 0;
  let unverifiableCount = 0;
  let failedCount = 0;

  const providerMap = new Map<string, OwnerReportProviderBreakdown>();
  const cashierAccMap = new Map<
    string,
    {
      cashierId: string;
      fullName: string;
      role: string;
      phone: string | null;
      isActive: boolean;
      branchId: string | null;
      branchName: string;
      totalRequests: number;
      verifiedCount: number;
      verifiedAmountEtb: number;
      duplicateCount: number;
      mismatchCount: number;
      unverifiableCount: number;
      failedCount: number;
      lastActiveAt: Date | null;
      providers: Map<
        string,
        { provider: string; label: string; totalRequests: number; verifiedCount: number; verifiedAmountEtb: number }
      >;
    }
  >();

  const now = new Date();
  const isUserActive = (u: { lockedUntil?: Date | null } | undefined): boolean =>
    Boolean(u && (u.lockedUntil === null || u.lockedUntil === undefined || u.lockedUntil <= now));

  // Pre-seed org staff members so owners see every cashier (including zero-activity in the window)
  for (const member of orgUsers) {
    if (requestedBranchId !== 'all' && member.branchId && member.branchId !== requestedBranchId) {
      continue;
    }
    cashierAccMap.set(member.id, {
      cashierId: member.id,
      fullName: member.fullName,
      role: member.role,
      phone: member.phone ?? null,
      isActive: isUserActive(member),
      branchId: member.branchId ?? null,
      branchName: member.branch?.name || (member.branchId ? branchMap.get(member.branchId)?.name : null) || 'Unassigned',
      totalRequests: 0,
      verifiedCount: 0,
      verifiedAmountEtb: 0,
      duplicateCount: 0,
      mismatchCount: 0,
      unverifiableCount: 0,
      failedCount: 0,
      lastActiveAt: null,
      providers: new Map(),
    });
  }

  const ensureCashierAcc = (cid: string, recBranchId: string | null) => {
    let entry = cashierAccMap.get(cid);
    if (!entry) {
      const knownUser = userMap.get(cid);
      const fallback = formatCashierFallbackName(cid);
      const resolvedBranchId = knownUser?.branchId ?? recBranchId ?? null;
      const resolvedBranchName =
        knownUser?.branch?.name ||
        (resolvedBranchId ? branchMap.get(resolvedBranchId)?.name : null) ||
        'Unassigned';

      entry = {
        cashierId: cid,
        fullName: knownUser?.fullName || fallback.name,
        role: knownUser?.role || fallback.role,
        phone: knownUser?.phone ?? null,
        isActive: isUserActive(knownUser),
        branchId: resolvedBranchId,
        branchName: resolvedBranchName,
        totalRequests: 0,
        verifiedCount: 0,
        verifiedAmountEtb: 0,
        duplicateCount: 0,
        mismatchCount: 0,
        unverifiableCount: 0,
        failedCount: 0,
        lastActiveAt: null,
        providers: new Map(),
      };
      cashierAccMap.set(cid, entry);
    }
    return entry;
  };

  const filteredTransactions: OwnerTransactionRow[] = [];

  for (const rec of records) {
    const providerKey = String(rec.provider || 'OTHER');
    const providerLabel = getProviderLabel(providerKey);
    const amountNum = Number(rec.amount || 0);
    const statusStr = String(rec.status || '').toUpperCase();
    const outcome = classifyVerificationOutcome(rec);

    const isVerified = statusStr === 'VERIFIED';
    const isDuplicate = statusStr === 'FLAGGED_DUPLICATE';
    const isMismatch = statusStr === 'AMOUNT_MISMATCH';
    const isUnverifiable = !isVerified && !isDuplicate && !isMismatch && outcome === 'UNVERIFIABLE';
    const isOtherFailed = !isVerified && !isDuplicate && !isMismatch && !isUnverifiable;

    totalRequests += 1;
    if (isVerified) {
      verifiedCount += 1;
      verifiedAmountEtb += amountNum;
    } else if (isDuplicate) {
      duplicateCount += 1;
    } else if (isMismatch) {
      mismatchCount += 1;
    } else if (isUnverifiable) {
      unverifiableCount += 1;
    } else {
      failedCount += 1;
    }

    // Provider rollup
    let prov = providerMap.get(providerKey);
    if (!prov) {
      prov = {
        provider: providerKey,
        label: providerLabel,
        totalRequests: 0,
        verifiedCount: 0,
        verifiedAmountEtb: 0,
        duplicateCount: 0,
        mismatchCount: 0,
        unverifiableCount: 0,
        failedCount: 0,
      };
      providerMap.set(providerKey, prov);
    }
    prov.totalRequests += 1;
    if (isVerified) {
      prov.verifiedCount += 1;
      prov.verifiedAmountEtb += amountNum;
    } else if (isDuplicate) {
      prov.duplicateCount += 1;
    } else if (isMismatch) {
      prov.mismatchCount += 1;
    } else if (isUnverifiable) {
      prov.unverifiableCount += 1;
    } else {
      prov.failedCount += 1;
    }

    // Cashier rollup
    const cid = rec.cashierId || 'SYSTEM_API';
    const cashierAcc = ensureCashierAcc(cid, rec.branchId);
    cashierAcc.totalRequests += 1;
    if (isVerified) {
      cashierAcc.verifiedCount += 1;
      cashierAcc.verifiedAmountEtb += amountNum;
    } else if (isDuplicate) {
      cashierAcc.duplicateCount += 1;
    } else if (isMismatch) {
      cashierAcc.mismatchCount += 1;
    } else if (isUnverifiable) {
      cashierAcc.unverifiableCount += 1;
    } else if (isOtherFailed) {
      cashierAcc.failedCount += 1;
    }

    if (!cashierAcc.lastActiveAt || rec.createdAt > cashierAcc.lastActiveAt) {
      cashierAcc.lastActiveAt = rec.createdAt;
    }

    let cProv = cashierAcc.providers.get(providerKey);
    if (!cProv) {
      cProv = {
        provider: providerKey,
        label: providerLabel,
        totalRequests: 0,
        verifiedCount: 0,
        verifiedAmountEtb: 0,
      };
      cashierAcc.providers.set(providerKey, cProv);
    }
    cProv.totalRequests += 1;
    if (isVerified) {
      cProv.verifiedCount += 1;
      cProv.verifiedAmountEtb += amountNum;
    }

    // Apply optional cashier + status filters only for the returned transactions feed
    const matchesCashier = requestedCashierId === 'all' || cid === requestedCashierId;
    const matchesStatus =
      requestedStatus === 'ALL' ||
      (requestedStatus === 'FAILED' ? !isVerified : statusStr === requestedStatus);

    if (matchesCashier && matchesStatus) {
      filteredTransactions.push({
        id: rec.id,
        provider: providerKey,
        providerLabel,
        txnReference: rec.txnReference,
        amount: round2(amountNum),
        expectedAmount: rec.expectedAmount !== null && rec.expectedAmount !== undefined ? round2(Number(rec.expectedAmount)) : null,
        payerName: rec.payerName ?? null,
        payerPhone: rec.payerPhone ?? null,
        receivingAccount: rec.receivingAccount ?? null,
        status: statusStr,
        outcomeBucket: outcome,
        resultCode: rec.resultCode ?? null,
        mismatchReason: rec.mismatchReason ?? null,
        branchId: rec.branchId ?? null,
        branchName: (rec.branchId ? branchMap.get(rec.branchId)?.name : null) || 'Branch',
        cashierId: cid,
        cashierName: cashierAcc.fullName,
        cashierRole: cashierAcc.role,
        createdAt: rec.createdAt.toISOString(),
        verifiedAt: rec.verifiedAt ? rec.verifiedAt.toISOString() : null,
      });
    }
  }

  const roundedVerifiedTotal = round2(verifiedAmountEtb);

  const byProvider: OwnerReportProviderBreakdown[] = Array.from(providerMap.values())
    .map((p) => ({
      ...p,
      verifiedAmountEtb: round2(p.verifiedAmountEtb),
    }))
    .sort((a, b) => b.verifiedAmountEtb - a.verifiedAmountEtb || b.totalRequests - a.totalRequests);

  const cashiers: CashierBreakdownRow[] = Array.from(cashierAccMap.values())
    .map((c) => {
      const cashierAmt = round2(c.verifiedAmountEtb);
      const amountSharePct = roundedVerifiedTotal > 0 ? round1((cashierAmt / roundedVerifiedTotal) * 100) : 0;
      const successRatePct = c.totalRequests > 0 ? round1((c.verifiedCount / c.totalRequests) * 100) : 0;
      return {
        cashierId: c.cashierId,
        fullName: c.fullName,
        role: c.role,
        phone: c.phone,
        isActive: c.isActive,
        branchId: c.branchId,
        branchName: c.branchName,
        totalRequests: c.totalRequests,
        verifiedCount: c.verifiedCount,
        verifiedAmountEtb: cashierAmt,
        duplicateCount: c.duplicateCount,
        mismatchCount: c.mismatchCount,
        unverifiableCount: c.unverifiableCount,
        failedCount: c.failedCount,
        successRatePct,
        amountSharePct,
        lastActiveAt: c.lastActiveAt ? c.lastActiveAt.toISOString() : null,
        byProvider: Array.from(c.providers.values())
          .map((p) => ({ ...p, verifiedAmountEtb: round2(p.verifiedAmountEtb) }))
          .sort((a, b) => b.verifiedAmountEtb - a.verifiedAmountEtb || b.totalRequests - a.totalRequests),
      };
    })
    .sort((a, b) => {
      if (b.verifiedAmountEtb !== a.verifiedAmountEtb) return b.verifiedAmountEtb - a.verifiedAmountEtb;
      if (b.verifiedCount !== a.verifiedCount) return b.verifiedCount - a.verifiedCount;
      if (b.totalRequests !== a.totalRequests) return b.totalRequests - a.totalRequests;
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return a.fullName.localeCompare(b.fullName);
    });

  const activeCashiersCount = cashiers.filter((c) => c.totalRequests > 0).length;

  return {
    window: {
      range: normalizedRange,
      startDate: windowInfo?.startDate ?? null,
      endDate: windowInfo?.endDate ?? null,
      periodDays: windowInfo?.periodDays ?? null,
    },
    filters: {
      branchId: requestedBranchId,
      cashierId: requestedCashierId,
      provider: requestedProvider,
      status: requestedStatus,
    },
    branches: activeBranches,
    summary: {
      totalRequests,
      verifiedCount,
      verifiedAmountEtb: roundedVerifiedTotal,
      duplicateCount,
      mismatchCount,
      unverifiableCount,
      failedCount,
      successRatePct: totalRequests > 0 ? round1((verifiedCount / totalRequests) * 100) : 0,
      activeCashiersCount,
      totalCashiersCount: cashiers.length,
    },
    byProvider,
    cashiers,
    transactionsTotalMatched: filteredTransactions.length,
    transactions: filteredTransactions.slice(0, limit),
  };
}
