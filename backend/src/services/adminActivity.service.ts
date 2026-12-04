import prisma from '../utils/prisma';
import { getPlansConfig } from '../config/plans';
import { computeBalanceSummary, QuotaBalanceSummary } from './quota.service';

export type ActivityDateRange = 'today' | '7d' | '30d' | 'custom';
export type OutcomeBucket = 'VERIFIED' | 'FAILED' | 'UNVERIFIABLE';
export type ActivityLevel = 'ACTIVE' | 'LOW' | 'INACTIVE';
export type InactivityFilter = 'all' | 'never_used' | 'inactive_days';

export const CORE_PROVIDER_ORDER = [
  'TELEBIRR',
  'BOA',
  'CBE',
  'CBE_BIRR',
  'AWASH',
  'DASHEN',
] as const;

export const PROVIDER_LABELS: Record<string, string> = {
  TELEBIRR: 'Telebirr',
  BOA: 'BOA',
  CBE: 'CBE',
  CBE_BIRR: 'CBE Birr',
  AWASH: 'Awash Bank',
  DASHEN: 'Dashen Bank',
  OTHER: 'Other',
};

const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CUSTOM_RANGE_DAYS = 180;
const DATE_STR_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface ActivityWindow {
  range: ActivityDateRange;
  startDate: string;
  endDate: string;
  windowStart: Date;
  windowEnd: Date;
  periodDays: number;
  days: string[];
  thresholds: {
    minActiveDaysForActive: number;
    minRequestsForActive: number;
  };
}

export interface UserActivityRow {
  userId: string;
  fullName: string;
  role: string;
  phone: string;
  telegramId: string | null;
  branchId: string | null;
  branchName: string;
  organizationId: string;
  organizationName: string;
  planCode: string;
  totalRemainingCredits: number;
  planRemaining: number;
  topupRemaining: number;
  totalRequests: number;
  verifiedCount: number;
  failedCount: number;
  unverifiableCount: number;
  successRatePct: number;
  verifiedAmountEtb: number;
  creditsConsumed: number;
  lastActiveAt: string | null;
  daysSinceLastActive: number | null;
  lifetimeRequests: number;
  activeDays: number;
  activityLevel: ActivityLevel;
  createdAt: string;
}

export interface ProviderBreakdownItem {
  provider: string;
  label: string;
  totalRequests: number;
  verifiedCount: number;
  failedCount: number;
  unverifiableCount: number;
  successRatePct: number;
  verifiedAmountEtb: number;
}

export interface DailyActivityPoint {
  date: string;
  label: string;
  totalRequests: number;
  verifiedCount: number;
  failedCount: number;
  unverifiableCount: number;
  verifiedAmountEtb: number;
  creditsConsumed: number;
}

export interface RecentVerificationItem {
  id: string;
  provider: string;
  providerLabel: string;
  txnReference: string;
  amount: number;
  expectedAmount: number | null;
  payerName: string | null;
  receivingAccount: string | null;
  status: string;
  outcomeBucket: OutcomeBucket;
  resultCode: string | null;
  mismatchReason: string | null;
  createdAt: string;
  verifiedAt: string | null;
}

export interface ActivityAggregateTotals {
  totalUsers: number;
  activeUsers: number;
  lowUsers: number;
  inactiveUsers: number;
  neverUsedUsers: number;
  totalRequests: number;
  verifiedCount: number;
  failedCount: number;
  unverifiableCount: number;
  successRatePct: number;
  verifiedAmountEtb: number;
  creditsConsumed: number;
}

export interface UsersActivityReportResult {
  window: {
    range: ActivityDateRange;
    startDate: string;
    endDate: string;
    periodDays: number;
    thresholds: {
      minActiveDaysForActive: number;
      minRequestsForActive: number;
    };
  };
  filters: {
    inactivityFilter: InactivityFilter;
    inactiveDays: number;
    activityLevel: ActivityLevel | 'ALL';
    q: string;
  };
  totals: ActivityAggregateTotals;
  filteredTotals: ActivityAggregateTotals;
  users: UserActivityRow[];
}

export interface UserActivityDetailResult {
  window: {
    range: ActivityDateRange;
    startDate: string;
    endDate: string;
    periodDays: number;
    thresholds: {
      minActiveDaysForActive: number;
      minRequestsForActive: number;
    };
  };
  user: UserActivityRow;
  balance: QuotaBalanceSummary;
  dailySeries: DailyActivityPoint[];
  providerBreakdown: ProviderBreakdownItem[];
  recentVerifications: RecentVerificationItem[];
}

