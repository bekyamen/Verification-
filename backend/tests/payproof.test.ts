import '../src/polyfills';
import { describe, it } from 'node:test';
import assert from 'node:assert';
import axios from 'axios';
import {
  validateAndParseTelebirrData,
  validateAndParsePayProofData,
  phonesMatch,
  normalizePhone,
  uploadReceiptToPayProof,
  pollPayProofVerification,
  verifyTelebirrReceiptWithPayProof,
  verifyTelebirrReferenceViaPayProof,
  PayProofVerificationData,
} from '../src/services/payproof.service';
import { TelebirrVerifier } from '../src/services/telebirrVerifier';

describe('PayProof Telebirr Verification Service', () => {
  describe('phonesMatch & normalizePhone', () => {
    it('normalizes Ethiopian phone formats correctly', () => {
      assert.strictEqual(normalizePhone('251911223344'), '911223344');
      assert.strictEqual(normalizePhone('0911223344'), '911223344');
      assert.strictEqual(normalizePhone('0711223344'), '711223344');
      assert.strictEqual(normalizePhone('+251 91 122 3344'), '911223344');
    });

    it('matches masked Telebirr numbers against registered phone numbers', () => {
      // Receipt has 2519****1087, registered is 0912341087
      assert.strictEqual(phonesMatch('2519****1087', '0912341087'), true);
      assert.strictEqual(phonesMatch('2519****1087', '251912341087'), true);
      assert.strictEqual(phonesMatch('09****1087', '0912341087'), true);
    });

    it('rejects numbers with different endings', () => {
      assert.strictEqual(phonesMatch('2519****1087', '0912349999'), false);
    });
  });

  describe('validateAndParseTelebirrData - Bank Scope (TELEBIRR ONLY)', () => {
    it('strictly rejects non-Telebirr receipts (CBE)', () => {
      const cbeData: PayProofVerificationData = {
        id: 101,
        status: 'VERIFIED',
        bank_name: 'CBE',
        reference_number: 'FT2412345678',
        amount: 500,
      };

      const result = validateAndParseTelebirrData(cbeData);
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.verified, false);
      assert.strictEqual(result.status, 'INVALID_RECEIPT');
      assert.strictEqual(result.code, 'UNSUPPORTED_BANK');
      assert.match(result.message || '', /Only Telebirr receipts are supported/i);
    });

    it('strictly rejects other banks (AWASH, DASHEN, etc.)', () => {
      const awashData: PayProofVerificationData = {
        id: 102,
        status: 'VERIFIED',
        bank_name: 'AWASH',
        reference_number: 'AWA123456',
        amount: 250,
      };

      const result = validateAndParseTelebirrData(awashData);
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.code, 'UNSUPPORTED_BANK');
    });

    it('accepts valid Telebirr receipts', () => {
      const telebirrData: PayProofVerificationData = {
        id: 103,
        status: 'VERIFIED',
        bank_name: 'TELEBIRR',
        reference_number: 'DJ88KMM4K0',
        amount: 11.0,
        service_fee: 1.0,
        pdf_link_data: {
          settled_amount: 10.0,
          service_fee: 1.0,
          date: '08-10-2026 19:59:43',
          to_name: 'SADA',
          credited_party_account_no: '2519****1087',
          payer_name: 'ALEMAYEHU KEBEDE',
          payer_telebirr_no: '2519****5544',
        },
      };

      const result = validateAndParseTelebirrData(telebirrData, { maxAgeHours: 2000 });
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.verified, true);
      assert.strictEqual(result.status, 'VERIFIED');
      assert.strictEqual(result.provider, 'TELEBIRR');
      assert.strictEqual(result.reference, 'DJ88KMM4K0');
    });

    it('strictly rejects receipts older than max allowed age with RECEIPT_TOO_OLD', () => {
      const oldData: PayProofVerificationData = {
        id: 104,
        status: 'VERIFIED',
        bank_name: 'TELEBIRR',
        reference_number: 'DJ88KMM4K0',
        amount: 11.0,
        transaction_date: '2026-01-01T12:00:00Z',
        pdf_link_data: {
          settled_amount: 10.0,
          date: '01-01-2026 15:00:00',
        },
      };

      const result = validateAndParseTelebirrData(oldData, { maxAgeHours: 24 });
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.verified, false);
      assert.strictEqual(result.status, 'INVALID_RECEIPT');
      assert.strictEqual(result.code, 'RECEIPT_TOO_OLD');
      assert.match(result.message || '', /older than 24 hours/i);
    });
  });

  describe('validateAndParseTelebirrData - Settled Amount Trap', () => {
    it('uses settled_amount (10.00 ETB) and NOT debited total (11.00 ETB)', () => {
      const data: PayProofVerificationData = {
        id: 104,
        status: 'VERIFIED',
        bank_name: 'TELEBIRR',
        reference_number: 'DJ88KMM4K0',
        amount: 11.0, // Debited total including 1 ETB fee
        service_fee: 1.0,
        pdf_link_data: {
          settled_amount: 10.0, // Real received amount
          service_fee: 1.0,
          to_name: 'SADA',
        },
      };

      // When cashier/merchant expects 10.00 ETB
      const result = validateAndParseTelebirrData(data, { expectedAmount: 10.0 });
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.amount, 10.0);
      assert.strictEqual(result.settledAmount, 10.0);
      assert.strictEqual(result.totalDebitedAmount, 11.0);
      assert.strictEqual(result.serviceFee, 1.0);

      // If merchant expected 11.00 ETB, it should flag an AMOUNT_MISMATCH because settled is 10.00
      const mismatch = validateAndParseTelebirrData(data, { expectedAmount: 11.0 });
      assert.strictEqual(mismatch.success, false);
      assert.strictEqual(mismatch.status, 'AMOUNT_MISMATCH');
      assert.match(mismatch.message || '', /Amount mismatch/i);
    });

    it('handles floating point precision using integer cents', () => {
      const data: PayProofVerificationData = {
        id: 105,
        status: 'VERIFIED',
        bank_name: 'TELEBIRR',
        reference_number: 'DJ88KMM4K1',
        amount: 10.3,
        service_fee: 0.3,
        pdf_link_data: {
          settled_amount: 10.0,
        },
      };

      const result = validateAndParseTelebirrData(data, { expectedAmount: 10.0 });
      assert.strictEqual(result.success, true);
    });
  });

  describe('validateAndParseTelebirrData - Masked Beneficiary Matching', () => {
    const registered = [
      { accountNumber: '0912341087', accountHolderName: 'Sada Trading Enterprise' },
    ];

    it('verifies when masked phone number matches registered account', () => {
      const data: PayProofVerificationData = {
        id: 106,
        status: 'VERIFIED',
        bank_name: 'TELEBIRR',
        reference_number: 'DJ88KMM4K2',
        to_account: '2519****1087',
        to_name: 'Sada Trading',
        pdf_link_data: {
          settled_amount: 50.0,
          credited_party_account_no: '2519****1087',
          to_name: 'Sada Trading',
        },
      };

      const result = validateAndParseTelebirrData(data, {
        registeredAccounts: registered,
      });

      assert.strictEqual(result.success, true);
      assert.strictEqual(result.status, 'VERIFIED');
    });

    it('rejects when destination phone and beneficiary name do not match', () => {
      const data: PayProofVerificationData = {
        id: 107,
        status: 'VERIFIED',
        bank_name: 'TELEBIRR',
        reference_number: 'DJ88KMM4K3',
        to_account: '2519****9999',
        to_name: 'Completely Different Person',
        pdf_link_data: {
          settled_amount: 50.0,
          credited_party_account_no: '2519****9999',
          to_name: 'Completely Different Person',
        },
      };

      const result = validateAndParseTelebirrData(data, {
        registeredAccounts: registered,
      });

      assert.strictEqual(result.success, false);
      assert.strictEqual(result.status, 'ACCOUNT_NOT_REGISTERED');
      assert.strictEqual(result.code, 'ACCOUNT_NOT_REGISTERED');
      assert.match(result.message || '', /not registered to your company/i);
    });

    it('rejects when company has no registered accounts configured', () => {
      const data: PayProofVerificationData = {
        id: 107,
        status: 'VERIFIED',
        bank_name: 'TELEBIRR',
        amount: 300.0,
        reference_number: 'DGI00XTYQ8',
        to_account: '2519****1686',
        to_name: 'Letebrhan Haile Gezahagn',
        pdf_link_data: {
          settled_amount: 300.0,
          credited_party_account_no: '2519****1686',
          to_name: 'Letebrhan Haile Gezahagn',
          to_account: '2519****1686',
        },
      };

      // Empty registeredAccounts array (no account registered to company)
      const result = validateAndParseTelebirrData(data, {
        registeredAccounts: [],
      });

      assert.strictEqual(result.success, false);
      assert.strictEqual(result.verified, false);
      assert.strictEqual(result.status, 'ACCOUNT_NOT_REGISTERED');
      assert.strictEqual(result.code, 'ACCOUNT_NOT_REGISTERED');
      assert.strictEqual(result.receiverName, 'Letebrhan Haile Gezahagn');
      assert.strictEqual(result.receiverAccount, '2519****1686');
      assert.match(result.message || '', /Payment of ETB 300\.00 to "Letebrhan Haile Gezahagn" \(2519\*\*\*\*1686\) at TELEBIRR is not registered to your company/i);
      assert.match(result.message || '', /If this account is yours, add it in Accounts so future receipts can verify/i);
    });
  });

  describe('validateAndParseTelebirrData - Terminal Status Failures & Account Not Configured Fallback', () => {
    it('returns INVALID_RECEIPT when PayProof reports genuine FAILED status (not found)', () => {
      const data: PayProofVerificationData = {
        id: 108,
        status: 'FAILED',
        bank_name: 'TELEBIRR',
        reference_number: 'INVALID_REF',
        failure_reason: 'Transaction not found on Ethio Telecom portal',
      };

      const result = validateAndParseTelebirrData(data);
      assert.strictEqual(result.success, false);
      assert.strictEqual(result.status, 'INVALID_RECEIPT');
      assert.strictEqual(result.code, 'FAILED');
      assert.match(result.message || '', /not found/i);
    });

    it('successfully verifies when PayProof sets FAILED due to ACCOUNT_NOT_CONFIGURED but Ethio Telecom verified the receipt', () => {
      // Exact payload shape reported by the user
      const userPayload: PayProofVerificationData = {
        id: 4,
        status: 'FAILED',
        bank_name: 'TELEBIRR',
        amount: '11.0' as any,
        service_fee: '1.00' as any,
        reference_number: 'DJ88KMM4K0',
        transaction_date: '2026-10-08T16:59:43Z',
        admin_note:
          'ACCOUNT_NOT_CONFIGURED: Payment of ETB 10.00 to "SADA MUSSEIN ADAM" (2519****1087) at TELEBIRR is not registered to your company. If this account is yours, add it in Settings → Bank Accounts so future receipts can verify.',
        pdf_link_data: {
          amount: '10' as any,
          date: '08-10-2026 19:59:43',
          from_account: '2519****5625',
          from_name: 'bereket TEREFE AYELE',
          reference_number: 'DJ88KMM4K0',
          settled_amount: '10' as any,
          status: 'የክፍያ ዝርዝር/ Invoice details',
          to_account: '2519****1087',
          to_name: 'SADA MUSSEIN ADAM',
          total_amount_debited: '11' as any,
          total_paid_amount: '11' as any,
          transaction_fee: '1.00' as any,
          url: 'https://transactioninfo.ethiotelecom.et/receipt/DJ88KMM4K0',
        },
        ai_extracted_data: {
          step1_link_verification: {
            status: 'verified',
            url: 'https://transactioninfo.ethiotelecom.et/receipt/DJ88KMM4K0',
            receipt_data: {
              settled_amount: '10',
              reference_number: 'DJ88KMM4K0',
            },
          },
        },
      };

      const userRegisteredAccounts = [
        { accountNumber: '0932571087', accountHolderName: 'SADA' },
      ];

      const result = validateAndParseTelebirrData(userPayload, {
        expectedAmount: 10.0,
        registeredAccounts: userRegisteredAccounts,
        maxAgeHours: 2000,
      });

      assert.strictEqual(result.success, true);
      assert.strictEqual(result.verified, true);
      assert.strictEqual(result.status, 'VERIFIED');
      assert.strictEqual(result.amount, 10.0);
      assert.strictEqual(result.settledAmount, 10.0);
      assert.strictEqual(result.totalDebitedAmount, 11.0);
      assert.strictEqual(result.serviceFee, 1.0);
      assert.strictEqual(result.reference, 'DJ88KMM4K0');
      assert.strictEqual(result.receiverAccount, '2519****1087');
      assert.strictEqual(result.receiverName, 'SADA MUSSEIN ADAM');
      assert.strictEqual(result.senderName, 'bereket TEREFE AYELE');
    });
  });

  describe('End-to-End Upload, Polling & Validation Flow (Mocked HTTP)', () => {
    const originalPost = axios.post;
    const originalGet = axios.get;

    it('uploads image and polls through PENDING -> PROCESSING -> VERIFIED', async () => {
      process.env.PAYPROOF_SECRET_KEY = 'sk_live_test_dummy_key';
      process.env.PAYPROOF_BASE_URL = 'https://verifyitet.duckdns.org';

      let postCalled = false;
      let getCallCount = 0;

      // Mock axios.post
      (axios as any).post = async (url: string, _data: any, config: any) => {
        postCalled = true;
        assert.match(url, /\/api\/v1\/verifications\/$/);
        assert.strictEqual(config.headers.Authorization, 'Bearer sk_live_test_dummy_key');
        return {
          status: 201,
          headers: { 'x-request-id': 'req-upload-test-123' },
          data: { id: 777, status: 'PENDING' },
        };
      };

      // Mock axios.get
      (axios as any).get = async (url: string, config: any) => {
        getCallCount++;
        assert.match(url, /\/api\/v1\/verifications\/777\/$/);
        assert.strictEqual(config.headers.Authorization, 'Bearer sk_live_test_dummy_key');

        if (getCallCount === 1) {
          return {
            status: 200,
            headers: { 'x-request-id': 'req-poll-1' },
            data: { id: 777, status: 'PENDING' },
          };
        } else if (getCallCount === 2) {
          return {
            status: 200,
            headers: { 'x-request-id': 'req-poll-2' },
            data: { id: 777, status: 'PROCESSING' },
          };
        } else {
          return {
            status: 200,
            headers: { 'x-request-id': 'req-poll-3' },
            data: {
              verification: {
                id: 777,
                status: 'VERIFIED',
                bank_name: 'TELEBIRR',
                reference_number: 'DJ88KMM4K0',
                amount: 11.0,
                service_fee: 1.0,
                pdf_link_data: {
                  settled_amount: 10.0,
                  service_fee: 1.0,
                  to_name: 'SADA',
                },
              },
            },
          };
        }
      };

      try {
        const dummyBuffer = Buffer.from('fake-jpeg-data');
        const progressStages: string[] = [];

        const result = await verifyTelebirrReceiptWithPayProof(dummyBuffer, 'receipt.jpg', 'image/jpeg', {
          expectedAmount: 10.0,
          pollIntervalMs: 10,
          timeoutMs: 2000,
          onProgress: (stage) => progressStages.push(stage),
        });

        assert.strictEqual(postCalled, true);
        assert.strictEqual(getCallCount, 3);
        assert.strictEqual(result.success, true);
        assert.strictEqual(result.status, 'VERIFIED');
        assert.strictEqual(result.amount, 10.0);
        assert.strictEqual(result.settledAmount, 10.0);
        assert.strictEqual(result.reference, 'DJ88KMM4K0');
        assert.strictEqual(result.verificationId, 777);
        assert.strictEqual(result.requestId, 'req-poll-3');
        assert(progressStages.length >= 2);
      } finally {
        (axios as any).post = originalPost;
        (axios as any).get = originalGet;
      }
    });

    it('returns clear SUBSCRIPTION_EXPIRED error when PayProof responds with HTTP 402', async () => {
      process.env.PAYPROOF_SECRET_KEY = 'sk_live_test_dummy_key';
      process.env.PAYPROOF_BASE_URL = 'https://verifyitet.duckdns.org';

      const originalPost = axios.post;
      (axios as any).post = async () => {
        const err: any = new Error('Request failed with status code 402');
        err.response = { status: 402, data: { detail: 'Payment Required' } };
        throw err;
      };

      try {
        const dummyBuffer = Buffer.from('fake-data');
        const res = await verifyTelebirrReceiptWithPayProof(dummyBuffer, 'receipt.jpg', 'image/jpeg');
        assert.strictEqual(res.success, false);
        assert.strictEqual(res.status, 'FAILED_UPSTREAM');
        assert.strictEqual(res.code, 'SUBSCRIPTION_EXPIRED');
        assert.match(res.message || '', /subscription/i);
      } finally {
        (axios as any).post = originalPost;
      }
    });
  });

  describe('Telegram Formatter Output', () => {
    it('formats verified Telebirr receipt with Ethiopian calendar and relative time', async () => {
      const { formatVerificationResult } = await import('../src/telegram/formatter');
      const targetDate = new Date('2026-10-13T20:13:00.000Z'); // 23:13 in Africa/Addis_Ababa
      const verifyDate = new Date(targetDate.getTime() + (26 * 24 + 13) * 3600 * 1000 + 10 * 60 * 1000); // 26d 13h later

      const sampleResult = {
        status: 'VERIFIED',
        provider: 'TELEBIRR',
        txnReference: 'DJD2RP0ZNM',
        amount: 10,
        settledAmount: 10,
        receiverName: 'SADA',
        transactionDate: targetDate.toISOString(),
        verifiedAt: verifyDate.toISOString(),
      };

      const formatted = formatVerificationResult({ httpStatus: 200, result: sampleResult });

      assert(formatted.includes('✅ *Verified / ተረጋግጧል*'));
      assert(formatted.includes('🏦 `TELEBIRR`'));
      assert(formatted.includes('💰 *ETB 10*'));
      assert(formatted.includes('🔖 `DJD2RP0ZNM`'));
      assert(formatted.includes('👥 *SADA*'));
      assert(formatted.includes('📅 13 Oct 2026, 11:13 PM'));
      assert(formatted.includes('\\(ጥቅምት 3, 2019, 5:13 ከምሽት\\)'));
      assert(formatted.includes('26d 13h from verification'));
    });

    it('formats verified Telebirr receipt with cashier attribution for admin alert', async () => {
      const { formatVerificationResult, esc } = await import('../src/telegram/formatter');
      const sampleResult = {
        status: 'VERIFIED',
        provider: 'TELEBIRR',
        txnReference: 'DKC42WJ0PQ',
        amount: 11,
        settledAmount: 11,
        receiverName: 'SADA',
        transactionDate: '2026-11-22T19:51:00.000Z',
        verifiedAt: '2026-11-22T19:51:00.000Z',
      };

      const baseCard = formatVerificationResult({ httpStatus: 200, result: sampleResult });
      const cashierName = 'Abebe';
      const adminMessage =
        `${baseCard}\n\n` +
        `━━━━━━━━━━━━━━━━━━━\n` +
        `👤 *Cashier:* ${esc(cashierName)}`;

      assert(adminMessage.includes('🏦 `TELEBIRR`'));
      assert(adminMessage.includes('💰 *ETB 11*'));
      assert(adminMessage.includes('🔖 `DKC42WJ0PQ`'));
      assert(adminMessage.includes('👥 *SADA*'));
      assert(adminMessage.includes('👤 *Cashier:* Abebe'));
    });

    it('formats duplicate Telebirr receipt with English and Amharic owner details', async () => {
      const { buildDuplicateMessage } = await import('../src/utils/duplicateFormatter');
      const { formatVerificationResult } = await import('../src/telegram/formatter');

      const msg = buildDuplicateMessage({
        ownerName: 'Beki Plc',
        isoDate: '2026-11-19T12:59:08Z',
        amount: 5,
        receiverParty: 'SADA',
        transactionDate: '2026-11-19T12:49:03.000Z',
        verifiedAt: '2026-11-19T12:59:08.000Z',
      });

      assert(msg.includes('Already verified by Beki Plc at 2026-11-19T12:59:08Z. Amount confirmed correct: ETB 5.00.'));
      assert(msg.includes('ቀድሞውኑ በBeki Plc በ2026-11-19T12:59:08Z ተረጋግጧል። የመጠን ማረጋገጫ፦ ETB 5.00።'));
      assert(msg.includes('👥 SADA'));
      assert(msg.includes('📅 19 Nov 2026, 3:49 PM'));
      assert(msg.includes('10, 2019, 9:49 ከሰዓት'));

      const tgMsg = formatVerificationResult({
        httpStatus: 409,
        result: {
          status: 'FLAGGED_DUPLICATE',
          provider: 'TELEBIRR',
          txnReference: 'DKJ6DYX88K',
          amount: 5,
          settledAmount: 5,
          ownerName: 'Beki Plc',
          receiverParty: 'SADA',
          transactionDate: '2026-11-19T12:49:03.000Z',
          verifiedAt: '2026-11-19T12:59:08.000Z',
        },
      });

      assert(tgMsg.includes('Already verified by *Beki Plc* at `2026-11-19T12:59:08Z`\\. Amount confirmed correct: *ETB 5\\.00*\\.'));
      assert(tgMsg.includes('ቀድሞውኑ በ*Beki Plc* በ`2026-11-19T12:59:08Z` ተረጋግጧል\\. የመጠን ማረጋገጫ፦ *ETB 5\\.00*\\።'));
      assert(tgMsg.includes('👥 *SADA*'));
    });

    it('formats verified CBE receipt with receiver name (SADA) instead of masked account (1********0763)', async () => {
      const { formatVerificationResult, extractPartyName } = await import('../src/telegram/formatter');
      const targetDate = new Date('2026-11-26T15:14:00.000Z'); // 18:14 in Africa/Addis_Ababa
      const verifyDate = new Date(targetDate.getTime());

      const cbeResult = {
        status: 'VERIFIED',
        provider: 'CBE',
        txnReference: 'FT262996TDJF',
        amount: 10,
        settledAmount: 10,
        receivingAccount: '1********0763',
        receiverName: 'SADA',
        transactionDate: targetDate.toISOString(),
        verifiedAt: verifyDate.toISOString(),
      };

      assert.strictEqual(extractPartyName(cbeResult), 'SADA');

      const formatted = formatVerificationResult({ httpStatus: 200, result: cbeResult });

      assert(formatted.includes('✅ *Verified / ተረጋግጧል*'));
      assert(formatted.includes('🏦 `CBE`'));
      assert(formatted.includes('💰 *ETB 10*'));
      assert(formatted.includes('🔖 `FT262996TDJF`'));
      assert(formatted.includes('👥 *SADA*'));
      assert(!formatted.includes('👥 *1********0763*'));
      assert(formatted.includes('26 Nov 2026, 6:14 PM'));
    });

    it('extracts receiver name from accountHolderName when receiverName is not set and receivingAccount is masked', async () => {
      const { extractPartyName } = await import('../src/telegram/formatter');

      const cbeFallbackResult = {
        status: 'VERIFIED',
        provider: 'CBE',
        txnReference: 'FT262996TDJF',
        amount: 10,
        receivingAccount: '1********0763',
        accountHolderName: 'SADA',
      };

      assert.strictEqual(extractPartyName(cbeFallbackResult), 'SADA');
    });

    it('formats account not registered Telebirr receipt with English and Amharic instructions', async () => {
      const { formatVerificationResult } = await import('../src/telegram/formatter');
      const targetDate = new Date('2026-07-18T10:55:00.000Z'); // 1:55 PM in Africa/Addis_Ababa

      const result = {
        status: 'ACCOUNT_NOT_REGISTERED',
        code: 'ACCOUNT_NOT_REGISTERED',
        provider: 'TELEBIRR',
        txnReference: 'DGI00XTYQ8',
        amount: 300,
        settledAmount: 300,
        receiverName: 'Letebrhan Haile Gezahagn',
        to_name: 'Letebirhan',
        receiverAccount: '2519****1686',
        transactionDate: targetDate.toISOString(),
      };

      const formatted = formatVerificationResult({ httpStatus: 422, result });

      assert(formatted.includes('❌ *Account not registered — አካውንት አልተመዘገበም*'));
      assert(formatted.includes('Payment of ETB 300\\.00 to "Letebrhan Haile Gezahagn" \\(2519\\*\\*\\*\\*1686\\) at TELEBIRR is not registered to your company\\.'));
      assert(formatted.includes('If this account is yours, add it in Accounts so future receipts can verify\\.'));
      assert(formatted.includes('ክፍያው ትክክል ነው፣ ነገር ግን የመድረሻ ድርጅት አካውንት አልተመዘገበም። የእርስዎ Accounts ውስጥ ያክሉት።'));
      assert(formatted.includes('👥 *Letebirhan*'));
      assert(formatted.includes('📅 18 Jul 2026, 1:55 PM'));
      assert(formatted.includes('ሐምሌ 11, 2018, 7:55 ከሰዓት'));
      assert(formatted.includes('from verification'));
    });

    it('formats unreadable/invalid Telebirr receipt with clear bilingual retry prompt instead of fake/tampered warning', async () => {
      const { formatVerificationResult } = await import('../src/telegram/formatter');
      const formatted = formatVerificationResult({
        httpStatus: 422,
        result: {
          status: 'INVALID_RECEIPT',
          provider: 'TELEBIRR',
          txnReference: null,
          message: 'Telebirr receipt verification failed.',
        },
      });

      assert(formatted.includes("Couldn't read the receipt — ደረሰኙን ማንበብ አልቻልንም"));
      assert(formatted.includes("We couldn't read the payment details from this receipt\\. Upload a clearer photo showing the amount, date, and transaction ID — or forward the SMS text\\."));
      assert(formatted.includes('የክፍያ ዝርዝሩን ከዚህ ደረሰኝ ማንበብ አልቻልንም። መጠኑ፣ ቀኑ እና የግብይት ቁጥሩ የሚታዩበት ግልጽ ፎቶ ይላኩ — ወይም የSMS ጽሑፉን ያስተላልፉ።'));
      assert(!formatted.includes('RECEIPT NOT ACCEPTED'));
      assert(!formatted.includes('fake or tampered'));
    });
  });

  describe('Telebirr Reference Lookup & Failover via PayProof', () => {
    it('rejects invalid Telebirr reference format without calling PayProof', async () => {
      let postCalled = false;
      const originalPost = axios.post;
      (axios as any).post = async () => {
        postCalled = true;
        return {};
      };

      try {
        const res = await verifyTelebirrReferenceViaPayProof('bad ref!!');
        assert.strictEqual(postCalled, false);
        assert.strictEqual(res.verified, false);
        assert.strictEqual(res.status, 'INVALID_RECEIPT');
        assert.strictEqual(res.code, 'INVALID_REFERENCE');
      } finally {
        (axios as any).post = originalPost;
      }
    });

    it('uploads synthetic ref+URL JPEG with qr_payload and succeeds when PayProof returns official Ethio Telecom link data', async () => {
      process.env.PAYPROOF_SECRET_KEY = 'sk_live_test_dummy_key';
      process.env.PAYPROOF_BASE_URL = 'https://verifyitet.duckdns.org';

      let capturedMultipart = '';
      const originalPost = axios.post;
      const originalGet = axios.get;

      (axios as any).post = async (_url: string, body: any) => {
        if (typeof body?.getBuffer === 'function') {
          capturedMultipart = body.getBuffer().toString('utf8');
        }
        return {
          status: 201,
          headers: { 'x-request-id': 'req-ref-1' },
          data: { id: 901, status: 'PENDING' },
        };
      };

      (axios as any).get = async () => ({
        status: 200,
        headers: { 'x-request-id': 'req-ref-poll-1' },
        data: {
          id: 901,
          status: 'VERIFIED',
          bank_name: 'TELEBIRR',
          reference_number: 'DL484Q5S1Y',
          amount: 252.0,
          service_fee: 2.0,
          to_account: '2519****5625',
          to_name: 'bereket TEREFE AYELE',
          from_name: 'SADA MUSSEIN ADAM',
          transaction_date: '2026-12-04T18:15:33Z',
          pdf_link_data: {
            settled_amount: '250',
            to_account: '2519****5625',
            to_name: 'bereket TEREFE AYELE',
            from_name: 'SADA MUSSEIN ADAM',
            reference_number: 'DL484Q5S1Y',
          },
          ai_extracted_data: {
            step1_link_verification: { status: 'verified' },
          },
        },
      });

      try {
        const res = await verifyTelebirrReferenceViaPayProof(
          'https://transactioninfo.ethiotelecom.et/receipt/DL484Q5S1Y',
          {
            registeredAccounts: [{ accountNumber: '0940395625', accountHolderName: 'Bereket Terefe' }],
            pollIntervalMs: 10,
            timeoutMs: 2000,
          }
        );

        assert.strictEqual(res.verified, true);
        assert.strictEqual(res.status, 'VERIFIED');
        assert.strictEqual(res.amount, 250);
        assert.strictEqual(res.reference, 'DL484Q5S1Y');
        assert.strictEqual(res.receiverAccount, '2519****5625');
        assert(capturedMultipart.includes('name="qr_payload"'));
        assert(capturedMultipart.includes('https://transactioninfo.ethiotelecom.et/receipt/DL484Q5S1Y'));
      } finally {
        (axios as any).post = originalPost;
        (axios as any).get = originalGet;
      }
    });

    it('fails closed when PayProof verifies without official Ethio Telecom link data', async () => {
      process.env.PAYPROOF_SECRET_KEY = 'sk_live_test_dummy_key';
      process.env.PAYPROOF_BASE_URL = 'https://verifyitet.duckdns.org';

      const originalPost = axios.post;
      const originalGet = axios.get;

      (axios as any).post = async () => ({
        status: 201,
        headers: { 'x-request-id': 'req-ref-2' },
        data: { id: 902, status: 'PENDING' },
      });

      (axios as any).get = async () => ({
        status: 200,
        headers: { 'x-request-id': 'req-ref-poll-2' },
        data: {
          id: 902,
          status: 'VERIFIED',
          bank_name: 'TELEBIRR',
          reference_number: 'DL484Q5S1Y',
          amount: 250,
          to_account: '2519****5625',
        },
      });

      try {
        const res = await verifyTelebirrReferenceViaPayProof('DL484Q5S1Y', {
          pollIntervalMs: 10,
          timeoutMs: 2000,
        });

        assert.strictEqual(res.verified, false);
        assert.strictEqual(res.status, 'INVALID_RECEIPT');
        assert.strictEqual(res.code, 'LINK_VERIFICATION_MISSING');
      } finally {
        (axios as any).post = originalPost;
        (axios as any).get = originalGet;
      }
    });

    it('TelebirrVerifier fails over to PayProof when direct portal is network-blocked', async () => {
      let failureRecorded = false;
      let payproofCalledWithRef = '';

      const verifier = new TelebirrVerifier({
        isDirectAvailable: () => true,
        isPayProofEnabled: () => true,
        recordDirectFailure: () => {
          failureRecorded = true;
        },
        recordDirectSuccess: () => {},
        verifyDirect: async () => {
          const err: any = new Error('Telebirr server unreachable (ECONNABORTED).');
          err.isNetworkBlocked = true;
          err.statusCode = 502;
          throw err;
        },
        verifyPayProof: async (ref) => {
          payproofCalledWithRef = ref;
          return {
            success: true,
            verified: true,
            status: 'VERIFIED',
            provider: 'TELEBIRR',
            reference: 'DL484Q5S1Y',
            txnReference: 'DL484Q5S1Y',
            amount: 250,
            settledAmount: 250,
            currency: 'ETB',
            receiverAccount: '2519****5625',
            receiverName: 'bereket TEREFE AYELE',
            senderName: 'SADA MUSSEIN ADAM',
            transactionDate: new Date('2026-12-04T18:15:33.000Z'),
          };
        },
      });

      const res = await verifier.verify({
        provider: 'TELEBIRR',
        txnReference: 'DL484Q5S1Y',
        branchId: 'branch-1',
        cashierId: 'cashier-1',
        registeredAccounts: [{ accountNumber: '0940395625', accountHolderName: 'Bereket Terefe' } as any],
      });

      assert.strictEqual(failureRecorded, true);
      assert.strictEqual(payproofCalledWithRef, 'DL484Q5S1Y');
      assert.strictEqual(res.status, 'VERIFIED');
      assert.strictEqual(res.amountExtracted, 250);
      assert.strictEqual(res.reference, 'DL484Q5S1Y');
      assert.strictEqual(res.receiverAccount, '2519****5625');
      assert.strictEqual(res.payerName, 'SADA MUSSEIN ADAM');
    });

    it('TelebirrVerifier routes straight to PayProof when direct portal is already paused', async () => {
      let directCalled = false;
      let payproofCalled = false;

      const verifier = new TelebirrVerifier({
        isDirectAvailable: () => false,
        isPayProofEnabled: () => true,
        recordDirectFailure: () => {},
        recordDirectSuccess: () => {},
        verifyDirect: async () => {
          directCalled = true;
          return null;
        },
        verifyPayProof: async () => {
          payproofCalled = true;
          return {
            success: true,
            verified: true,
            status: 'VERIFIED',
            provider: 'TELEBIRR',
            reference: 'DL484Q5S1Y',
            txnReference: 'DL484Q5S1Y',
            amount: 250,
            settledAmount: 250,
            currency: 'ETB',
          };
        },
      });

      const res = await verifier.verify({
        provider: 'TELEBIRR',
        txnReference: 'DL484Q5S1Y',
        branchId: 'branch-1',
        cashierId: 'cashier-1',
        registeredAccounts: [{ accountNumber: '0940395625', accountHolderName: 'Bereket Terefe' } as any],
      });

      assert.strictEqual(directCalled, false);
      assert.strictEqual(payproofCalled, true);
      assert.strictEqual(res.status, 'VERIFIED');
      assert.strictEqual(res.amountExtracted, 250);
    });
  });

  describe('Awash Bank via PayProof & CBE/BOA Strict Exclusion', () => {
    it('validates PayProof Awash Bank lookup response against masked Awash settlement account', () => {
      const awashPayload: PayProofVerificationData = {
        id: 253,
        status: 'FAILED',
        bank_name: 'AWASH',
        reference_number: '260811134936338',
        amount: '100000' as any,
        service_fee: '6.9' as any,
        transaction_date: '2026-08-11T10:49:37Z',
        to_account: '01320******500',
        to_name: 'TIGIST GETACHEW ALI',
        from_name: 'YORDANOS LULU KIBRET',
        from_account: '01347******4600/BANK',
        step1_link_verified: true,
        step1_link_url: 'https://awashpay.awashbank.com:8225/-2KG6ZBSP3M-5J17WH',
        pdf_link_data: {
          settled_amount: '100000' as any,
          reference_number: '260811134936338',
          to_account: '01320******500',
          to_name: 'TIGIST GETACHEW ALI',
          transaction_date: '2026-08-11 13:49:37',
        },
        ai_extracted_data: {
          bank_name: 'Awash Bank',
          step1_link_verification: { status: 'verified' },
        },
      };

      const okRes = validateAndParsePayProofData(awashPayload, {
        allowedProviders: ['TELEBIRR', 'AWASH'],
        registeredAccounts: [
          { bankName: 'AWASH', accountNumber: '01320123456500', accountHolderName: 'Tigist Getachew Ali' },
        ],
      });
      assert.strictEqual(okRes.verified, true);
      assert.strictEqual(okRes.status, 'VERIFIED');
      assert.strictEqual(okRes.provider, 'AWASH');
      assert.strictEqual(okRes.amount, 100000);
      assert.strictEqual(okRes.reference, '260811134936338');

      const mismatchRes = validateAndParsePayProofData(awashPayload, {
        allowedProviders: ['AWASH'],
        registeredAccounts: [
          { bankName: 'AWASH', accountNumber: '01399999999999', accountHolderName: 'Another Account' },
        ],
      });
      assert.strictEqual(mismatchRes.verified, false);
      assert.strictEqual(mismatchRes.status, 'ACCOUNT_NOT_REGISTERED');
    });

    it('strictly rejects CBE and Bank of Abyssinia (BOA) even when PayProof allows Telebirr, Awash, Dashen, and CBE Birr', () => {
      for (const bankName of ['CBE', 'Commercial Bank of Ethiopia', 'BOA', 'Bank of Abyssinia']) {
        const res = validateAndParsePayProofData(
          {
            id: 500,
            status: 'VERIFIED',
            bank_name: bankName,
            reference_number: 'FT2612345678',
            amount: 500,
          },
          { allowedProviders: ['TELEBIRR', 'AWASH', 'DASHEN', 'CBE_BIRR'] }
        );
        assert.strictEqual(res.verified, false);
        assert.strictEqual(res.code, 'UNSUPPORTED_BANK');
      }
    });

    it('validates PayProof CBE Birr lookup response against registered CBE Birr wallet', () => {
      const cbeBirrPayload: PayProofVerificationData = {
        id: 261,
        status: 'VERIFIED',
        bank_name: 'CBE_BIRR',
        reference_number: 'CBB9988771',
        amount: '300' as any,
        transaction_date: '2026-12-04T16:00:00Z',
        to_account: '2519****5678',
        to_name: 'ADDIS TRADING PLC',
        from_name: 'MEKONNEN ABEBE',
        step1_link_verified: true,
        pdf_link_data: {
          settled_amount: '300' as any,
          reference_number: 'CBB9988771',
          credit_account: '2519****5678',
          to_name: 'ADDIS TRADING PLC',
        },
        ai_extracted_data: {
          bank_name: 'CBE Birr',
          step1_link_verification: { status: 'verified' },
        },
      };

      const okRes = validateAndParsePayProofData(cbeBirrPayload, {
        allowedProviders: ['TELEBIRR', 'AWASH', 'DASHEN', 'CBE_BIRR'],
        registeredAccounts: [
          { bankName: 'CBE_BIRR', accountNumber: '0912345678', accountHolderName: 'Addis Trading PLC' },
        ],
      });
      assert.strictEqual(okRes.verified, true);
      assert.strictEqual(okRes.status, 'VERIFIED');
      assert.strictEqual(okRes.provider, 'CBE_BIRR');
      assert.strictEqual(okRes.amount, 300);
      assert.strictEqual(okRes.reference, 'CBB9988771');

      const wrongWalletRes = validateAndParsePayProofData(cbeBirrPayload, {
        allowedProviders: ['CBE_BIRR'],
        registeredAccounts: [
          { bankName: 'CBE_BIRR', accountNumber: '0999999999', accountHolderName: 'Other Merchant' },
        ],
      });
      assert.strictEqual(wrongWalletRes.verified, false);
      assert.strictEqual(wrongWalletRes.status, 'ACCOUNT_NOT_REGISTERED');
    });

    it('validates PayProof Dashen Bank lookup response against registered Dashen account', () => {
      const dashenPayload: PayProofVerificationData = {
        id: 260,
        status: 'VERIFIED',
        bank_name: 'DASHEN',
        reference_number: '3102612040001234',
        amount: '1500' as any,
        service_fee: '5.0' as any,
        transaction_date: '2026-12-04T15:00:00Z',
        to_account: '5001******12',
        to_name: 'ADDIS TRADING PLC',
        from_name: 'ABRAHAM TESFAYE',
        from_account: '5002******89',
        step1_link_verified: true,
        pdf_link_data: {
          settled_amount: '1495' as any,
          reference_number: '3102612040001234',
          to_account: '5001******12',
          to_name: 'ADDIS TRADING PLC',
        },
        ai_extracted_data: {
          bank_name: 'Dashen Bank',
          step1_link_verification: { status: 'verified' },
        },
      };

      const okRes = validateAndParsePayProofData(dashenPayload, {
        allowedProviders: ['TELEBIRR', 'AWASH', 'DASHEN'],
        registeredAccounts: [
          { bankName: 'DASHEN', accountNumber: '500123456712', accountHolderName: 'Addis Trading PLC' },
        ],
      });
      assert.strictEqual(okRes.verified, true);
      assert.strictEqual(okRes.status, 'VERIFIED');
      assert.strictEqual(okRes.provider, 'DASHEN');
      assert.strictEqual(okRes.amount, 1495);
      assert.strictEqual(okRes.reference, '3102612040001234');

      const wrongAccRes = validateAndParsePayProofData(dashenPayload, {
        allowedProviders: ['DASHEN'],
        registeredAccounts: [
          { bankName: 'DASHEN', accountNumber: '500999999999', accountHolderName: 'Other Business' },
        ],
      });
      assert.strictEqual(wrongAccRes.verified, false);
      assert.strictEqual(wrongAccRes.status, 'ACCOUNT_NOT_REGISTERED');
    });

    it('pollPayProofVerification waits for official portal link_fetching instead of exiting early on is_duplicate', async () => {
      process.env.PAYPROOF_SECRET_KEY = 'sk_live_test_dummy_key';
      process.env.PAYPROOF_BASE_URL = 'https://verifyitet.duckdns.org';

      let polls = 0;
      const originalGet = axios.get;
      (axios as any).get = async () => {
        polls++;
        if (polls === 1) {
          return {
            status: 200,
            headers: {},
            data: {
              id: 253,
              status: 'PROCESSING',
              is_duplicate: true,
              step1_link_verified: false,
              pdf_link_data: null,
            },
          };
        }
        return {
          status: 200,
          headers: {},
          data: {
            id: 253,
            status: 'FAILED',
            is_duplicate: true,
            step1_link_verified: true,
            pdf_link_data: {
              reference_number: '260811134936338',
              settled_amount: '100000',
            },
          },
        };
      };

      try {
        const res = await pollPayProofVerification(253, { intervalMs: 5, timeoutMs: 2000 });
        assert.strictEqual(polls, 2);
        assert.strictEqual(res.data.step1_link_verified, true);
        assert.strictEqual(res.data.pdf_link_data?.reference_number, '260811134936338');
      } finally {
        (axios as any).get = originalGet;
      }
    });

    it('short-circuits polling completely when upload response already contains terminal official portal data', async () => {
      process.env.PAYPROOF_SECRET_KEY = 'sk_live_test_dummy_key';
      process.env.PAYPROOF_BASE_URL = 'https://verifyitet.duckdns.org';

      const originalPost = axios.post;
      const originalGet = axios.get;
      let getCalled = false;

      (axios as any).post = async () => ({
        status: 201,
        headers: { 'x-request-id': 'req-fast-upload' },
        data: {
          id: 901,
          status: 'VERIFIED',
          bank_name: 'TELEBIRR',
          reference_number: 'FASTREF01',
          pdf_link_data: {
            settled_amount: 250,
            to_name: 'Bereket Terefe',
          },
        },
      });
      (axios as any).get = async () => {
        getCalled = true;
        throw new Error('Should not poll when upload already returned terminal data');
      };

      try {
        const result = await verifyTelebirrReceiptWithPayProof(Buffer.from('fake'), 'fast.jpg', 'image/jpeg', {
          expectedAmount: 250,
          skipResize: true,
        });
        assert.strictEqual(getCalled, false);
        assert.strictEqual(result.status, 'VERIFIED');
        assert.strictEqual(result.reference, 'FASTREF01');
        assert.strictEqual(result.settledAmount, 250);
      } finally {
        (axios as any).post = originalPost;
        (axios as any).get = originalGet;
      }
    });

    it('TelebirrVerifier caps hung direct portal requests and fails over promptly to PayProof', async () => {
      const prevTimeout = process.env.TELEBIRR_DIRECT_TIMEOUT_MS;
      process.env.TELEBIRR_DIRECT_TIMEOUT_MS = '1500';
      let failureRecorded = false;
      let payproofCalled = false;

      const verifier = new TelebirrVerifier({
        isDirectAvailable: () => true,
        isPayProofEnabled: () => true,
        recordDirectFailure: () => {
          failureRecorded = true;
        },
        recordDirectSuccess: () => {},
        verifyDirect: async () => new Promise(() => {}), // hangs forever unless capped
        verifyPayProof: async () => {
          payproofCalled = true;
          return {
            success: true,
            verified: true,
            status: 'VERIFIED',
            provider: 'TELEBIRR',
            reference: 'HUNG001',
            txnReference: 'HUNG001',
            amount: 100,
            settledAmount: 100,
            currency: 'ETB',
            receiverAccount: '2519****5625',
            receiverName: 'Bereket Terefe',
          };
        },
      });

      const t0 = Date.now();
      try {
        const res = await verifier.verify({
          provider: 'TELEBIRR',
          txnReference: 'HUNG001',
          branchId: 'branch-1',
          cashierId: 'cashier-1',
          registeredAccounts: [{ accountNumber: '0940395625', accountHolderName: 'Bereket Terefe' } as any],
        });
        assert.strictEqual(failureRecorded, true);
        assert.strictEqual(payproofCalled, true);
        assert.strictEqual(res.status, 'VERIFIED');
        assert(Date.now() - t0 < 2500, 'Failover should finish promptly within ~1.5s cap');
      } finally {
        if (prevTimeout === undefined) delete process.env.TELEBIRR_DIRECT_TIMEOUT_MS;
        else process.env.TELEBIRR_DIRECT_TIMEOUT_MS = prevTimeout;
      }
    });
  });
});
