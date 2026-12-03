import '../src/polyfills';
import fs from 'fs';
import { describe, it, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/utils/prisma';
import { dissectPayload } from '../src/services/linkDissector';
import { parseReceiptLink } from '../src/services/receiptLink';
import {
  verifyAbyssinia,
  parseBoaDate,
  parseBoaReferenceAndSuffix,
  tryDecryptBoaQrPayload,
  validateBoaReceiptUrl,
} from '../src/services/verifyAbyssinia';
import { decodeReceiptQr } from '../src/services/qrDecoder';
import { BoaVerifier } from '../src/services/boaVerifier';
import { processVerification } from '../src/services/verification.service';
import { runImageVerification } from '../src/services/imageVerify.service';
import { parseRawText, terminateOcrWorkers } from '../src/services/receiptParser.service';
import { verifierRegistry } from '../src/services/verificationEngine';
import { accountsCache } from '../src/utils/verifyCache';
import { getCalendarMonthStartEat, getNextCalendarMonthResetEat } from '../src/config/plans';

function createBoaInMemoryDb() {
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
      findFirst: async ({ where }: any) => {
        for (const rec of state.verificationRecords.values()) {
          if (where?.provider && rec.provider !== where.provider) continue;
          if (where?.txnReference && rec.txnReference !== where.txnReference) continue;
          if (where?.status && rec.status !== where.status) continue;
          if (where?.branchId?.not && rec.branchId === where.branchId.not) continue;
          if (where?.branch?.organizationId) {
            const br = state.branches.get(rec.branchId);
            if (!br || br.organizationId !== where.branch.organizationId) continue;
          }
          return { ...rec };
        }
        return null;
      },
      update: async ({ where, data }: any) => ({ id: where.id, ...data }),
    },
    verificationRecord: {
      findUnique: async ({ where }: any) => {
        const k = where.branchId_provider_txnReference;
        if (!k) return null;
        return state.verificationRecords.get(`${k.branchId}:${k.provider}:${k.txnReference}`) ?? null;
      },
      findFirst: async ({ where }: any) => {
        for (const rec of state.verificationRecords.values()) {
          if (where?.provider && rec.provider !== where.provider) continue;
          if (where?.txnReference && rec.txnReference !== where.txnReference) continue;
          if (where?.status && rec.status !== where.status) continue;
          if (where?.branchId?.not && rec.branchId === where.branchId.not) continue;
          if (where?.branch?.organizationId) {
            const br = state.branches.get(rec.branchId);
            if (!br || br.organizationId !== where.branch.organizationId) continue;
          }
          return { ...rec };
        }
        return null;
      },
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

function makeBoaBody(overrides: Record<string, any> = {}) {
  return {
    header: { status: 'success', total_size: 1 },
    body: [
      {
        'Source Account Name': 'YORDANOS LULU KIBRET',
        "Payer's Name": 'YORDANOS LULU KIBRET',
        'Source Account': '2******95',
        "Receiver's Name": 'AMAKELECH ZIKE WEDERIE',
        "Receiver's Account": '1******18',
        'Transferred Amount': '12000.00',
        'Total Amount including VAT': '12000.00',
        'Service Charge': '0',
        currency: 'ETB',
        'Transaction Reference': 'FT262597FRJ6',
        'Transaction Date': '16/09/26 18:54',
        'Transaction Type': 'Mobile Banking Transfer',
        Narrative: 'Transfer',
        ...overrides,
      },
    ],
  };
}

describe('Bank of Abyssinia (BOA) Receipt Verification', () => {
  const saved: Record<string, any> = {};
  let db: ReturnType<typeof createBoaInMemoryDb>;

  beforeEach(() => {
    db = createBoaInMemoryDb();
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
    saved.boaVerifier = verifierRegistry.BOA;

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

    const now = new Date('2026-09-16T16:00:00Z');
    db.state.branches.set('br-boa-1', {
      id: 'br-boa-1',
      organizationId: 'org-boa-1',
      organization: {
        id: 'org-boa-1',
        name: 'Abyssinia Shop',
        bankSettlementAccounts: [
          {
            id: 'acc-boa-1',
            bankName: 'BOA',
            accountNumber: '100012345618', // matches masked 1******18 (first 1 + last 2 = 18)
            accountHolderName: 'AMAKELECH ZIKE WEDERIE',
            isActive: true,
          },
        ],
      },
    });
    db.state.branches.set('br-boa-noacc', {
      id: 'br-boa-noacc',
      organizationId: 'org-boa-noacc',
      organization: {
        id: 'org-boa-noacc',
        name: 'No BOA Merchant',
        bankSettlementAccounts: [
          {
            id: 'acc-cbe-only',
            bankName: 'CBE',
            accountNumber: '1000123456789',
            accountHolderName: 'SOMEONE ELSE',
            isActive: true,
          },
        ],
      },
    });
    db.state.branches.set('br-boa-2', {
      id: 'br-boa-2',
      organizationId: 'org-boa-1',
      organization: {
        id: 'org-boa-1',
        name: 'Abyssinia Shop',
        bankSettlementAccounts: [
          {
            id: 'acc-boa-1',
            bankName: 'BOA',
            accountNumber: '100012345618',
            accountHolderName: 'AMAKELECH ZIKE WEDERIE',
            isActive: true,
          },
        ],
      },
    });

    for (const orgId of ['org-boa-1', 'org-boa-noacc', 'org-boa-2']) {
      db.state.subscriptions.set(orgId, {
        id: `sub-${orgId}`,
        organizationId: orgId,
        planCode: 'FREE',
        status: 'ACTIVE',
        billingCycleMonths: 1,
        monthlyAllowance: 200,
        usedInPeriod: 0,
        carriedOver: 0,
        periodStart: getCalendarMonthStartEat(now),
        periodEnd: getNextCalendarMonthResetEat(now),
        monthlyResetAt: getNextCalendarMonthResetEat(now),
      });
    }
    accountsCache.delete('branch:br-boa-1');
    accountsCache.delete('branch:br-boa-noacc');
    accountsCache.delete('branch:br-boa-2');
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
    verifierRegistry.BOA = saved.boaVerifier;
    accountsCache.delete('branch:br-boa-1');
    accountsCache.delete('branch:br-boa-noacc');
    accountsCache.delete('branch:br-boa-2');
  });

  after(async () => {
    await terminateOcrWorkers();
  });

  it('parses BOA dates in Ethiopia time (UTC+3)', () => {
    const shortDate = parseBoaDate('16/09/26 18:54');
    assert.ok(shortDate);
    assert.equal(shortDate.toISOString(), '2026-09-16T15:54:00.000Z');

    const fullDate = parseBoaDate('16/09/2026, 18:54:53');
    assert.ok(fullDate);
    assert.equal(fullDate.toISOString(), '2026-09-16T15:54:53.000Z');
  });

  it('parses BOA reference + 5-digit suffix from URL, combined ID, and avoids 4-digit masks', () => {
    assert.deepEqual(
      parseBoaReferenceAndSuffix({ receiptUrl: 'https://cs.bankofabyssinia.com/slip/?trx=FT262597FRJ611795' }),
      { reference: 'FT262597FRJ6', suffix: '11795' }
    );
    assert.deepEqual(
      parseBoaReferenceAndSuffix({ txnReference: 'FT262597FRJ611795' }),
      { reference: 'FT262597FRJ6', suffix: '11795' }
    );
    assert.deepEqual(
      parseBoaReferenceAndSuffix({ txnReference: 'FT262597FRJ6', senderAccount: '11795' }),
      { reference: 'FT262597FRJ6', suffix: '11795' }
    );
    // Masked 2****1795 only has 4 trailing digits — must NOT fabricate '21795'
    assert.deepEqual(
      parseBoaReferenceAndSuffix({ rawText: 'Transaction Reference: FT262597FRJ6', senderAccount: '2****1795' }),
      { reference: 'FT262597FRJ6', suffix: null }
    );
  });

  it('validates BOA URLs and blocks SSRF hosts/schemes', () => {
    const ok = validateBoaReceiptUrl('https://cs.bankofabyssinia.com/slip/?trx=FT262597FRJ611795');
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.combinedId, 'FT262597FRJ611795');
    }
    assert.equal(validateBoaReceiptUrl('http://cs.bankofabyssinia.com/slip/?trx=FT262597FRJ611795').ok, false);
    assert.equal(validateBoaReceiptUrl('https://127.0.0.1/slip/?trx=FT262597FRJ611795').ok, false);
    assert.equal(validateBoaReceiptUrl('https://evil.example.com/?trx=FT262597FRJ611795').ok, false);
    assert.equal(
      parseReceiptLink('https://cs.bankofabyssinia.com/api/onlineSlip/getDetails/?id=FT262597FRJ611795')?.provider,
      'BOA'
    );
  });

  it('detects BOA before CBE in parseRawText and dissectPayload so FT refs do not collide', () => {
    const ocrSample = `
      Bank of Abyssinia
      Source Account: 2****1795
      Amount: ETB 12,000.00
      Receiver Account: 1****618
      Receiver Name: AMAKELECH ZIKE WEDERIE
      Transaction Time: 16/09/2026, 18:54:53
      Transaction Type: Within BOA
      Transaction Reference: FT262597FRJ6
    `;
    const rawParsed = parseRawText(ocrSample);
    assert.equal(rawParsed.provider, 'BOA');
    assert.equal(rawParsed.txnReference, 'FT262597FRJ6');
    assert.equal(rawParsed.amount, 12000);

    const dissectedUrl = dissectPayload('https://cs.bankofabyssinia.com/slip/?trx=FT262597FRJ611795');
    assert.equal(dissectedUrl.provider, 'BOA');
    assert.equal(dissectedUrl.txnReference, 'FT262597FRJ6');
    assert.equal(dissectedUrl.senderAccount, '11795');
  });

  it('fetches and parses BOA onlineSlip API response with retries on transient errors', async () => {
    let calls = 0;
    const receipt = await verifyAbyssinia('FT262597FRJ6', '11795', {
      httpGet: async (url: string) => {
        calls++;
        assert.equal(url, 'https://cs.bankofabyssinia.com/api/onlineSlip/getDetails/?id=FT262597FRJ611795');
        if (calls === 1) {
          const err: any = new Error('socket hang up');
          err.code = 'ECONNRESET';
          throw err;
        }
        return { status: 200, data: makeBoaBody() };
      },
      sleepFn: async () => {},
    });

    assert.equal(calls, 2);
    assert.equal(receipt.success, true);
    assert.equal(receipt.reference, 'FT262597FRJ6');
    assert.equal(receipt.amount, 12000);
    assert.equal(receipt.receiverAccount, '1******18');
    assert.equal(receipt.receiver, 'AMAKELECH ZIKE WEDERIE');
    assert.equal(receipt.payer, 'YORDANOS LULU KIBRET');
    assert.equal(receipt.date?.toISOString(), '2026-09-16T15:54:00.000Z');
  });

  it('returns 404 failure when BOA API returns empty body or non-success status', async () => {
    const res = await verifyAbyssinia('FT262597FRJ6', '00000', {
      httpGet: async () => ({ status: 200, data: { header: { status: 'error', total_size: 0 }, body: [] } }),
      sleepFn: async () => {},
    });
    assert.equal(res.success, false);
    assert.equal(res.statusCode, 404);
  });

  it('verifies a valid BOA receipt end-to-end and deducts 1 credit', async () => {
    verifierRegistry.BOA = new BoaVerifier({
      httpGet: async () => ({ status: 200, data: makeBoaBody() }),
      sleepFn: async () => {},
    });

    const out = await processVerification({
      branchId: 'br-boa-1',
      cashierId: 'cashier-1',
      provider: 'BOA',
      txnReference: 'FT262597FRJ6',
      senderAccount: '11795',
      expectedAmount: 12000,
    });

    assert.equal(out.status, 200);
    assert.equal(out.result.status, 'VERIFIED');
    assert.equal(out.result.provider, 'BOA');
    assert.equal(Number(out.result.amount), 12000);
    assert.equal(out.result.txnReference, 'FT262597FRJ6');
    assert.equal(db.state.subscriptions.get('org-boa-1').usedInPeriod, 1);
  });

  it('requires 5-digit sender suffix without deducting credit when masked account is insufficient', async () => {
    let fetcherCalled = false;
    verifierRegistry.BOA = new BoaVerifier({
      httpGet: async () => {
        fetcherCalled = true;
        throw new Error('should not fetch');
      },
      sleepFn: async () => {},
    });

    const out = await processVerification({
      branchId: 'br-boa-1',
      cashierId: 'cashier-1',
      provider: 'BOA',
      txnReference: 'FT262597FRJ6',
      senderAccount: '2****1795',
    });

    assert.equal(fetcherCalled, false);
    assert.equal(out.status, 422);
    assert.equal(out.result.status, 'NEEDS_INPUT');
    assert.equal(out.result.code, 'NEEDS_SENDER_SUFFIX');
    assert.equal(db.state.subscriptions.get('org-boa-1').usedInPeriod, 0);
  });

  it('releases credit on ACCOUNT_NOT_REGISTERED and FAILED_UPSTREAM', async () => {
    const outNoAcc = await processVerification({
      branchId: 'br-boa-noacc',
      cashierId: 'cashier-1',
      provider: 'BOA',
      txnReference: 'FT262597FRJ6',
      senderAccount: '11795',
    });
    assert.equal(outNoAcc.result.status, 'ACCOUNT_NOT_REGISTERED');
    assert.equal(db.state.subscriptions.get('org-boa-noacc').usedInPeriod, 0);

    verifierRegistry.BOA = new BoaVerifier({
      httpGet: async () => {
        const err: any = new Error('BOA timeout');
        err.code = 'ETIMEDOUT';
        throw err;
      },
      sleepFn: async () => {},
    });
    const outUpstream = await processVerification({
      branchId: 'br-boa-1',
      cashierId: 'cashier-1',
      provider: 'BOA',
      txnReference: 'FT262597FRJ6',
      senderAccount: '11795',
    });
    assert.equal(outUpstream.status, 502);
    assert.equal(outUpstream.result.status, 'FAILED_UPSTREAM');
    assert.equal(db.state.subscriptions.get('org-boa-1').usedInPeriod, 0);
  });

  it('rejects WRONG_RECEIVER, AMOUNT_MISMATCH, and duplicate claims cleanly', async () => {
    verifierRegistry.BOA = new BoaVerifier({
      httpGet: async () => ({
        status: 200,
        data: makeBoaBody({ "Receiver's Name": 'WRONG PERSON', "Receiver's Account": '1******99' }),
      }),
      sleepFn: async () => {},
    });

    const wrongRecv = await processVerification({
      branchId: 'br-boa-1',
      cashierId: 'cashier-1',
      provider: 'BOA',
      txnReference: 'FT262597FRJ6',
      senderAccount: '11795',
    });
    assert.equal(wrongRecv.result.status, 'WRONG_RECEIVER');

    verifierRegistry.BOA = new BoaVerifier({
      httpGet: async () => ({ status: 200, data: makeBoaBody() }),
      sleepFn: async () => {},
    });

    const amountMismatch = await processVerification({
      branchId: 'br-boa-1',
      cashierId: 'cashier-1',
      provider: 'BOA',
      txnReference: 'FT262597FRJ6',
      senderAccount: '11795',
      expectedAmount: 15000,
    });
    assert.equal(amountMismatch.status, 400);
    assert.equal(amountMismatch.result.status, 'AMOUNT_MISMATCH');

    const firstOk = await processVerification({
      branchId: 'br-boa-1',
      cashierId: 'cashier-1',
      provider: 'BOA',
      txnReference: 'FT262597FRJ6',
      senderAccount: '11795',
    });
    assert.equal(firstOk.status, 200);
    assert.equal(firstOk.result.status, 'VERIFIED');

    const dup = await processVerification({
      branchId: 'br-boa-2',
      cashierId: 'cashier-2',
      provider: 'BOA',
      txnReference: 'FT262597FRJ6',
      senderAccount: '11795',
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.result.status, 'FLAGGED_DUPLICATE');
  });

  it('decrypts official BOA Base64 QR payload and refuses arbitrary text fallback without image proof', async () => {
    const sampleQr =
      'LSPHVAMZQtK9OliKZzmj3B2U8kukg7vNjmX0FX38pZ7wFfEURmP4J5vsGnn3udjyyqsxl7PQ9jVP8LZahdbEUMwzMry3MVJT0tOSUFOTeY4M+BHninzrWPmwAwonKHSikJJN0TZ7t8N0c16rpWy6GQ==';
    const decoded = tryDecryptBoaQrPayload(sampleQr);
    assert.ok(decoded);
    assert.equal(decoded.reference, 'FT262597FRJ6');
    assert.equal(decoded.amount, 12000);
    assert.equal(decoded.payerAccount, '2****1795');
    assert.equal(decoded.payerName, 'YORDANOS LULU KIBRET');
    assert.equal(decoded.receiverAccount, '111759618');
    assert.equal(decoded.receiverName, 'AMAKELECH ZIKE WEDERIE');
    assert.equal(decoded.date?.toISOString(), '2026-09-16T15:54:53.000Z');
    assert.equal(tryDecryptBoaQrPayload('not-a-valid-qr'), null);

    // Register exact unmasked BOA receiver account 111759618
    db.state.branches.set('br-boa-qr', {
      id: 'br-boa-qr',
      organizationId: 'org-boa-1',
      organization: {
        id: 'org-boa-1',
        name: 'Abyssinia Shop',
        bankSettlementAccounts: [
          {
            id: 'acc-boa-qr',
            bankName: 'BOA',
            accountNumber: '111759618',
            accountHolderName: 'AMAKELECH ZIKE WEDERIE',
            isActive: true,
          },
        ],
      },
    });
    accountsCache.delete('branch:br-boa-qr');

    // Text-only payload without UPLOADED_FILE_PROOF must NOT accept offline QR; still asks for 5-digit suffix
    let httpCalled = false;
    verifierRegistry.BOA = new BoaVerifier({
      httpGet: async () => {
        httpCalled = true;
        throw new Error('should not be called');
      },
      sleepFn: async () => {},
    });
    const textAttempt = await processVerification({
      branchId: 'br-boa-qr',
      cashierId: 'cashier-1',
      provider: 'BOA',
      txnReference: 'FT262597FRJ6',
      rawText: sampleQr,
    });
    assert.equal(textAttempt.status, 422);
    assert.equal(textAttempt.result.status, 'NEEDS_INPUT');
    assert.equal(httpCalled, false);

    // Uploaded image proof with BOA QR verifies automatically WITHOUT prompting for 5 digits
    const imgAttempt = await processVerification({
      branchId: 'br-boa-qr',
      cashierId: 'cashier-1',
      provider: 'BOA',
      txnReference: 'FT262597FRJ6',
      rawText: sampleQr,
      receiptImageUrl: 'UPLOADED_FILE_PROOF',
      expectedAmount: 12000,
    });
    assert.equal(imgAttempt.status, 200);
    assert.equal(imgAttempt.result.status, 'VERIFIED');
    assert.equal(Number(imgAttempt.result.amount), 12000);
    assert.equal(imgAttempt.result.receivingAccount, '111759618');
    assert.equal(db.state.subscriptions.get('org-boa-1').usedInPeriod, 1);

    // End-to-end real receipt screenshot image decode + verification (if sample fixture image exists on disk)
    const realImgPath =
      '/home/ma/.gemini/antigravity/brain/0eb8d20f-3331-497c-b2a4-776cfd10c7e1/.user_uploaded/media_1796323519943_297d0774.jpg';
    if (fs.existsSync(realImgPath)) {
      const imgBuf = fs.readFileSync(realImgPath);
      const decodedQrStr = await decodeReceiptQr(imgBuf, 'image/jpeg');
      assert.equal(decodedQrStr, sampleQr);

      // Clear prior verified record on branch so full runImageVerification path executes cleanly
      db.state.verificationRecords.clear();
      const fullImgOutcome = await runImageVerification({
        buffer: imgBuf,
        mimetype: 'image/jpeg',
        branchId: 'br-boa-qr',
        cashierId: 'cashier-1',
        organizationId: 'org-boa-1',
        expectedAmount: 12000,
      });
      assert.equal(fullImgOutcome.status, 200);
      assert.equal(fullImgOutcome.result.status, 'VERIFIED');
      assert.equal(fullImgOutcome.result.provider, 'BOA');
      assert.equal(fullImgOutcome.result.txnReference, 'FT262597FRJ6');
      assert.equal(Number(fullImgOutcome.result.amount), 12000);
      assert.equal(db.state.subscriptions.get('org-boa-1').usedInPeriod, 2);
    }
    accountsCache.delete('branch:br-boa-qr');
  });
});
