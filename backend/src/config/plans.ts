/**
 * plans.ts — Server-side configuration for plans, top-up packs, rollover, expiry, and billing.
 *
 * IMPORTANT (Price Visibility):
 *  - Never expose per-verification unit cost or internal cost estimates to clients, Mini App, or bot messages.
 *  - Public plan/pack serializers ONLY emit price (ETB) + number of verifications.
 */

export type PlanCode = 'FREE' | 'BASIC' | 'BUSINESS';
export type BillingCycleMonths = 1 | 3 | 12;
export type TopupPackCode = 'PACK_250' | 'PACK_500' | 'PACK_1000';

export interface PlanDefinition {
  code: PlanCode;
  name: string;
  nameAm: string;
  tierRank: number;
  monthlyLimit: number;
  maxBranches: number | null;
  pricesEtb: Partial<Record<BillingCycleMonths, number>>;
  rolloverAllowed: boolean;
}

export interface TopupPackDefinition {
  code: TopupPackCode;
  name: string;
  nameAm: string;
  priceEtb: number;
  verifications: number;
}

function intEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function floatEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function isSubscriptionRolloverEnabled(): boolean {
  return String(process.env.ALLOW_SUBSCRIPTION_ROLLOVER || 'false').trim().toLowerCase() === 'true';
}

export function getTopupExpiryMonths(): 6 | 12 {
  const raw = intEnv('TOPUP_EXPIRY_MONTHS', 6);
  return raw === 12 ? 12 : 6;
}

/**
 * Server-only internal cost config (NEVER sent to any client, Mini App, or bot message).
 */
export function getInternalServerCosts() {
  return {
    payproofCostEtb: floatEnv('INTERNAL_PAYPROOF_COST_ETB', 0),
    cbeCostEtb: floatEnv('INTERNAL_CBE_COST_ETB', 0),
    infraOverheadEtb: floatEnv('INTERNAL_INFRA_COST_ETB', 0),
  };
}

export function getPlansConfig(): Record<PlanCode, PlanDefinition> {
  const resolveMaxBranches = (envKey: string, fallback: number): number | null => {
    const val = intEnv(envKey, fallback);
    return val > 0 ? val : null;
  };
  return {
    FREE: {
      code: 'FREE',
      name: 'Free',
      nameAm: 'ነፃ',
      tierRank: 0,
      monthlyLimit: intEnv('PLAN_FREE_LIMIT', 15),
      maxBranches: resolveMaxBranches('PLAN_FREE_MAX_BRANCHES', 2),
      pricesEtb: { 1: 0 },
      rolloverAllowed: false, // Free tier never rolls over
    },
    BASIC: {
      code: 'BASIC',
      name: 'Basic',
      nameAm: 'መሰረታዊ',
      tierRank: 1,
      monthlyLimit: intEnv('PLAN_BASIC_LIMIT', 400),
      maxBranches: resolveMaxBranches('PLAN_BASIC_MAX_BRANCHES', 5),
      pricesEtb: {
        1: intEnv('PLAN_BASIC_PRICE_1M', 250),
        3: intEnv('PLAN_BASIC_PRICE_3M', 675),
        12: intEnv('PLAN_BASIC_PRICE_12M', 2400),
      },
      rolloverAllowed: isSubscriptionRolloverEnabled(),
    },
    BUSINESS: {
      code: 'BUSINESS',
      name: 'Business',
      nameAm: 'ቢዝነስ',
      tierRank: 2,
      monthlyLimit: intEnv('PLAN_BUSINESS_LIMIT', 1000),
      maxBranches: resolveMaxBranches('PLAN_BUSINESS_MAX_BRANCHES', 50),
      pricesEtb: {
        1: intEnv('PLAN_BUSINESS_PRICE_1M', 500),
        3: intEnv('PLAN_BUSINESS_PRICE_3M', 1350),
        12: intEnv('PLAN_BUSINESS_PRICE_12M', 4800),
      },
      rolloverAllowed: isSubscriptionRolloverEnabled(),
    },
  };
}

export function getTopupPacksConfig(): Record<TopupPackCode, TopupPackDefinition> {
  const minPrice = Math.max(250, intEnv('TOPUP_MIN_PRICE_ETB', 250));
  return {
    PACK_250: {
      code: 'PACK_250',
      name: 'Starter Top-Up',
      nameAm: 'መደበኛ ፓኬጅ',
      priceEtb: Math.max(minPrice, intEnv('TOPUP_250_PRICE_ETB', 250)),
      verifications: intEnv('TOPUP_250_VERIFICATIONS', 330),
    },
    PACK_500: {
      code: 'PACK_500',
      name: 'Growth Top-Up',
      nameAm: 'መካከለኛ ፓኬጅ',
      priceEtb: Math.max(minPrice, intEnv('TOPUP_500_PRICE_ETB', 500)),
      verifications: intEnv('TOPUP_500_VERIFICATIONS', 700),
    },
    PACK_1000: {
      code: 'PACK_1000',
      name: 'Pro Top-Up',
      nameAm: 'ፕሮ ፓኬጅ',
      priceEtb: Math.max(minPrice, intEnv('TOPUP_1000_PRICE_ETB', 1000)),
      verifications: intEnv('TOPUP_1000_VERIFICATIONS', 1450),
    },
  };
}

