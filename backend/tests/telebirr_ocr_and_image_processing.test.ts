import '../src/polyfills';
import { describe, it, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import axios from 'axios';
import {
  parseRawText,
  parseFileBuffer,
  extractTelebirrReference,
  terminateOcrWorkers,
} from '../src/services/receiptParser.service';
import {
  verifyReceiptWithPayProof,
} from '../src/services/payproof.service';
import { runImageVerification, clearImageDupCache } from '../src/services/imageVerify.service';
import prisma from '../src/utils/prisma';

async function buildTelebirrTestReceiptImage(opts: {
  width: number;
  height: number;
  darkMode?: boolean;
  transparent?: boolean;
  ref: string;
  amountText: string;
  includeTelebirrWord?: boolean;
  format?: 'jpeg' | 'png';
}): Promise<Buffer> {
  const bg = opts.transparent
    ? 'none'
    : opts.darkMode
    ? '#121212'
    : '#ffffff';
  const cardBg = opts.transparent
    ? 'none'
    : opts.darkMode
    ? '#1e1e1e'
    : '#ffffff';
  const textColor = opts.darkMode ? '#f3f4f6' : '#111827';
  const mutedColor = opts.darkMode ? '#9ca3af' : '#4b5563';
  const headerBrand = opts.includeTelebirrWord !== false ? 'telebirr - ethio telecom' : 'Transaction Receipt';

  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000">
      ${bg !== 'none' ? `<rect width="800" height="1000" fill="${bg}"/>` : ''}
      <rect x="0" y="0" width="800" height="230" fill="#76b82a"/>
      <text x="400" y="75" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="34" font-weight="bold" fill="#ffffff">${headerBrand}</text>
      <text x="400" y="135" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="32" font-weight="bold" fill="#ffffff">Successful</text>
      <text x="400" y="195" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="42" font-weight="bold" fill="#ffffff">${opts.amountText}</text>

      ${cardBg !== 'none' ? `<rect x="30" y="260" width="740" height="620" rx="16" fill="${cardBg}"/>` : ''}
      <text x="60" y="340" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" fill="${mutedColor}">Transaction Time:</text>
      <text x="740" y="340" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" font-weight="bold" fill="${textColor}">2026/12/07 14:22:05</text>

      <text x="60" y="425" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" fill="${mutedColor}">Transaction Type:</text>
      <text x="740" y="425" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" font-weight="bold" fill="${textColor}">Transfer Money</text>

      <text x="60" y="510" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" fill="${mutedColor}">Transaction To:</text>
      <text x="740" y="510" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" font-weight="bold" fill="${textColor}">BEREKET TEREFE</text>

      <text x="60" y="595" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" fill="${mutedColor}">Transaction Status:</text>
      <text x="740" y="595" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" font-weight="bold" fill="${textColor}">Completed</text>

      <text x="60" y="685" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" fill="${mutedColor}">Transaction Number:</text>
      <text x="740" y="685" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="32" font-weight="bold" fill="${textColor}">${opts.ref}</text>
    </svg>
  `;

  let img = sharp(Buffer.from(svg)).resize(opts.width, opts.height, { fit: 'fill' });
  if (opts.format === 'png') {
    return img.png().toBuffer();
  }
  return img.jpeg({ quality: 82 }).toBuffer();
}

describe('Telebirr OCR & Image Processing Pipeline', () => {
  beforeEach(() => {
    clearImageDupCache();
  });

  after(async () => {
    await terminateOcrWorkers();
  });

  describe('parseRawText & extractTelebirrReference', () => {
    it('does not misclassify Telebirr receipts containing FT in words/refs/ETB typo as CBE', () => {
      const sample = [
        'ethio telecom telebirr',
        'Successful -250.00 (FTB)',
        'Transaction Time: 2026/12/07 14:22:05',
        'Transaction Type: Gift After Sale',
        'Transaction Number: CLFT92K8M1',
      ].join('\n');

      const parsed = parseRawText(sample);
      assert.strictEqual(parsed.provider, 'TELEBIRR');
      assert.strictEqual(parsed.txnReference, 'CLFT92K8M1');
      assert.strictEqual(parsed.amount, 250);
    });

    it('ignores status words like COMPLETED/TRANSFER and extracts the real Telebirr reference', () => {
      const sample = [
        'Successful',
        'Transaction Status: Completed',
        'Transaction Type: Transfer Money',
        'Transaction Time: 2026/12/07 10:15:00',
        'Transaction To: SADA TRADING',
        'Transaction Number: DJD5QVJV5EN',
        '-500.00 (ETB)',
      ].join('\n');

      const parsed = parseRawText(sample);
      assert.strictEqual(parsed.provider, 'TELEBIRR');
      assert.strictEqual(parsed.txnReference, 'DJD5QVJV5EN');
      assert.strictEqual(parsed.amount, 500);
    });

    it('extracts reference from Telebirr SMS screenshot text ("transaction number is ...")', () => {
      const sms =
        'Dear Bereket, You have transferred ETB 1,250.00 to SADA PLC (2519****5625) on 07/12/2026 at 14:20:01. Your transaction number is DJ88KMM4K0. Thank you for using telebirr.';
      const parsed = parseRawText(sms);
      assert.strictEqual(parsed.provider, 'TELEBIRR');
      assert.strictEqual(parsed.txnReference, 'DJ88KMM4K0');
      assert.strictEqual(parsed.amount, 1250);
      assert.strictEqual(extractTelebirrReference(sms), 'DJ88KMM4K0');
    });
  });

  describe('parseFileBuffer image preprocessing & OCR', () => {
    it('extracts Telebirr ref and provider from low-resolution green-banner receipt screenshot', async () => {
      const buf = await buildTelebirrTestReceiptImage({
        width: 520,
        height: 650,
        ref: 'DJ88KMM4K2',
        amountText: '-350.00 (ETB)',
        includeTelebirrWord: false,
        format: 'jpeg',
      });

      const parsed = await parseFileBuffer(buf, 'image/jpeg');
      assert.strictEqual(parsed.provider, 'TELEBIRR');
      assert.strictEqual(parsed.txnReference, 'DJ88KMM4K2');
      assert.strictEqual(parsed.amount, 350);
    });

    it('auto-inverts dark-mode Telebirr screenshot and extracts reference cleanly', async () => {
      const buf = await buildTelebirrTestReceiptImage({
        width: 720,
        height: 900,
        darkMode: true,
        ref: 'CL94M7X2Q8',
        amountText: '-750.00 (ETB)',
        format: 'png',
      });

      const parsed = await parseFileBuffer(buf, 'image/png');
      assert.strictEqual(parsed.provider, 'TELEBIRR');
      assert.strictEqual(parsed.txnReference, 'CL94M7X2Q8');
      assert.strictEqual(parsed.amount, 750);
    });
  });

  describe('PayProof error classification & local OCR fallback in runImageVerification', () => {
    it('returns FAILED_UPSTREAM (not INVALID_RECEIPT) when PayProof fails with network error', async () => {
      process.env.PAYPROOF_SECRET_KEY = 'sk_live_test_dummy_key';
      process.env.PAYPROOF_BASE_URL = 'https://verifyitet.duckdns.org';

      const origPost = axios.post;
      (axios as any).post = async () => {
        const err: any = new Error('connect ECONNREFUSED 127.0.0.1:443');
        err.code = 'ECONNREFUSED';
        throw err;
      };

      try {
        const res = await verifyReceiptWithPayProof(Buffer.from('fake-img'), 'receipt.jpg', 'image/jpeg', {
          skipResize: true,
        });
        assert.strictEqual(res.status, 'FAILED_UPSTREAM');
        assert.strictEqual(res.code, 'UPSTREAM_ERROR');
      } finally {
        (axios as any).post = origPost;
      }
    });

    it('falls back to local OCR + reference verification when PayProof rejects raw Telebirr screenshot image', async () => {
      const prevKey = process.env.PAYPROOF_SECRET_KEY;
      const prevDirect = process.env.TELEBIRR_DIRECT_ENABLED;
      process.env.PAYPROOF_SECRET_KEY = 'sk_live_test_dummy_key';
      process.env.TELEBIRR_DIRECT_ENABLED = 'false';

      const receiptBuf = await buildTelebirrTestReceiptImage({
        width: 720,
        height: 900,
        ref: 'DK72N9P4W1',
        amountText: '-500.00 (ETB)',
        format: 'jpeg',
      });

      const origBranchFindUnique = prisma.branch.findUnique;
      const origRecordFindFirst = prisma.verificationRecord.findFirst;
      const origRecordFindUnique = prisma.verificationRecord.findUnique;
      const origRecordUpsert = prisma.verificationRecord.upsert;
      const origDailyReportUpsert = prisma.dailyReport.upsert;
      const origTx = prisma.$transaction;
      const origPost = axios.post;

      (prisma.branch as any).findUnique = async () => ({
        id: 'br-1',
        organizationId: 'org-1',
        organization: {
          id: 'org-1',
          name: 'Test Shop',
          bankSettlementAccounts: [
            {
              id: 'acc-1',
              bankName: 'TELEBIRR',
              accountNumber: '0940395625',
              accountHolderName: 'BEREKET TEREFE',
              isActive: true,
            },
          ],
        },
      });
      (prisma.verificationRecord as any).findFirst = async () => null;
      (prisma.verificationRecord as any).findUnique = async () => null;
      (prisma.verificationRecord as any).upsert = async ({ create }: any) => ({
        id: 'rec-1',
        ...create,
      });
      (prisma.dailyReport as any).upsert = async () => ({});
      (prisma as any).$transaction = async (fn: any) => fn(prisma);

      let postCallCount = 0;
      let sawQrPayloadUrl = false;
      (axios as any).post = async (_url: string, formData: any) => {
        postCallCount += 1;
        const bodyBuf = typeof formData?.getBuffer === 'function' ? formData.getBuffer() : Buffer.alloc(0);
        const bodyStr = bodyBuf.toString('utf8');

        // First upload: raw screenshot fails PayProof's image OCR
        if (postCallCount === 1) {
          return {
            status: 201,
            headers: {},
            data: {
              id: 501,
              status: 'FAILED',
              bank_name: 'TELEBIRR',
              failure_reason: 'Could not extract reference from image',
            },
          };
        }

        // Second upload: comes from TelebirrVerifier -> verifyTelebirrReferenceViaPayProof('DK72N9P4W1')
        if (bodyStr.includes('https://transactioninfo.ethiotelecom.et/receipt/DK72N9P4W1')) {
          sawQrPayloadUrl = true;
        }
        return {
          status: 201,
          headers: {},
          data: {
            id: 502,
            status: 'VERIFIED',
            bank_name: 'TELEBIRR',
            reference_number: 'DK72N9P4W1',
            amount: 502,
            service_fee: 2,
            step1_link_verified: true,
            transaction_date: new Date().toISOString(),
            pdf_link_data: {
              reference_number: 'DK72N9P4W1',
              settled_amount: 500,
              credited_party_account_no: '2519****5625',
              to_name: 'BEREKET TEREFE',
              payer_name: 'CUSTOMER TEST',
            },
            ai_extracted_data: {
              step1_link_verification: { status: 'verified' },
            },
          },
        };
      };

      try {
        const outcome = await runImageVerification({
          buffer: receiptBuf,
          mimetype: 'image/jpeg',
          branchId: 'br-1',
          cashierId: 'user-1',
          organizationId: 'org-1',
          expectedAmount: 500,
          skipQuota: true,
        });

        assert.strictEqual(outcome.status, 200);
        assert.strictEqual(outcome.result.status, 'VERIFIED');
        assert.strictEqual(outcome.result.provider, 'TELEBIRR');
        assert.strictEqual(outcome.result.txnReference, 'DK72N9P4W1');
        assert.strictEqual(Number(outcome.result.amount), 500);
        assert.strictEqual(postCallCount, 2);
        assert.strictEqual(sawQrPayloadUrl, true);
      } finally {
        (prisma.branch as any).findUnique = origBranchFindUnique;
        (prisma.verificationRecord as any).findFirst = origRecordFindFirst;
        (prisma.verificationRecord as any).findUnique = origRecordFindUnique;
        (prisma.verificationRecord as any).upsert = origRecordUpsert;
        (prisma.dailyReport as any).upsert = origDailyReportUpsert;
        (prisma as any).$transaction = origTx;
        (axios as any).post = origPost;
        if (prevKey === undefined) delete process.env.PAYPROOF_SECRET_KEY;
        else process.env.PAYPROOF_SECRET_KEY = prevKey;
        if (prevDirect === undefined) delete process.env.TELEBIRR_DIRECT_ENABLED;
        else process.env.TELEBIRR_DIRECT_ENABLED = prevDirect;
      }
    });

    it('skips quick detection and goes straight to PayProof when provider or providerHint is known, and handles duplicates without deep joins', async () => {
      const prevKey = process.env.PAYPROOF_SECRET_KEY;
      const prevDirect = process.env.TELEBIRR_DIRECT_ENABLED;
      process.env.PAYPROOF_SECRET_KEY = 'sk_live_test_dummy_key';
      process.env.TELEBIRR_DIRECT_ENABLED = 'false';

      // Neutral white image with NO green pixels and NO QR code — proves detection was skipped
      const neutralImg = await sharp({
        create: { width: 320, height: 320, channels: 3, background: { r: 255, g: 255, b: 255 } },
      })
        .jpeg()
        .toBuffer();

      const origAccFindMany = prisma.bankSettlementAccount.findMany;
      const origOrgFindUnique = (prisma as any).organization?.findUnique;
      const origRecordFindFirst = prisma.verificationRecord.findFirst;
      const origDailyReportUpsert = prisma.dailyReport.upsert;
      const origPost = axios.post;

      const events: string[] = [];
      let findFirstArgs: any = null;
      let dailyUpsertCalled = false;

      (prisma.bankSettlementAccount as any).findMany = async () => {
        events.push('db_accounts_start');
        await new Promise((r) => setTimeout(r, 40));
        events.push('db_accounts_done');
        return [
          {
            bankName: 'TELEBIRR',
            accountNumber: '0940395625',
            accountHolderName: 'BEREKET TEREFE',
          },
        ];
      };
      if ((prisma as any).organization) {
        (prisma as any).organization.findUnique = async () => ({ name: 'Beki Plc' });
      }
      (prisma.verificationRecord as any).findFirst = async (args: any) => {
        findFirstArgs = args;
        return {
          id: 'dup-1',
          amount: 6,
          verifiedAt: new Date('2026-12-08T09:10:00Z'),
          createdAt: new Date('2026-12-08T09:10:00Z'),
          receivingAccount: '2519****5625',
        };
      };
      (prisma.dailyReport as any).upsert = async () => {
        dailyUpsertCalled = true;
        return {};
      };
      (axios as any).post = async () => {
        events.push('payproof_upload');
        return {
          status: 201,
          headers: {},
          data: {
            id: 294,
            status: 'FAILED',
            bank_name: 'TELEBIRR',
            reference_number: 'DKC72WKDPF',
            amount: 6,
            step1_link_verified: true,
            transaction_date: '2026-12-08T09:00:00Z',
            pdf_link_data: {
              reference_number: 'DKC72WKDPF',
              settled_amount: 6,
              credited_party_account_no: '2519****5625',
              to_name: 'BEREKET TEREFE',
            },
          },
        };
      };

      try {
        const outcome = await runImageVerification({
          buffer: neutralImg,
          mimetype: 'image/jpeg',
          branchId: 'br-1',
          cashierId: 'user-1',
          organizationId: 'org-1',
          providerHint: 'TELEBIRR',
          skipQuota: true,
        });

        assert.strictEqual(outcome.status, 409);
        assert.strictEqual(outcome.result.status, 'FLAGGED_DUPLICATE');
        assert.strictEqual(outcome.result.txnReference, 'DKC72WKDPF');
        // Upload started concurrently without waiting for db_accounts_done
        const uploadIdx = events.indexOf('payproof_upload');
        const dbDoneIdx = events.indexOf('db_accounts_done');
        assert(uploadIdx !== -1 && dbDoneIdx !== -1 && uploadIdx < dbDoneIdx);
        // Lightweight duplicate query uses select (never 4-table nested include)
        assert.ok(findFirstArgs?.select);
        assert.strictEqual(findFirstArgs?.include, undefined);
        // Daily report duplicate counter triggered
        await new Promise((r) => setTimeout(r, 10));
        assert.strictEqual(dailyUpsertCalled, true);
      } finally {
        (prisma.bankSettlementAccount as any).findMany = origAccFindMany;
        if ((prisma as any).organization) {
          (prisma as any).organization.findUnique = origOrgFindUnique;
        }
        (prisma.verificationRecord as any).findFirst = origRecordFindFirst;
        (prisma.dailyReport as any).upsert = origDailyReportUpsert;
        (axios as any).post = origPost;
        if (prevKey === undefined) delete process.env.PAYPROOF_SECRET_KEY;
        else process.env.PAYPROOF_SECRET_KEY = prevKey;
        if (prevDirect === undefined) delete process.env.TELEBIRR_DIRECT_ENABLED;
        else process.env.TELEBIRR_DIRECT_ENABLED = prevDirect;
      }
    });

    it('returns instant SHA-256 image-hash duplicate without calling PayProof and returns crop-OCR duplicate before slow PayProof completes', async () => {
      const prevKey = process.env.PAYPROOF_SECRET_KEY;
      const prevDirect = process.env.TELEBIRR_DIRECT_ENABLED;
      process.env.PAYPROOF_SECRET_KEY = 'sk_live_test_dummy_key';
      process.env.TELEBIRR_DIRECT_ENABLED = 'false';

      const receiptBuf = await buildTelebirrTestReceiptImage({
        width: 576,
        height: 1280,
        ref: 'DKC72WKDPF',
        amountText: '-6.00 (ETB)',
        format: 'jpeg',
      });

      const origAccFindMany = prisma.bankSettlementAccount.findMany;
      const origRecordFindFirst = prisma.verificationRecord.findFirst;
      const origDailyReportUpsert = prisma.dailyReport.upsert;
      const origPost = axios.post;

      let postCount = 0;
      (prisma.bankSettlementAccount as any).findMany = async () => [
        { bankName: 'TELEBIRR', accountNumber: '0940395625', accountHolderName: 'BEREKET TEREFE' },
      ];
      (prisma.verificationRecord as any).findFirst = async () => ({
        id: 'dup-fast',
        amount: 6,
        verifiedAt: new Date('2026-12-08T09:10:00Z'),
        createdAt: new Date('2026-12-08T09:10:00Z'),
        receivingAccount: '2519****5625',
      });
      (prisma.dailyReport as any).upsert = async () => ({});
      let postAborted = false;
      (axios as any).post = async (_url: string, _fd: any, cfg: any) => {
        postCount += 1;
        // Simulate a slow 5s PayProof upload/poll so crop-OCR dup pre-check must beat it
        await new Promise<void>((r) => {
          const t = setTimeout(r, 5000);
          cfg?.signal?.addEventListener('abort', () => {
            postAborted = true;
            clearTimeout(t);
            r();
          }, { once: true });
        });
        return { status: 201, headers: {}, data: { id: 999, status: 'PROCESSING' } };
      };

      try {
        const tStart = Date.now();
        const firstDup = await runImageVerification({
          buffer: receiptBuf,
          mimetype: 'image/jpeg',
          branchId: 'br-1',
          cashierId: 'user-1',
          organizationId: 'org-dup-fast',
          provider: 'TELEBIRR',
          skipQuota: true,
        });
        const firstElapsed = Date.now() - tStart;

        assert.strictEqual(firstDup.status, 409);
        assert.strictEqual(firstDup.result.status, 'FLAGGED_DUPLICATE');
        assert.strictEqual(firstDup.result.txnReference, 'DKC72WKDPF');
        assert.strictEqual(firstDup.result.skipCreditDeduction, true);
        assert.strictEqual(postAborted, true);
        assert(firstElapsed < 3500, `Crop-OCR dup precheck should finish well before 5s PayProof, took ${firstElapsed}ms`);

        // Second submission of the exact same image bytes hits SHA-256 image cache in <50ms with 0 new uploads
        const prevUploads = postCount;
        const tHash = Date.now();
        const hashDup = await runImageVerification({
          buffer: receiptBuf,
          mimetype: 'image/jpeg',
          branchId: 'br-1',
          cashierId: 'user-1',
          organizationId: 'org-dup-fast',
          provider: 'TELEBIRR',
          skipQuota: true,
        });
        const hashElapsed = Date.now() - tHash;

        assert.strictEqual(hashDup.status, 409);
        assert.strictEqual(hashDup.result.status, 'FLAGGED_DUPLICATE');
        assert.strictEqual(hashDup.result.skipCreditDeduction, true);
        assert.strictEqual(postCount, prevUploads);
        assert(hashElapsed < 100, `Hash cache hit took ${hashElapsed}ms`);
      } finally {
        (prisma.bankSettlementAccount as any).findMany = origAccFindMany;
        (prisma.verificationRecord as any).findFirst = origRecordFindFirst;
        (prisma.dailyReport as any).upsert = origDailyReportUpsert;
        (axios as any).post = origPost;
        if (prevKey === undefined) delete process.env.PAYPROOF_SECRET_KEY;
        else process.env.PAYPROOF_SECRET_KEY = prevKey;
        if (prevDirect === undefined) delete process.env.TELEBIRR_DIRECT_ENABLED;
        else process.env.TELEBIRR_DIRECT_ENABLED = prevDirect;
      }
    });

    it('fails fast on PayProof 12s timeout without falling through to a second PayProof call', async () => {
      const prevKey = process.env.PAYPROOF_SECRET_KEY;
      const prevDirect = process.env.TELEBIRR_DIRECT_ENABLED;
      process.env.PAYPROOF_SECRET_KEY = 'sk_live_test_dummy_key';
      process.env.TELEBIRR_DIRECT_ENABLED = 'false';

      const receiptBuf = await buildTelebirrTestReceiptImage({
        width: 576,
        height: 1280,
        ref: 'DKC72TIMEO',
        amountText: '-25.00 (ETB)',
        format: 'jpeg',
      });

      const origAccFindMany = prisma.bankSettlementAccount.findMany;
      const origRecordFindFirst = prisma.verificationRecord.findFirst;
      const origPost = axios.post;

      let postCount = 0;
      (prisma.bankSettlementAccount as any).findMany = async () => [
        { bankName: 'TELEBIRR', accountNumber: '0940395625', accountHolderName: 'BEREKET TEREFE' },
      ];
      (prisma.verificationRecord as any).findFirst = async () => null;
      (axios as any).post = async () => {
        postCount += 1;
        const err: any = new Error('timeout of 12000ms exceeded');
        err.code = 'ECONNABORTED';
        throw err;
      };

      try {
        const outcome = await runImageVerification({
          buffer: receiptBuf,
          mimetype: 'image/jpeg',
          branchId: 'br-1',
          cashierId: 'user-1',
          organizationId: 'org-timeout-test',
          provider: 'TELEBIRR',
          skipQuota: true,
        });

        assert.strictEqual(outcome.status, 502);
        assert.strictEqual(outcome.result.status, 'FAILED_UPSTREAM');
        assert.strictEqual(outcome.result.code, 'TIMEOUT');
        assert.strictEqual(postCount, 1);
      } finally {
        (prisma.bankSettlementAccount as any).findMany = origAccFindMany;
        (prisma.verificationRecord as any).findFirst = origRecordFindFirst;
        (axios as any).post = origPost;
        if (prevKey === undefined) delete process.env.PAYPROOF_SECRET_KEY;
        else process.env.PAYPROOF_SECRET_KEY = prevKey;
        if (prevDirect === undefined) delete process.env.TELEBIRR_DIRECT_ENABLED;
        else process.env.TELEBIRR_DIRECT_ENABLED = prevDirect;
      }
    });

    it('uses Ethio Telecom direct lookup as main path when TELEBIRR_DIRECT_ENABLED=true and skips PayProof', async () => {
      const prevKey = process.env.PAYPROOF_SECRET_KEY;
      const prevDirect = process.env.TELEBIRR_DIRECT_ENABLED;
      process.env.PAYPROOF_SECRET_KEY = 'sk_live_test_dummy_key';
      process.env.TELEBIRR_DIRECT_ENABLED = 'true';

      const receiptBuf = await buildTelebirrTestReceiptImage({
        width: 576,
        height: 1280,
        ref: 'DK91DIR777',
        amountText: '-150.00 (ETB)',
        format: 'jpeg',
      });

      const origBranchFindUnique = prisma.branch.findUnique;
      const origRecordFindFirst = prisma.verificationRecord.findFirst;
      const origRecordFindUnique = prisma.verificationRecord.findUnique;
      const origRecordUpsert = prisma.verificationRecord.upsert;
      const origDailyReportUpsert = prisma.dailyReport.upsert;
      const origTx = prisma.$transaction;
      const origGet = axios.get;
      const origPost = axios.post;

      let payproofPostCalled = false;
      (prisma.branch as any).findUnique = async () => ({
        id: 'br-1',
        organizationId: 'org-direct-main',
        organization: {
          id: 'org-direct-main',
          name: 'Direct Test Biz',
          bankSettlementAccounts: [
            {
              id: 'acc-1',
              bankName: 'TELEBIRR',
              accountNumber: '0940395625',
              accountHolderName: 'BEREKET TEREFE',
              isActive: true,
            },
          ],
        },
      });
      (prisma.verificationRecord as any).findFirst = async () => null;
      (prisma.verificationRecord as any).findUnique = async () => null;
      (prisma.verificationRecord as any).upsert = async ({ create }: any) => ({
        id: 'rec-direct-1',
        ...create,
      });
      (prisma.dailyReport as any).upsert = async () => ({});
      (prisma as any).$transaction = async (fn: any) => fn(prisma);

      (axios as any).get = async (url: string) => {
        if (url.includes('transactioninfo.ethiotelecom.et/receipt/DK91DIR777')) {
          return {
            status: 200,
            headers: {},
            data: `
              <html><body><table>
                <tr><td>Payer Name</td><td>TEST PAYER</td></tr>
                <tr><td>Payer Telebirr No</td><td>2519****1111</td></tr>
                <tr><td>Credited Party Name</td><td>BEREKET TEREFE</td></tr>
                <tr><td>Credited Party Account No</td><td>2519****5625</td></tr>
                <tr><td>Transaction Status</td><td>Completed</td></tr>
                <tr><td>Receipt No</td><td>DK91DIR777</td></tr>
                <tr><td>Settled Amount</td><td>150.00 Birr</td></tr>
              </table></body></html>
            `,
          };
        }
        throw new Error(`Unexpected GET ${url}`);
      };
      let payproofAborted = false;
      (axios as any).post = async (_url: string, _fd: any, cfg: any) => {
        payproofPostCalled = true;
        await new Promise<void>((r) => {
          const t = setTimeout(r, 3000);
          cfg?.signal?.addEventListener('abort', () => {
            payproofAborted = true;
            clearTimeout(t);
            r();
          }, { once: true });
        });
        return { status: 201, headers: {}, data: { id: 888, status: 'PROCESSING' } };
      };

      try {
        const outcome = await runImageVerification({
          buffer: receiptBuf,
          mimetype: 'image/jpeg',
          branchId: 'br-1',
          cashierId: 'user-1',
          organizationId: 'org-direct-main',
          provider: 'TELEBIRR',
          expectedAmount: 150,
          skipQuota: true,
        });

        assert.strictEqual(outcome.status, 200);
        assert.strictEqual(outcome.result.status, 'VERIFIED');
        assert.strictEqual(outcome.result.txnReference, 'DK91DIR777');
        assert.strictEqual(Number(outcome.result.amount), 150);
        // Direct lookup won immediately without waiting for slow PayProof fallback (aborted if started)
        if (payproofPostCalled) {
          assert.strictEqual(payproofAborted, true);
        }
      } finally {
        (prisma.branch as any).findUnique = origBranchFindUnique;
        (prisma.verificationRecord as any).findFirst = origRecordFindFirst;
        (prisma.verificationRecord as any).findUnique = origRecordFindUnique;
        (prisma.verificationRecord as any).upsert = origRecordUpsert;
        (prisma.dailyReport as any).upsert = origDailyReportUpsert;
        (prisma as any).$transaction = origTx;
        (axios as any).get = origGet;
        (axios as any).post = origPost;
        if (prevKey === undefined) delete process.env.PAYPROOF_SECRET_KEY;
        else process.env.PAYPROOF_SECRET_KEY = prevKey;
        if (prevDirect === undefined) delete process.env.TELEBIRR_DIRECT_ENABLED;
        else process.env.TELEBIRR_DIRECT_ENABLED = prevDirect;
      }
    });
  });
});