export interface ActivityQueryInput {
  range?: string;
  startDate?: string;
  endDate?: string;
  inactivityFilter?: string;
  inactiveDays?: number;
  activityLevel?: string;
  q?: string;
}

export function formatEatDateStr(date: Date): string {
  return new Date(date.getTime() + EAT_OFFSET_MS).toISOString().slice(0, 10);
}

function addDaysToDateStr(dateStr: string, deltaDays: number): string {
  const base = new Date(`${dateStr}T00:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() + deltaDays);
  return base.toISOString().slice(0, 10);
}

function formatDayShortLabel(dateStr: string): string {
  const dt = new Date(`${dateStr}T00:00:00.000Z`);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[dt.getUTCMonth()]} ${String(dt.getUTCDate()).padStart(2, '0')}`;
}

export function enumerateEatDays(startDateStr: string, endDateStr: string): string[] {
  const days: string[] = [];
  let cursor = startDateStr;
  let guard = 0;
  while (cursor <= endDateStr && guard < MAX_CUSTOM_RANGE_DAYS + 2) {
    days.push(cursor);
    cursor = addDaysToDateStr(cursor, 1);
    guard += 1;
  }
  return days;
}

export function getActivityThresholds(periodDays: number) {
  if (periodDays <= 1) {
    return { minActiveDaysForActive: 1, minRequestsForActive: 3 };
  }
  if (periodDays <= 10) {
    return { minActiveDaysForActive: 3, minRequestsForActive: 10 };
  }
  return { minActiveDaysForActive: 8, minRequestsForActive: 25 };
}

export function classifyActivityLevel(
  totalRequests: number,
  activeDays: number,
  periodDays: number
): ActivityLevel {
  if (totalRequests <= 0) return 'INACTIVE';
  const { minActiveDaysForActive, minRequestsForActive } = getActivityThresholds(periodDays);
  if (periodDays <= 1) {
    return totalRequests >= minRequestsForActive ? 'ACTIVE' : 'LOW';
  }
  if (activeDays >= minActiveDaysForActive || totalRequests >= minRequestsForActive) {
    return 'ACTIVE';
  }
  return 'LOW';
}

export function resolveActivityWindow(input: {
  range?: string;
  startDate?: string;
  endDate?: string;
  now?: Date;
}): ActivityWindow {
  const now = input.now ?? new Date();
  const todayEat = formatEatDateStr(now);
  const rawRange = String(input.range || '7d').toLowerCase();
  const range: ActivityDateRange =
    rawRange === 'today' || rawRange === '7d' || rawRange === '30d' || rawRange === 'custom'
      ? rawRange
      : '7d';

  let startDate = todayEat;
  let endDate = todayEat;

  if (range === 'today') {
    startDate = todayEat;
    endDate = todayEat;
  } else if (range === '7d') {
    startDate = addDaysToDateStr(todayEat, -6);
    endDate = todayEat;
  } else if (range === '30d') {
    startDate = addDaysToDateStr(todayEat, -29);
    endDate = todayEat;
  } else {
    const validStart = input.startDate && DATE_STR_RE.test(input.startDate) ? input.startDate : null;
    const validEnd = input.endDate && DATE_STR_RE.test(input.endDate) ? input.endDate : null;
    startDate = validStart ?? validEnd ?? addDaysToDateStr(todayEat, -6);
    endDate = validEnd ?? validStart ?? todayEat;

    if (startDate > endDate) {
      const tmp = startDate;
      startDate = endDate;
      endDate = tmp;
    }

    const minAllowedStart = addDaysToDateStr(endDate, -(MAX_CUSTOM_RANGE_DAYS - 1));
    if (startDate < minAllowedStart) {
      startDate = minAllowedStart;
    }
  }

  const days = enumerateEatDays(startDate, endDate);
  const periodDays = Math.max(1, days.length);

  return {
    range,
    startDate,
    endDate,
    windowStart: new Date(`${startDate}T00:00:00.000+03:00`),
    windowEnd: new Date(`${endDate}T23:59:59.999+03:00`),
    periodDays,
    days,
    thresholds: getActivityThresholds(periodDays),
  };
}

export function classifyVerificationOutcome(record: {
  status?: string | null;
  resultCode?: string | null;
  mismatchReason?: string | null;
}): OutcomeBucket {
  const status = String(record.status || '').toUpperCase();
  if (status === 'VERIFIED') return 'VERIFIED';

  const resultCode = String(record.resultCode || '').toUpperCase();
  const mismatchReason = String(record.mismatchReason || '').toUpperCase();

  if (
    status === 'FAILED_UPSTREAM' ||
    resultCode.includes('UNVERIFIABLE') ||
    resultCode === 'PROVIDER_ERROR' ||
    resultCode === 'TIMEOUT' ||
    resultCode === 'LINK_VERIFICATION_MISSING' ||
    resultCode === 'UNSUPPORTED_BANK' ||
    mismatchReason.includes('UNVERIFIABLE') ||
    mismatchReason.includes('UNREADABLE')
  ) {
    return 'UNVERIFIABLE';
  }

  return 'FAILED';
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function computeSuccessRate(verifiedCount: number, totalRequests: number): number {
  if (totalRequests <= 0) return 0;
  return round1((verifiedCount / totalRequests) * 100);
}

function computeDaysSince(lastActiveAt: Date | null, now: Date): number | null {
  if (!lastActiveAt) return null;
  return Math.max(0, Math.floor((now.getTime() - lastActiveAt.getTime()) / DAY_MS));
}

function resolveTelegramString(user: {
  telegramUserId?: bigint | string | number | null;
  telegramId?: bigint | string | number | null;
}): string | null {
  const raw = user.telegramUserId ?? user.telegramId ?? null;
  return raw !== null && raw !== undefined ? String(raw) : null;
}

function resolveOrgBalance(user: any, now: Date): QuotaBalanceSummary {
  const org = user.organization;
  const rawSub = org?.subscription ?? null;
  const freePlan = getPlansConfig().FREE;
  const sub = rawSub
    ? {
        ...rawSub,
        organizationId: rawSub.organizationId ?? user.organizationId,
        periodStart: rawSub.periodStart ?? now,
        periodEnd: rawSub.periodEnd ?? rawSub.monthlyResetAt ?? now,
        monthlyResetAt: rawSub.monthlyResetAt ?? now,
      }
    : {
        organizationId: user.organizationId,
        planCode: 'FREE',
        billingCycleMonths: 1,
        status: 'ACTIVE',
        monthlyAllowance: freePlan.monthlyLimit,
        carriedOver: 0,
        usedInPeriod: 0,
        periodStart: now,
        periodEnd: now,
        monthlyResetAt: now,
        pendingPlanCode: null,
        pendingBillingCycleMonths: null,
      };
  const packs = Array.isArray(org?.creditPacks) ? org.creditPacks : [];
  return computeBalanceSummary(sub, packs);
}

function sumActivityTotals(rows: UserActivityRow[]): ActivityAggregateTotals {
  let activeUsers = 0;
  let lowUsers = 0;
  let inactiveUsers = 0;
  let neverUsedUsers = 0;
  let totalRequests = 0;
  let verifiedCount = 0;
  let failedCount = 0;
  let unverifiableCount = 0;
  let verifiedAmountEtb = 0;
  let creditsConsumed = 0;

  for (const row of rows) {
    if (row.activityLevel === 'ACTIVE') activeUsers += 1;
    else if (row.activityLevel === 'LOW') lowUsers += 1;
    else inactiveUsers += 1;

    if (row.lifetimeRequests === 0) neverUsedUsers += 1;

    totalRequests += row.totalRequests;
    verifiedCount += row.verifiedCount;
    failedCount += row.failedCount;
    unverifiableCount += row.unverifiableCount;
    verifiedAmountEtb += row.verifiedAmountEtb;
    creditsConsumed += row.creditsConsumed;
  }

  return {
    totalUsers: rows.length,
    activeUsers,
    lowUsers,
    inactiveUsers,
    neverUsedUsers,
    totalRequests,
    verifiedCount,
    failedCount,
    unverifiableCount,
    successRatePct: computeSuccessRate(verifiedCount, totalRequests),
    verifiedAmountEtb: round2(verifiedAmountEtb),
    creditsConsumed,
  };
}

function buildUserMetrics(params: {
  user: any;
  periodRecords: Array<{
    provider: string;
    status: string;
    resultCode?: string | null;
    mismatchReason?: string | null;
    amount: any;
    createdAt: Date | string;
  }>;
  creditsConsumed: number;
  lastActiveAt: Date | null;
  lifetimeRequests: number;
  periodDays: number;
  now: Date;
}): UserActivityRow {
  const { user, periodRecords, creditsConsumed, lastActiveAt, lifetimeRequests, periodDays, now } = params;
  let verifiedCount = 0;
  let failedCount = 0;
  let unverifiableCount = 0;
  let verifiedAmountEtb = 0;
  const distinctDays = new Set<string>();

  for (const rec of periodRecords) {
    const createdAt = rec.createdAt instanceof Date ? rec.createdAt : new Date(rec.createdAt);
    distinctDays.add(formatEatDateStr(createdAt));
    const bucket = classifyVerificationOutcome(rec);
    if (bucket === 'VERIFIED') {
      verifiedCount += 1;
      verifiedAmountEtb += Number(rec.amount || 0);
    } else if (bucket === 'UNVERIFIABLE') {
      unverifiableCount += 1;
    } else {
      failedCount += 1;
    }
  }

  const totalRequests = verifiedCount + failedCount + unverifiableCount;
  const activeDays = distinctDays.size;
  const balance = resolveOrgBalance(user, now);
  const effectiveLastActive =
    lastActiveAt ??
    (periodRecords.length > 0
      ? periodRecords.reduce<Date | null>((latest, rec) => {
          const d = rec.createdAt instanceof Date ? rec.createdAt : new Date(rec.createdAt);
          return !latest || d > latest ? d : latest;
        }, null)
      : null);

  return {
    userId: user.id,
    fullName: user.fullName,
    role: user.role,
    phone: user.phone,
    telegramId: resolveTelegramString(user),
    branchId: user.branch?.id ?? user.branchId ?? null,
    branchName: user.branch?.name ?? '—',
    organizationId: user.organizationId,
    organizationName: user.organization?.name ?? '—',
    planCode: balance.planCode,
    totalRemainingCredits: balance.totalRemaining,
    planRemaining: balance.planRemaining,
    topupRemaining: balance.topupRemaining,
    totalRequests,
    verifiedCount,
    failedCount,
    unverifiableCount,
    successRatePct: computeSuccessRate(verifiedCount, totalRequests),
    verifiedAmountEtb: round2(verifiedAmountEtb),
    creditsConsumed,
    lastActiveAt: effectiveLastActive ? effectiveLastActive.toISOString() : null,
    daysSinceLastActive: computeDaysSince(effectiveLastActive, now),
    lifetimeRequests: Math.max(lifetimeRequests, totalRequests),
    activeDays,
    activityLevel: classifyActivityLevel(totalRequests, activeDays, periodDays),
    createdAt: (user.createdAt instanceof Date ? user.createdAt : new Date(user.createdAt)).toISOString(),
  };
}

function attributeCreditsToUsers(
  users: Array<{ id: string; telegramUserId?: any; telegramId?: any }>,
  ledgers: Array<{
    userId?: string | null;
    telegramUserId?: any;
    verificationRecordId?: string | null;
    delta?: number | null;
  }>,
  recordIdToCashierId: Map<string, string>
): Map<string, number> {
  const userIds = new Set(users.map((u) => u.id));
  const tgToUserId = new Map<string, string>();
  for (const u of users) {
    const tg = resolveTelegramString(u);
    if (tg) tgToUserId.set(tg, u.id);
  }

  const creditsByUser = new Map<string, number>();
  for (const entry of ledgers) {
    const amount = Math.max(0, -Number(entry.delta ?? 0));
    if (amount <= 0) continue;

    let targetUserId: string | undefined;
    if (entry.userId && userIds.has(entry.userId)) {
      targetUserId = entry.userId;
    } else if (entry.telegramUserId !== null && entry.telegramUserId !== undefined) {
      targetUserId = tgToUserId.get(String(entry.telegramUserId));
    } else if (entry.verificationRecordId) {
      targetUserId = recordIdToCashierId.get(entry.verificationRecordId);
    }

    if (targetUserId) {
      creditsByUser.set(targetUserId, (creditsByUser.get(targetUserId) ?? 0) + amount);
    }
  }

  return creditsByUser;
}

export async function getUsersActivityReport(
  query: ActivityQueryInput = {},
  deps: { db?: typeof prisma; now?: Date } = {}
): Promise<UsersActivityReportResult> {
  const db = deps.db ?? prisma;
  const now = deps.now ?? new Date();
  const win = resolveActivityWindow({
    range: query.range,
    startDate: query.startDate,
    endDate: query.endDate,
    now,
  });

  const inactivityRaw = String(query.inactivityFilter || 'all').toLowerCase();
  const inactivityFilter: InactivityFilter =
    inactivityRaw === 'never_used' || inactivityRaw === 'inactive_days' ? inactivityRaw : 'all';
  const inactiveDays = Math.max(1, Math.min(365, Number(query.inactiveDays) || 7));

  const levelRaw = String(query.activityLevel || 'ALL').toUpperCase();
  const activityLevel: ActivityLevel | 'ALL' =
    levelRaw === 'ACTIVE' || levelRaw === 'LOW' || levelRaw === 'INACTIVE' ? levelRaw : 'ALL';
  const q = String(query.q || '').trim().toLowerCase();

  const [users, periodRecords, lifetimeStats, deductionLedgers] = await Promise.all([
    db.user.findMany({
      include: {
        branch: { select: { id: true, name: true } },
        organization: {
          include: {
            subscription: true,
            creditPacks: {
              where: {
                status: 'ACTIVE',
                remainingCredits: { gt: 0 },
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
              },
              orderBy: [{ expiresAt: 'asc' }, { purchasedAt: 'asc' }],
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
    db.verificationRecord.findMany({
      where: {
        createdAt: { gte: win.windowStart, lte: win.windowEnd },
      },
      select: {
        id: true,
        cashierId: true,
        provider: true,
        status: true,
        resultCode: true,
        mismatchReason: true,
        amount: true,
        createdAt: true,
      },
    }),
    db.verificationRecord.groupBy({
      by: ['cashierId'],
      _max: { createdAt: true },
      _count: { _all: true },
    }),
    db.usageLedger.findMany({
      where: {
        entryType: 'DEDUCTION',
        createdAt: { gte: win.windowStart, lte: win.windowEnd },
      },
      select: {
        userId: true,
        telegramUserId: true,
        verificationRecordId: true,
        delta: true,
      },
    }),
  ]);

  const recordsByUser = new Map<string, any[]>();
  const recordIdToCashierId = new Map<string, string>();
  for (const rec of periodRecords) {
    if (!rec.cashierId) continue;
    recordIdToCashierId.set(rec.id, rec.cashierId);
    const arr = recordsByUser.get(rec.cashierId);
    if (arr) arr.push(rec);
    else recordsByUser.set(rec.cashierId, [rec]);
  }

  const lifetimeByUser = new Map<string, { lastActiveAt: Date | null; count: number }>();
  for (const grp of lifetimeStats) {
    if (!grp.cashierId) continue;
    const rawMax = grp._max?.createdAt ?? null;
    lifetimeByUser.set(grp.cashierId, {
      lastActiveAt: rawMax ? (rawMax instanceof Date ? rawMax : new Date(rawMax)) : null,
      count: Number(grp._count?._all ?? 0),
    });
  }

  const creditsByUser = attributeCreditsToUsers(users, deductionLedgers, recordIdToCashierId);

  const allRows: UserActivityRow[] = users.map((user: any) => {
    const lifetime = lifetimeByUser.get(user.id);
    return buildUserMetrics({
      user,
      periodRecords: recordsByUser.get(user.id) ?? [],
      creditsConsumed: creditsByUser.get(user.id) ?? 0,
      lastActiveAt: lifetime?.lastActiveAt ?? null,
      lifetimeRequests: lifetime?.count ?? 0,
      periodDays: win.periodDays,
      now,
    });
  });

  // Sort by Total requests desc by default; tie-break by verifiedCount desc, lastActiveAt desc, createdAt desc
  allRows.sort((a, b) => {
    if (b.totalRequests !== a.totalRequests) return b.totalRequests - a.totalRequests;
    if (b.verifiedCount !== a.verifiedCount) return b.verifiedCount - a.verifiedCount;
    const aLast = a.lastActiveAt ? Date.parse(a.lastActiveAt) : 0;
    const bLast = b.lastActiveAt ? Date.parse(b.lastActiveAt) : 0;
    if (bLast !== aLast) return bLast - aLast;
    return Date.parse(b.createdAt) - Date.parse(a.createdAt);
  });

  const filteredRows = allRows.filter((row) => {
    if (activityLevel !== 'ALL' && row.activityLevel !== activityLevel) {
      return false;
    }
    if (inactivityFilter === 'never_used' && row.lifetimeRequests > 0) {
      return false;
    }
    if (
      inactivityFilter === 'inactive_days' &&
      row.daysSinceLastActive !== null &&
      row.daysSinceLastActive < inactiveDays
    ) {
      return false;
    }
    if (q) {
      const hay = `${row.fullName} ${row.phone} ${row.telegramId ?? ''} ${row.branchName} ${row.organizationName} ${row.role}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return {
    window: {
      range: win.range,
      startDate: win.startDate,
      endDate: win.endDate,
      periodDays: win.periodDays,
      thresholds: win.thresholds,
    },
    filters: {
      inactivityFilter,
      inactiveDays,
      activityLevel,
      q: query.q ? String(query.q).trim() : '',
    },
    totals: sumActivityTotals(allRows),
    filteredTotals: sumActivityTotals(filteredRows),
    users: filteredRows,
  };
}

export async function getUserActivityDetail(
  userId: string,
  query: Pick<ActivityQueryInput, 'range' | 'startDate' | 'endDate'> = {},
  deps: { db?: typeof prisma; now?: Date } = {}
): Promise<UserActivityDetailResult | null> {
  const db = deps.db ?? prisma;
  const now = deps.now ?? new Date();
  const win = resolveActivityWindow({
    range: query.range,
    startDate: query.startDate,
    endDate: query.endDate,
    now,
  });

  const user = await db.user.findUnique({
    where: { id: userId },
    include: {
      branch: { select: { id: true, name: true } },
      organization: {
        include: {
          subscription: true,
          creditPacks: {
            where: {
              status: 'ACTIVE',
              remainingCredits: { gt: 0 },
              OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            },
            orderBy: [{ expiresAt: 'asc' }, { purchasedAt: 'asc' }],
          },
        },
      },
    },
  });

  if (!user) return null;

  const tgStr = resolveTelegramString(user);
  const ledgerOrFilters: any[] = [{ userId: user.id }];
  if (tgStr && /^-?\d+$/.test(tgStr)) {
    ledgerOrFilters.push({ telegramUserId: BigInt(tgStr) });
  }

  const [periodRecords, lifetimeAgg, deductionLedgers] = await Promise.all([
    db.verificationRecord.findMany({
      where: {
        cashierId: user.id,
        createdAt: { gte: win.windowStart, lte: win.windowEnd },
      },
      select: {
        id: true,
        provider: true,
        txnReference: true,
        amount: true,
        expectedAmount: true,
        payerName: true,
        receivingAccount: true,
        status: true,
        resultCode: true,
        mismatchReason: true,
        createdAt: true,
        verifiedAt: true,
      },
      orderBy: { createdAt: 'desc' },
    }),
    db.verificationRecord.aggregate({
      where: { cashierId: user.id },
      _max: { createdAt: true },
      _count: { _all: true },
    }),
    db.usageLedger.findMany({
      where: {
        entryType: 'DEDUCTION',
        createdAt: { gte: win.windowStart, lte: win.windowEnd },
        OR: ledgerOrFilters,
      },
      select: {
        delta: true,
        createdAt: true,
      },
    }),
  ]);

  // Daily breakdown initialized for every calendar day in range
  const dailyMap = new Map<string, DailyActivityPoint>();
  for (const dateStr of win.days) {
    dailyMap.set(dateStr, {
      date: dateStr,
      label: formatDayShortLabel(dateStr),
      totalRequests: 0,
      verifiedCount: 0,
      failedCount: 0,
      unverifiableCount: 0,
      verifiedAmountEtb: 0,
      creditsConsumed: 0,
    });
  }

  // Provider breakdown initialized with the 6 required providers
  const coreSet = new Set<string>(CORE_PROVIDER_ORDER);
  const providerMap = new Map<
    string,
    {
      provider: string;
      label: string;
      totalRequests: number;
      verifiedCount: number;
      failedCount: number;
      unverifiableCount: number;
      verifiedAmountEtb: number;
    }
  >();

  for (const code of CORE_PROVIDER_ORDER) {
    providerMap.set(code, {
      provider: code,
      label: PROVIDER_LABELS[code] ?? code,
      totalRequests: 0,
      verifiedCount: 0,
      failedCount: 0,
      unverifiableCount: 0,
      verifiedAmountEtb: 0,
    });
  }

  for (const rec of periodRecords) {
    const createdAt = rec.createdAt instanceof Date ? rec.createdAt : new Date(rec.createdAt);
    const dayStr = formatEatDateStr(createdAt);
    const bucket = classifyVerificationOutcome(rec);
    const amt = Number(rec.amount || 0);

    const dayPoint = dailyMap.get(dayStr);
    if (dayPoint) {
      dayPoint.totalRequests += 1;
      if (bucket === 'VERIFIED') {
        dayPoint.verifiedCount += 1;
        dayPoint.verifiedAmountEtb = round2(dayPoint.verifiedAmountEtb + amt);
      } else if (bucket === 'UNVERIFIABLE') {
        dayPoint.unverifiableCount += 1;
      } else {
        dayPoint.failedCount += 1;
      }
    }

    const providerKey = coreSet.has(rec.provider) ? rec.provider : 'OTHER';
    let pItem = providerMap.get(providerKey);
    if (!pItem) {
      pItem = {
        provider: 'OTHER',
        label: PROVIDER_LABELS.OTHER,
        totalRequests: 0,
        verifiedCount: 0,
        failedCount: 0,
        unverifiableCount: 0,
        verifiedAmountEtb: 0,
      };
      providerMap.set('OTHER', pItem);
    }
    pItem.totalRequests += 1;
    if (bucket === 'VERIFIED') {
      pItem.verifiedCount += 1;
      pItem.verifiedAmountEtb = round2(pItem.verifiedAmountEtb + amt);
    } else if (bucket === 'UNVERIFIABLE') {
      pItem.unverifiableCount += 1;
    } else {
      pItem.failedCount += 1;
    }
  }

  let creditsConsumed = 0;
  for (const ledger of deductionLedgers) {
    const used = Math.max(0, -Number(ledger.delta ?? 0));
    creditsConsumed += used;
    const createdAt = ledger.createdAt instanceof Date ? ledger.createdAt : new Date(ledger.createdAt);
    const dayPoint = dailyMap.get(formatEatDateStr(createdAt));
    if (dayPoint) {
      dayPoint.creditsConsumed += used;
    }
  }

  const rawMax = lifetimeAgg?._max?.createdAt ?? null;
  const lastActiveAt = rawMax ? (rawMax instanceof Date ? rawMax : new Date(rawMax)) : null;
  const lifetimeRequests = Number(lifetimeAgg?._count?._all ?? 0);

  const userSummary = buildUserMetrics({
    user,
    periodRecords,
    creditsConsumed,
    lastActiveAt,
    lifetimeRequests,
    periodDays: win.periodDays,
    now,
  });

  const providerBreakdown: ProviderBreakdownItem[] = Array.from(providerMap.values()).map((p) => ({
    ...p,
    verifiedAmountEtb: round2(p.verifiedAmountEtb),
    successRatePct: computeSuccessRate(p.verifiedCount, p.totalRequests),
  }));

  const recentVerifications: RecentVerificationItem[] = periodRecords.slice(0, 50).map((rec: any) => ({
    id: rec.id,
    provider: rec.provider,
    providerLabel: PROVIDER_LABELS[rec.provider] ?? rec.provider,
    txnReference: rec.txnReference,
    amount: Number(rec.amount || 0),
    expectedAmount: rec.expectedAmount !== null && rec.expectedAmount !== undefined ? Number(rec.expectedAmount) : null,
    payerName: rec.payerName ?? null,
    receivingAccount: rec.receivingAccount ?? null,
    status: rec.status,
    outcomeBucket: classifyVerificationOutcome(rec),
    resultCode: rec.resultCode ?? null,
    mismatchReason: rec.mismatchReason ?? null,
    createdAt: (rec.createdAt instanceof Date ? rec.createdAt : new Date(rec.createdAt)).toISOString(),
    verifiedAt: rec.verifiedAt
      ? (rec.verifiedAt instanceof Date ? rec.verifiedAt : new Date(rec.verifiedAt)).toISOString()
      : null,
  }));

  return {
    window: {
      range: win.range,
      startDate: win.startDate,
      endDate: win.endDate,
      periodDays: win.periodDays,
      thresholds: win.thresholds,
    },
    user: userSummary,
    balance: resolveOrgBalance(user, now),
    dailySeries: win.days.map((d) => dailyMap.get(d)!),
    providerBreakdown,
    recentVerifications,
  };
}