export function getPlanDefinition(code: string): PlanDefinition | null {
  const upper = String(code || '').trim().toUpperCase() as PlanCode;
  return getPlansConfig()[upper] ?? null;
}

export function getTopupPackDefinition(code: string): TopupPackDefinition | null {
  const upper = String(code || '').trim().toUpperCase() as TopupPackCode;
  return getTopupPacksConfig()[upper] ?? null;
}

export function getPlanPriceEtb(code: PlanCode, cycleMonths: BillingCycleMonths): number | null {
  const plan = getPlansConfig()[code];
  if (!plan) return null;
  const price = plan.pricesEtb[cycleMonths];
  return typeof price === 'number' ? price : null;
}

export interface PlatformBillingAccount {
  provider: 'CBE';
  accountNumber: string;
  accountHolderName: string;
}

export function getPlatformBillingAccounts(): PlatformBillingAccount[] {
  const accounts: PlatformBillingAccount[] = [];
  const cbeAcc = (process.env.BILLING_CBE_ACCOUNT ?? '1000299949374').trim();
  const cbeHolder = (process.env.BILLING_CBE_HOLDER ?? 'Bereket Terefe').trim();
  if (cbeAcc) {
    accounts.push({ provider: 'CBE', accountNumber: cbeAcc, accountHolderName: cbeHolder });
  }

  return accounts;
}

/**
 * Public catalog serializer — strictly omits per-verification prices and internal costs.
 */
export function getPublicCatalog() {
  const plans = Object.values(getPlansConfig()).map((p) => ({
    code: p.code,
    name: p.name,
    nameAm: p.nameAm,
    monthlyVerifications: p.monthlyLimit,
    options: ([1, 3, 12] as BillingCycleMonths[])
      .filter((c) => typeof p.pricesEtb[c] === 'number')
      .map((c) => ({
        billingCycleMonths: c,
        priceEtb: p.pricesEtb[c]!,
        verificationsPerMonth: p.monthlyLimit,
      })),
  }));

  const expiryMonths = getTopupExpiryMonths();
  const packs = Object.values(getTopupPacksConfig()).map((pk) => ({
    code: pk.code,
    name: pk.name,
    nameAm: pk.nameAm,
    priceEtb: pk.priceEtb,
    verifications: pk.verifications,
    expiryMonths,
  }));

  return {
    plans,
    packs,
    expiryMonths,
    rolloverEnabled: isSubscriptionRolloverEnabled(),
    paymentAccounts: getPlatformBillingAccounts(),
  };
}

/**
 * Compute next calendar month reset timestamp in Ethiopia timezone (Africa/Addis_Ababa, UTC+3).
 */
export function getNextCalendarMonthResetEat(from: Date = new Date()): Date {
  const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;
  const eatNow = new Date(from.getTime() + EAT_OFFSET_MS);
  const nextMonthStartUtcMs = Date.UTC(eatNow.getUTCFullYear(), eatNow.getUTCMonth() + 1, 1, 0, 0, 0, 0) - EAT_OFFSET_MS;
  return new Date(nextMonthStartUtcMs);
}

export function getCalendarMonthStartEat(from: Date = new Date()): Date {
  const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;
  const eatNow = new Date(from.getTime() + EAT_OFFSET_MS);
  const monthStartUtcMs = Date.UTC(eatNow.getUTCFullYear(), eatNow.getUTCMonth(), 1, 0, 0, 0, 0) - EAT_OFFSET_MS;
  return new Date(monthStartUtcMs);
}

export function addMonths(date: Date, months: number): Date {
  const d = new Date(date.getTime());
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

export function getPaymentMaxAgeHours(): number {
  const raw = process.env.PAYMENT_MAX_AGE_HOURS;
  if (raw === undefined || raw.trim() === '') return 0; // Default: no age limit
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function getMaxFailedPaymentAttemptsPerHour(): number {
  const parsed = Number(process.env.PAYMENT_MAX_FAILED_ATTEMPTS_PER_HOUR);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 5;
}

export function getFailedPaymentAttemptWindowMinutes(): number {
  const parsed = Number(process.env.PAYMENT_FAILED_ATTEMPT_WINDOW_MINUTES);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 15;
}

export function getPendingPaymentMaxRetries(): number {
  const parsed = Number(process.env.PAYMENT_PENDING_MAX_RETRIES);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 3;
}

export function getPendingPaymentRetryDelayMs(): number {
  const parsed = Number(process.env.PAYMENT_PENDING_RETRY_MS);
  return Number.isFinite(parsed) && parsed >= 1000 ? parsed : 120_000;
}
