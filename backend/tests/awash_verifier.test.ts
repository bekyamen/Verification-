import '../src/polyfills';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { describe, it, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/utils/prisma';
import { dissectPayload } from '../src/services/linkDissector';
import { parseReceiptLink } from '../src/services/receiptLink';
import {
  fetchAndParseAwashReceipt,
  parseAwashReceiptHtml,
  validateAwashReceiptUrl,
} from '../src/services/verifyAwash';
import {
  AwashVerifier,
  awashMaskedAccountMatches,
  awashNamesMatch,
} from '../src/services/awashVerifier';
import { processVerification } from '../src/services/verification.service';
import { runImageVerification } from '../src/services/imageVerify.service';
import { parseRawText, terminateOcrWorkers } from '../src/services/receiptParser.service';
import { verifierRegistry } from '../src/services/verificationEngine';
import { formatVerificationResult } from '../src/telegram/formatter';
import { accountsCache } from '../src/utils/verifyCache';
import { getCalendarMonthStartEat, getNextCalendarMonthResetEat } from '../src/config/plans';

const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const VALID_HTML = fs.readFileSync(path.join(FIXTURES_DIR, 'awash_valid_receipt.html'), 'utf8');
const MALFORMED_HTML = fs.readFileSync(path.join(FIXTURES_DIR, 'awash_malformed_receipt.html'), 'utf8');
const XSS_HTML = fs.readFileSync(path.join(FIXTURES_DIR, 'awash_xss_receipt.html'), 'utf8');

function createAwashInMemoryDb() {
  const state = {
    branches: new Map<string, any>(),
    subscriptions: new Map<string, any>(),
    creditPacks: new Map<string, any>(),
    usageLedger: [] as any[],
    verificationRecords: new Map<string, any>(),
    dailyReports: new Map<string, any>(),
    claimsById: new Map<string, any>(),
    auditLogs: [] as any[],
    freeTierClaims: new Map<string, any>(),
    users: new Map<string, any>(),
    seq: 1,
  };
  let txChain: Promise<any> = Promise.resolve();
  const nextId = (prefix: string) => `${prefix}_${state.seq++}`;

  const txClient: any = {
    branch: {
      findUnique: async ({ where }: any) => state.branches.get(where.id) ?? null,
    },
    subscription: {
      findUnique: async ({ where }: any) => state.subscriptions.get(where.organizationId) ?? null,
      create: async ({ data }: any) => {
        const rec = { id: nextId('sub'), createdAt: new Date(), updatedAt: new Date(), ...data };
        state.subscriptions.set(rec.organizationId, rec);
        return { ...rec };
      },
      update: async ({ where, data }: any) => {
        const cur = state.subscriptions.get(where.organizationId);
        const next = { ...cur };
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === 'object' && 'increment' in (v as any)) {
            next[k] = (next[k] ?? 0) + (v as any).increment;
          } else {
            next[k] = v;
          }
        }
        state.subscriptions.set(where.organizationId, next);
        return { ...next };
      },
    },
    creditPack: {
      findMany: async () => [],
      updateMany: async () => ({ count: 0 }),
    },
    usageLedger: {
      findUnique: async ({ where }: any) => {
        if (where.id) return state.usageLedger.find((l) => l.id === where.id) ?? null;
        return null;
      },
      create: async ({ data }: any) => {
        const rec = { id: nextId('led'), createdAt: new Date(), ...data };
        state.usageLedger.push(rec);
        return { ...rec };
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (let i = 0; i < state.usageLedger.length; i++) {
          if (where.id && state.usageLedger[i].id !== where.id) continue;
          if (where.entryType && state.usageLedger[i].entryType !== where.entryType) continue;
          state.usageLedger[i] = { ...state.usageLedger[i], ...data };
          count++;
        }
        return { count };
      },
    },
    freeTierClaim: {
      findUnique: async () => null,
      create: async ({ data }: any) => data,
    },
    user: {
      findFirst: async () => null,
      update: async ({ where, data }: any) => ({ id: where.id, ...data }),
    },
    verificationRecord: {
      findUnique: async ({ where }: any) => {
        const k = where.branchId_provider_txnReference;
        if (!k) return null;
        return state.verificationRecords.get(`${k.branchId}:${k.provider}:${k.txnReference}`) ?? null;
      },
      findFirst: async () => null,
      upsert: async ({ where, update, create }: any) => {
        const k = where.branchId_provider_txnReference;
        const mapKey = `${k.branchId}:${k.provider}:${k.txnReference}`;
        const cur = state.verificationRecords.get(mapKey);
        const rec = cur ? { ...cur, ...update } : { id: nextId('ver'), createdAt: new Date(), ...create };
        state.verificationRecords.set(mapKey, rec);
        return { ...rec };
      },
    },
    dailyReport: {
      upsert: async ({ where, create, update }: any) => {
        const k = `${where.branchId_reportDate.branchId}:${where.branchId_reportDate.reportDate.toISOString()}`;
        const cur = state.dailyReports.get(k);
        if (!cur) {
          const rec = { id: nextId('rep'), ...create };
          state.dailyReports.set(k, rec);
          return rec;
        }
        const next = { ...cur };
        for (const [f, v] of Object.entries(update)) {
          if (v && typeof v === 'object' && 'increment' in (v as any)) {
            next[f] = Number(next[f] ?? 0) + Number((v as any).increment);
          }
        }
        state.dailyReports.set(k, next);
        return next;
      },
    },
    providerReceiptClaim: {
      findUnique: async ({ where }: any) => {
        for (const c of state.claimsById.values()) {
          if (where.tokenHash && c.tokenHash === where.tokenHash) return { ...c };
          if (
            where.provider_transactionId &&
            c.provider === where.provider_transactionId.provider &&
            c.transactionId === where.provider_transactionId.transactionId
          ) {
            return { ...c };
          }
        }
        return null;
      },
      findFirst: async ({ where }: any) => {
        for (const c of state.claimsById.values()) {
          if (where.OR) {
            const matched = where.OR.some((cond: any) => {
              if (cond.tokenHash && c.tokenHash === cond.tokenHash) return true;
              if (cond.provider && cond.transactionId && c.provider === cond.provider && c.transactionId === cond.transactionId) {
                return true;
              }
              return false;
            });
            if (matched) return { ...c };
          }
        }
        return null;
      },
      create: async ({ data }: any) => {
        for (const c of state.claimsById.values()) {
          if (c.tokenHash === data.tokenHash || (c.provider === data.provider && c.transactionId === data.transactionId)) {
            const err: any = new Error('Unique constraint failed');
            err.code = 'P2002';
            throw err;
          }
        }
        const rec = {
          id: nextId('claim'),
          flaggedDuplicateAttempts: 0,
          createdAt: new Date(),
          ...data,
        };
        state.claimsById.set(rec.id, rec);
        return { ...rec };
      },
      update: async ({ where, data }: any) => {
        const cur = state.claimsById.get(where.id);
        if (!cur) throw new Error('Claim not found');
        const next = { ...cur };
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === 'object' && 'increment' in (v as any)) {
            next[k] = (next[k] ?? 0) + (v as any).increment;
          } else {
            next[k] = v;
          }
        }
        state.claimsById.set(where.id, next);
        return { ...next };
      },
    },
    auditLog: {
      create: async ({ data }: any) => {
        const rec = { id: nextId('audit'), createdAt: new Date(), ...data };
        state.auditLogs.push(rec);
        return rec;
      },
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

describe('Awash Bank Receipt Verification', () => {
  const saved: Record<string, any> = {};
  let db: ReturnType<typeof createAwashInMemoryDb>;
  const validUrl = 'https://awashpay.awashbank.com:8225/-2KG6ZBSP3M-5J17WH';
  const validNow = new Date('2026-12-02T19:00:00+03:00'); // 45 mins after fixture 18:15:30 UTC+3

  beforeEach(() => {
    db = createAwashInMemoryDb();
    saved.transaction = prisma.$transaction;
    saved.branch = prisma.branch;
    saved.subscription = prisma.subscription;
    saved.creditPack = prisma.creditPack;
    saved.usageLedger = prisma.usageLedger;
    saved.verificationRecord = prisma.verificationRecord;
    saved.dailyReport = prisma.dailyReport;
    saved.providerReceiptClaim = (prisma as any).providerReceiptClaim;
    saved.auditLog = prisma.auditLog;
    saved.freeTierClaim = prisma.freeTierClaim;
    saved.user = prisma.user;
    saved.awashVerifier = verifierRegistry.AWASH;

    (prisma as any).$transaction = db.runTx;
    (prisma as any).branch = db.txClient.branch;
    (prisma as any).subscription = db.txClient.subscription;
    (prisma as any).creditPack = db.txClient.creditPack;
    (prisma as any).usageLedger = db.txClient.usageLedger;
    (prisma as any).verificationRecord = db.txClient.verificationRecord;
    (prisma as any).dailyReport = db.txClient.dailyReport;
    (prisma as any).providerReceiptClaim = db.txClient.providerReceiptClaim;
    (prisma as any).auditLog = db.txClient.auditLog;
    (prisma as any).freeTierClaim = db.txClient.freeTierClaim;
    (prisma as any).user = db.txClient.user;

    const now = new Date('2026-12-02T10:00:00Z');
    db.state.branches.set('br-awash-1', {
      id: 'br-awash-1',
      organizationId: 'org-awash-1',
      organization: {
        id: 'org-awash-1',
        name: 'Addis Electronics',
        bankSettlementAccounts: [
          {
            id: 'acc-awash-1',
            bankName: 'AWASH',
            accountNumber: '01320123456500', // 14 chars matching 01320******500
            accountHolderName: 'Mekonnen Dawit', // reversed order to test order-insensitive matching
            isActive: true,
          },
        ],
      },
    });
    db.state.branches.set('br-awash-2', {
      id: 'br-awash-2',
      organizationId: 'org-awash-2',
      organization: {
        id: 'org-awash-2',
        name: 'Other Merchant',
        bankSettlementAccounts: [
          {
            id: 'acc-awash-2',
            bankName: 'AWASH',
            accountNumber: '01320123456500',
            accountHolderName: 'Dawit Mekonnen',
            isActive: true,
          },
        ],
      },
    });
    db.state.subscriptions.set('org-awash-1', {
      id: 'sub-1',
      organizationId: 'org-awash-1',
      planCode: 'FREE',
      billingCycleMonths: 1,
      status: 'ACTIVE',
      monthlyAllowance: 15,
      usedInPeriod: 0,
      carriedOver: 0,
      periodStart: getCalendarMonthStartEat(now),
      periodEnd: getNextCalendarMonthResetEat(now),
      monthlyResetAt: getNextCalendarMonthResetEat(now),
    });
    db.state.subscriptions.set('org-awash-2', {
      id: 'sub-2',
      organizationId: 'org-awash-2',
      planCode: 'FREE',
      billingCycleMonths: 1,
      status: 'ACTIVE',
      monthlyAllowance: 15,
      usedInPeriod: 0,
      carriedOver: 0,
      periodStart: getCalendarMonthStartEat(now),
      periodEnd: getNextCalendarMonthResetEat(now),
      monthlyResetAt: getNextCalendarMonthResetEat(now),
    });
    accountsCache.delete('branch:br-awash-1');
    accountsCache.delete('branch:br-awash-2');
    delete process.env.AWASH_RECEIPT_MAX_AGE_HOURS;
  });

  afterEach(() => {
    (prisma as any).$transaction = saved.transaction;
    (prisma as any).branch = saved.branch;
    (prisma as any).subscription = saved.subscription;
    (prisma as any).creditPack = saved.creditPack;
    (prisma as any).usageLedger = saved.usageLedger;
    (prisma as any).verificationRecord = saved.verificationRecord;
    (prisma as any).dailyReport = saved.dailyReport;
    (prisma as any).providerReceiptClaim = saved.providerReceiptClaim;
    (prisma as any).auditLog = saved.auditLog;
    (prisma as any).freeTierClaim = saved.freeTierClaim;
    (prisma as any).user = saved.user;
    verifierRegistry.AWASH = saved.awashVerifier;
    accountsCache.delete('branch:br-awash-1');
    accountsCache.delete('branch:br-awash-2');
  });

  it('parses every required field from Transaction/Payment Information only, ignoring Company/Customer tables', () => {
    const parsed = parseAwashReceiptHtml(VALID_HTML);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;

    assert.equal(parsed.data.transactionId, '260811134936338');
    assert.equal(parsed.data.amount, 100000);
    assert.equal(parsed.data.charge, '50.00 ETB');
    assert.equal(parsed.data.vat, '7.50 ETB');
    assert.equal(parsed.data.edrrfContribution, '10.00 ETB');
    assert.equal(parsed.data.transactionType, 'Send To Bank');
    assert.equal(parsed.data.senderAccount, '01347******4600/BANK');
    assert.equal(parsed.data.senderName, 'Hanna Tesfaye');
    assert.equal(parsed.data.receiverAccount, '01320******500');
    assert.equal(parsed.data.receiverName, 'Dawit, Mekonnen.');
    assert.equal(parsed.data.reason, 'Invoice settlement');
    // 2026-12-02 18:15:30 EAT (UTC+3) === 2026-12-02T15:15:30.000Z
    assert.equal(parsed.data.transactionDate.toISOString(), '2026-12-02T15:15:30.000Z');
  });

  it('autodetects AWASH from standalone or embedded URLs and rejects lookalikes/wrong ports/queries without network calls', async () => {
    const direct = dissectPayload(validUrl);
    assert.equal(direct.provider, 'AWASH');
    assert.equal(direct.txnReference, '-2KG6ZBSP3M-5J17WH');
    assert.equal(direct.receiptUrl, validUrl);

    const embedded = dissectPayload(`Customer transferred 100,000 ETB: ${validUrl} please confirm`);
    assert.equal(embedded.provider, 'AWASH');
    assert.equal(embedded.txnReference, '-2KG6ZBSP3M-5J17WH');
    assert.equal(embedded.receiptUrl, validUrl);

    const badUrls = [
      'https://awashpay.awashbank.com.evil.com:8225/-2KG6ZBSP3M-5J17WH',
      'http://awashpay.awashbank.com:8225/-2KG6ZBSP3M-5J17WH',
      'https://awashpay.awashbank.com:443/-2KG6ZBSP3M-5J17WH',
      'https://awashpay.awashbank.com/-2KG6ZBSP3M-5J17WH',
      'https://awashpay.awashbank.com:8225/-2KG6ZBSP3M-5J17WH?foo=bar',
      'https://user:pass@awashpay.awashbank.com:8225/-2KG6ZBSP3M-5J17WH',
    ];

    let networkCalled = false;
    for (const bad of badUrls) {
      assert.equal(validateAwashReceiptUrl(bad).ok, false, `Should reject ${bad}`);
      assert.equal(parseReceiptLink(bad), null, `parseReceiptLink should reject ${bad}`);
      const fetchRes = await fetchAndParseAwashReceipt(bad, {
        httpGet: async () => {
          networkCalled = true;
          return { status: 200, data: VALID_HTML };
        },
      });
      assert.equal(fetchRes.ok, false);
      if (!fetchRes.ok) {
        assert.equal(fetchRes.kind, 'INVALID_URL');
        assert.equal(fetchRes.attempts, 0);
      }
    }
    assert.equal(networkCalled, false);

    // Redirect (HTTP 302) must fail cleanly and never follow
    const redir = await fetchAndParseAwashReceipt(validUrl, {
      httpGet: async (_u, cfg) => {
        assert.equal(cfg.maxRedirects, 0);
        assert.equal(cfg.timeout, 10_000);
        assert.equal(cfg.maxContentLength, 1024 * 1024);
        assert.equal((cfg.httpsAgent as any).options.rejectUnauthorized, true);
        return { status: 302, data: '' };
      },
    });
    assert.equal(redir.ok, false);
    if (!redir.ok) assert.equal(redir.kind, 'PROVIDER_ERROR');
  });

  it('validates masked receiver patterns and order-insensitive punctuation-stripped names accurately', () => {
    assert.equal(awashMaskedAccountMatches('01320******500', '01320123456500'), true);
    assert.equal(awashMaskedAccountMatches('01320******500', '0132012345500'), false); // wrong length
    assert.equal(awashMaskedAccountMatches('01329******500', '01320123456500'), false); // wrong prefix
    assert.equal(awashMaskedAccountMatches('01320******999', '01320123456500'), false); // wrong suffix

    assert.equal(awashNamesMatch('Dawit, Mekonnen.', 'Mekonnen Dawit'), true);
    assert.equal(awashNamesMatch('DAWIT MEKONNEN TESFAYE', 'Mekonnen Dawit'), true);
    assert.equal(awashNamesMatch('Dawit Abebe', 'Mekonnen Dawit'), false);
  });

  it('verifies valid receipt, blocks duplicate transaction ID & reused token, and prevents storing raw HTML/URL', async () => {
    verifierRegistry.AWASH = new AwashVerifier({
      now: validNow,
      httpGet: async () => ({ status: 200, data: VALID_HTML }),
    });

    const parsed = dissectPayload(validUrl);
    const res1 = await processVerification({
      branchId: 'br-awash-1',
      cashierId: 'cashier-1',
      organizationId: 'org-awash-1',
      provider: 'AWASH',
      txnReference: parsed.txnReference,
      receiptUrl: parsed.receiptUrl,
      tokenHash: parsed.tokenHash,
      expectedAmount: 95000, // paid 100,000 >= 95,000 -> VERIFIED!
    });

    assert.equal(res1.status, 200);
    assert.equal(res1.result.status, 'VERIFIED');
    assert.equal(res1.result.txnReference, '260811134936338');
    assert.equal(Number(res1.result.amount), 100000);
    assert.equal(db.state.subscriptions.get('org-awash-1')?.usedInPeriod, 1);

    // Must NEVER store raw HTML or full Awash URL/token in DB
    const storedRecord = Array.from(db.state.verificationRecords.values())[0];
    assert.equal(storedRecord.receiptUrl, null);
    assert.equal(storedRecord.rawScannedText, null);
    assert.ok(storedRecord.tokenHash);

    // Second user submitting the SAME link (same tokenHash) -> DUPLICATE flagged, 1 credit deducted
    const resDupToken = await processVerification({
      branchId: 'br-awash-2',
      cashierId: 'cashier-2',
      organizationId: 'org-awash-2',
      provider: 'AWASH',
      txnReference: parsed.txnReference,
      receiptUrl: parsed.receiptUrl,
      tokenHash: parsed.tokenHash,
    });
    assert.equal(resDupToken.status, 409);
    assert.equal(resDupToken.result.status, 'FLAGGED_DUPLICATE');
    assert.equal(resDupToken.result.awashResult, 'DUPLICATE');
    assert.equal(db.state.subscriptions.get('org-awash-2')?.usedInPeriod, 1);

    // Different link token returning the SAME Transaction ID -> DUPLICATE caught by (AWASH, transactionId)
    const otherLink = 'https://awashpay.awashbank.com:8225/-OTHERTOKEN1234';
    const parsed2 = dissectPayload(otherLink);
    const resDupTxnId = await processVerification({
      branchId: 'br-awash-2',
      cashierId: 'cashier-2',
      organizationId: 'org-awash-2',
      provider: 'AWASH',
      txnReference: parsed2.txnReference,
      receiptUrl: parsed2.receiptUrl,
      tokenHash: parsed2.tokenHash,
    });
    assert.equal(resDupTxnId.status, 409);
    assert.equal(resDupTxnId.result.awashResult, 'DUPLICATE');
    assert.equal(db.state.subscriptions.get('org-awash-2')?.usedInPeriod, 2);
    assert.ok(db.state.auditLogs.some((a) => a.action === 'AWASH_DUPLICATE_RECEIPT_FLAGGED'));
  });

  it('handles wrong receiver pattern, wrong name (NEEDS_REVIEW without credit loss), underpaid shortfall, old date, and future date', async () => {
    // 1. Wrong receiver pattern -> MISMATCH (deducts credit)
    db.state.branches.get('br-awash-1').organization.bankSettlementAccounts[0].accountNumber = '01329999999999';
    accountsCache.delete('branch:br-awash-1');
    verifierRegistry.AWASH = new AwashVerifier({
      now: validNow,
      httpGet: async () => ({ status: 200, data: VALID_HTML }),
    });
    const wrongAcc = await processVerification({
      branchId: 'br-awash-1',
      cashierId: 'c1',
      organizationId: 'org-awash-1',
      provider: 'AWASH',
      txnReference: '-TOKENWRONGACC1',
      receiptUrl: 'https://awashpay.awashbank.com:8225/-TOKENWRONGACC1',
    });
    assert.equal(wrongAcc.status, 422);
    assert.equal(wrongAcc.result.awashResult, 'MISMATCH');
    assert.equal(wrongAcc.result.mismatchReason, 'RECEIVER_ACCOUNT_MISMATCH');
    assert.equal(db.state.subscriptions.get('org-awash-1')?.usedInPeriod, 1);

    // 2. Right account pattern, wrong receiver name -> NEEDS_REVIEW (does NOT deduct credit!)
    db.state.branches.get('br-awash-1').organization.bankSettlementAccounts[0].accountNumber = '01320123456500';
    db.state.branches.get('br-awash-1').organization.bankSettlementAccounts[0].accountHolderName = 'Completely Different';
    accountsCache.delete('branch:br-awash-1');
    const reviewRes = await processVerification({
      branchId: 'br-awash-1',
      cashierId: 'c1',
      organizationId: 'org-awash-1',
      provider: 'AWASH',
      txnReference: '-TOKENREVIEW01',
      receiptUrl: 'https://awashpay.awashbank.com:8225/-TOKENREVIEW01',
    });
    assert.equal(reviewRes.status, 202);
    assert.equal(reviewRes.result.status, 'NEEDS_REVIEW');
    assert.equal(db.state.subscriptions.get('org-awash-1')?.usedInPeriod, 1); // unchanged!

    // 3. Underpaid (expected 120,000, receipt 100,000; Charge/VAT ignored!) -> UNDERPAID (deducts credit)
    db.state.branches.get('br-awash-1').organization.bankSettlementAccounts[0].accountHolderName = 'Mekonnen Dawit';
    accountsCache.delete('branch:br-awash-1');
    const underRes = await processVerification({
      branchId: 'br-awash-1',
      cashierId: 'c1',
      organizationId: 'org-awash-1',
      provider: 'AWASH',
      txnReference: '-TOKENUNDER01',
      receiptUrl: 'https://awashpay.awashbank.com:8225/-TOKENUNDER01',
      expectedAmount: 120000,
    });
    assert.equal(underRes.status, 400);
    assert.equal(underRes.result.status, 'AMOUNT_MISMATCH');
    assert.equal(underRes.result.awashResult, 'UNDERPAID');
    assert.equal(underRes.result.shortfall, 20000);
    assert.equal(db.state.subscriptions.get('org-awash-1')?.usedInPeriod, 2);

    // 4a. By default (no expiration limit), older Awash receipts verify cleanly when not previously used
    verifierRegistry.AWASH = new AwashVerifier({
      now: new Date('2026-12-20T20:00:00+03:00'), // 18 days after 2026-12-02 18:15:30
      httpGet: async () => ({ status: 200, data: VALID_HTML }),
    });
    const oldAllowedRes = await processVerification({
      branchId: 'br-awash-1',
      cashierId: 'c1',
      organizationId: 'org-awash-1',
      provider: 'AWASH',
      txnReference: '-TOKENOLDALLOW',
      receiptUrl: 'https://awashpay.awashbank.com:8225/-TOKENOLDALLOW',
    });
    assert.equal(oldAllowedRes.status, 200);
    assert.equal(oldAllowedRes.result.awashResult, 'VERIFIED');
    assert.equal(db.state.subscriptions.get('org-awash-1')?.usedInPeriod, 3);

    // 4b. When maxAgeHours is explicitly configured (>0), older receipts are rejected as RECEIPT_EXPIRED
    verifierRegistry.AWASH = new AwashVerifier({
      now: new Date('2026-12-03T20:00:00+03:00'), // >25h after 2026-12-02 18:15:30
      maxAgeHours: 24,
      httpGet: async () => ({ status: 200, data: VALID_HTML.replace('260811134936338', '260811134939999') }),
    });
    const oldRes = await processVerification({
      branchId: 'br-awash-1',
      cashierId: 'c1',
      organizationId: 'org-awash-1',
      provider: 'AWASH',
      txnReference: '-TOKENOLD0001',
      receiptUrl: 'https://awashpay.awashbank.com:8225/-TOKENOLD0001',
    });
    assert.equal(oldRes.result.awashResult, 'MISMATCH');
    assert.equal(oldRes.result.mismatchReason, 'RECEIPT_EXPIRED');
    assert.equal(db.state.subscriptions.get('org-awash-1')?.usedInPeriod, 4);

    // 5. Future date -> MISMATCH FUTURE_DATE
    verifierRegistry.AWASH = new AwashVerifier({
      now: new Date('2026-12-02T17:00:00+03:00'), // before 18:15:30 EAT!
      httpGet: async () => ({ status: 200, data: VALID_HTML.replace('260811134936338', '260811134938888') }),
    });
    const futureRes = await processVerification({
      branchId: 'br-awash-1',
      cashierId: 'c1',
      organizationId: 'org-awash-1',
      provider: 'AWASH',
      txnReference: '-TOKENFUTURE1',
      receiptUrl: 'https://awashpay.awashbank.com:8225/-TOKENFUTURE1',
    });
    assert.equal(futureRes.result.awashResult, 'MISMATCH');
    assert.equal(futureRes.result.mismatchReason, 'FUTURE_DATE');
    assert.equal(db.state.subscriptions.get('org-awash-1')?.usedInPeriod, 5);
  });

  it('returns UNVERIFIABLE without retries or credit deduction on malformed HTML, and retries network/5xx before PROVIDER_ERROR', async () => {
    let parseFetchAttempts = 0;
    verifierRegistry.AWASH = new AwashVerifier({
      now: validNow,
      sleepFn: async () => {},
      httpGet: async () => {
        parseFetchAttempts++;
        return { status: 200, data: MALFORMED_HTML };
      },
    });

    const unv = await processVerification({
      branchId: 'br-awash-1',
      cashierId: 'c1',
      organizationId: 'org-awash-1',
      provider: 'AWASH',
      txnReference: '-TOKENBADHTML',
      receiptUrl: 'https://awashpay.awashbank.com:8225/-TOKENBADHTML',
    });
    assert.equal(unv.status, 422);
    assert.equal(unv.result.awashResult, 'UNVERIFIABLE');
    assert.equal(parseFetchAttempts, 1); // no retries on parse failure
    assert.equal(db.state.subscriptions.get('org-awash-1')?.usedInPeriod, 0);

    // Timeout / 503 retries up to 2 times (3 attempts total) and returns PROVIDER_ERROR with 0 credits used
    let errAttempts = 0;
    verifierRegistry.AWASH = new AwashVerifier({
      now: validNow,
      sleepFn: async () => {},
      httpGet: async () => {
        errAttempts++;
        if (errAttempts <= 2) throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
        return { status: 503, data: 'Service Unavailable' };
      },
    });
    const provErr = await processVerification({
      branchId: 'br-awash-1',
      cashierId: 'c1',
      organizationId: 'org-awash-1',
      provider: 'AWASH',
      txnReference: '-TOKENTIMEOUT',
      receiptUrl: 'https://awashpay.awashbank.com:8225/-TOKENTIMEOUT',
    });
    assert.equal(provErr.status, 502);
    assert.equal(provErr.result.status, 'FAILED_UPSTREAM');
    assert.equal(provErr.result.awashResult, 'PROVIDER_ERROR');
    assert.equal(errAttempts, 3);
    assert.equal(db.state.subscriptions.get('org-awash-1')?.usedInPeriod, 0);
  });

  it('treats parsed names as untrusted text and escapes HTML/MarkdownV2 injection safely', async () => {
    verifierRegistry.AWASH = new AwashVerifier({
      now: validNow,
      httpGet: async () => ({ status: 200, data: XSS_HTML }),
    });

    const res = await processVerification({
      branchId: 'br-awash-1',
      cashierId: 'c1',
      organizationId: 'org-awash-1',
      provider: 'AWASH',
      txnReference: '-TOKENXSS0001',
      receiptUrl: 'https://awashpay.awashbank.com:8225/-TOKENXSS0001',
    });
    // cheerio .text() turns &lt;script&gt;alert(1)&lt;/script&gt; into literal text, then formatter escapes MarkdownV2 chars
    const msg = formatVerificationResult({ httpStatus: res.status, result: res.result });
    assert.ok(msg.includes('\\*Bekele\\_'));
    assert.ok(msg.includes('alert\\(1\\)'));
    assert.ok(!msg.includes('undefined'));
  });

  it('routes Awash image uploads through PayProof when configured while keeping CBE/BOA strictly off PayProof and falling back locally when PayProof is unset', async () => {
    const sampleOcr =
      'AwashBank Transfer successful Transaction Date 2026-08-11 13:49:37 Transaction Type Send To Bank Amount 100,000 ETB Charge 6.00 ETB VAT 0.90 ETB EDRRF Contribution 0.30 ETB Sender Account 01347******4600/BANK Sender Name YORDANOS LULU KIBRET Receiver Account 01320******500 Receiver Name TIGIST GETACHEW ALI Transaction ID 260811134936338 Thank you for using AwashBirr Pro';
    const parsedOcr = parseRawText(sampleOcr);
    assert.equal(parsedOcr.provider, 'AWASH');
    assert.equal(parsedOcr.txnReference, '260811134936338');
    assert.equal(parsedOcr.amount, 100000);

    const prevKey = process.env.PAYPROOF_API_KEY;
    const prevSecret = process.env.PAYPROOF_SECRET_KEY;
    const origPost = axios.post;
    const origGet = axios.get;

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sharp = require('sharp');
    const blankImg = await sharp({
      create: { width: 120, height: 60, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .jpeg()
      .toBuffer();

    try {
      // 1. Without PayProof keys, Awash local path returns 422 UNVERIFIABLE when screenshot lacks link
      delete process.env.PAYPROOF_API_KEY;
      delete process.env.PAYPROOF_SECRET_KEY;

      const offlineOutcome = await runImageVerification({
        buffer: blankImg,
        mimetype: 'image/jpeg',
        branchId: 'br-awash-1',
        cashierId: 'c1',
        organizationId: 'org-awash-1',
        provider: 'AWASH',
      });
      assert.equal(offlineOutcome.status, 422);
      assert.equal(offlineOutcome.result.provider, 'AWASH');
      assert.equal(offlineOutcome.result.awashResult, 'UNVERIFIABLE');

      // 2. With PayProof keys set, Awash image routes to PayProof (just like Telebirr), while CBE/BOA never call PayProof
      process.env.PAYPROOF_API_KEY = 'dummy-key';
      process.env.PAYPROOF_SECRET_KEY = 'dummy-secret';

      let ppCalls = 0;
      (axios as any).post = async () => {
        ppCalls++;
        return {
          status: 201,
          headers: { 'x-request-id': 'req-awash-up' },
          data: { id: 253, status: 'PENDING' },
        };
      };
      (axios as any).get = async () => ({
        status: 200,
        headers: { 'x-request-id': 'req-awash-poll' },
        data: {
          id: 253,
          status: 'VERIFIED',
          bank_name: 'AWASH',
          reference_number: '260811134936338',
          amount: '100000',
          service_fee: '6.9',
          to_account: '01320******500',
          to_name: 'TIGIST GETACHEW ALI',
          from_name: 'YORDANOS LULU KIBRET',
          transaction_date: '2026-08-11T10:49:37Z',
          step1_link_verified: true,
          pdf_link_data: {
            settled_amount: '100000',
            reference_number: '260811134936338',
            to_account: '01320******500',
            to_name: 'TIGIST GETACHEW ALI',
          },
        },
      });

      const ppOutcome = await runImageVerification({
        buffer: blankImg,
        mimetype: 'image/jpeg',
        branchId: 'br-awash-1',
        cashierId: 'c1',
        organizationId: 'org-awash-1',
        provider: 'AWASH',
      });
      assert.equal(ppCalls, 1);
      assert.equal(ppOutcome.status, 200);
      assert.equal(ppOutcome.result.status, 'VERIFIED');
      assert.equal(ppOutcome.result.provider, 'AWASH');
      assert.equal(ppOutcome.result.amount, 100000);

      // 2b. Dashen image uploads ALSO route through PayProof (just like Telebirr & Awash)
      db.state.branches.get('br-awash-1').organization.bankSettlementAccounts.push({
        id: 'acc-dashen-1',
        bankName: 'DASHEN',
        accountNumber: '500123456712',
        accountHolderName: 'Addis Electronics',
        isActive: true,
      });
      (axios as any).get = async () => ({
        status: 200,
        headers: { 'x-request-id': 'req-dashen-poll' },
        data: {
          id: 260,
          status: 'VERIFIED',
          bank_name: 'DASHEN',
          reference_number: '3102612040001234',
          amount: '1500',
          to_account: '5001******12',
          to_name: 'ADDIS ELECTRONICS',
          from_name: 'YORDANOS LULU',
          transaction_date: '2026-12-04T15:00:00Z',
          step1_link_verified: true,
          pdf_link_data: {
            settled_amount: '1500',
            reference_number: '3102612040001234',
            to_account: '5001******12',
            to_name: 'ADDIS ELECTRONICS',
          },
        },
      });
      const dashenOutcome = await runImageVerification({
        buffer: blankImg,
        mimetype: 'image/jpeg',
        branchId: 'br-awash-1',
        cashierId: 'c1',
        organizationId: 'org-awash-1',
        provider: 'DASHEN',
      });
      assert.equal(ppCalls, 2);
      assert.equal(dashenOutcome.status, 200);
      assert.equal(dashenOutcome.result.status, 'VERIFIED');
      assert.equal(dashenOutcome.result.provider, 'DASHEN');
      assert.equal(dashenOutcome.result.amount, 1500);

      // 2c. CBE Birr image uploads ALSO route through PayProof (never treated as Commercial Bank CBE)
      db.state.branches.get('br-awash-1').organization.bankSettlementAccounts.push({
        id: 'acc-cbebirr-1',
        bankName: 'CBE_BIRR',
        accountNumber: '0912345678',
        accountHolderName: 'Addis Electronics',
        isActive: true,
      });
      (axios as any).get = async () => ({
        status: 200,
        headers: { 'x-request-id': 'req-cbebirr-poll' },
        data: {
          id: 261,
          status: 'VERIFIED',
          bank_name: 'CBE Birr',
          reference_number: 'CBB9988771',
          amount: '300',
          to_account: '2519****5678',
          to_name: 'ADDIS ELECTRONICS',
          from_name: 'MEKONNEN ABEBE',
          transaction_date: '2026-12-04T16:00:00Z',
          step1_link_verified: true,
          pdf_link_data: {
            settled_amount: '300',
            reference_number: 'CBB9988771',
            to_account: '2519****5678',
            to_name: 'ADDIS ELECTRONICS',
          },
        },
      });
      const cbeBirrOutcome = await runImageVerification({
        buffer: blankImg,
        mimetype: 'image/jpeg',
        branchId: 'br-awash-1',
        cashierId: 'c1',
        organizationId: 'org-awash-1',
        provider: 'CBE_BIRR',
      });
      assert.equal(ppCalls, 3);
      assert.equal(cbeBirrOutcome.status, 200);
      assert.equal(cbeBirrOutcome.result.status, 'VERIFIED');
      assert.equal(cbeBirrOutcome.result.provider, 'CBE_BIRR');
      assert.equal(cbeBirrOutcome.result.amount, 300);

      // 3. Commercial Bank CBE and BOA MUST NEVER call PayProof
      const callsBeforeLocal = ppCalls;
      await runImageVerification({
        buffer: blankImg,
        mimetype: 'image/jpeg',
        branchId: 'br-awash-1',
        cashierId: 'c1',
        organizationId: 'org-awash-1',
        provider: 'CBE',
      });
      await runImageVerification({
        buffer: blankImg,
        mimetype: 'image/jpeg',
        branchId: 'br-awash-1',
        cashierId: 'c1',
        organizationId: 'org-awash-1',
        provider: 'BOA',
      });
      assert.equal(ppCalls, callsBeforeLocal);
    } finally {
      (axios as any).post = origPost;
      (axios as any).get = origGet;
      if (prevKey === undefined) delete process.env.PAYPROOF_API_KEY;
      else process.env.PAYPROOF_API_KEY = prevKey;
      if (prevSecret === undefined) delete process.env.PAYPROOF_SECRET_KEY;
      else process.env.PAYPROOF_SECRET_KEY = prevSecret;
    }
  });

  after(async () => {
    await terminateOcrWorkers();
  });
});
