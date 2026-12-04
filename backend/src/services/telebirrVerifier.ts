/**
 * telebirrVerifier.ts
 *
 * Standalone Telebirr provider verifier, extracted from verificationEngine.ts
 * for clarity. Implements the ProviderVerifier interface.
 */

import { ProviderVerifier, VerificationRequest, ProviderVerificationResult } from './verificationEngine';
import {
  verifyTelebirr,
  directTelebirrAvailable,
  recordDirectTelebirrFailure,
  recordDirectTelebirrSuccess,
} from './verifyTelebirr';
import {
  verifyTelebirrReferenceViaPayProof,
  PayProofVerificationResult,
} from './payproof.service';
import logger from '../utils/logger';

/** Normalize an Ethiopian phone number to its 9-digit core (no prefix). */
function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.startsWith('2519') || digits.startsWith('2517')) return digits.slice(3);
  if (digits.startsWith('09') || digits.startsWith('07')) return digits.slice(1);
  return digits;
}

/** Check if two phone strings refer to the same subscriber. */
function phonesMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  const na = normalizePhone(a);
  const nb = normalizePhone(b);
  if (na === nb) return true;

  function maskedFits(masked: string, full: string): boolean {
    const starIdx = masked.indexOf('*');
    if (starIdx === -1) return false;
    const prefix = normalizePhone(masked.slice(0, starIdx));
    const lastStarIdx = masked.lastIndexOf('*');
    const suffix = masked.slice(lastStarIdx + 1).replace(/\D/g, '');
    const fullNorm = full.replace(/\D/g, '');
    const prefixNorm = prefix.replace(/\D/g, '');
    const prefixOk = prefixNorm.length === 0 || fullNorm.startsWith(prefixNorm) || fullNorm.endsWith(prefixNorm);
    const suffixOk = suffix.length === 0 || fullNorm.endsWith(suffix);
    return prefixOk && suffixOk;
  }

  if (a.includes('*') && maskedFits(a, nb)) return true;
  if (b.includes('*') && maskedFits(b, na)) return true;

  const visibleA = a.replace(/\*/g, '').replace(/\D/g, '');
  const visibleB = b.replace(/\*/g, '').replace(/\D/g, '');
  if (visibleA && nb.endsWith(visibleA)) return true;
  if (visibleB && na.endsWith(visibleB)) return true;
  return false;
}

function defaultIsPayProofConfigured(): boolean {
  return Boolean(process.env.PAYPROOF_API_KEY?.trim() || process.env.PAYPROOF_SECRET_KEY?.trim());
}

function mapPayProofToProviderResult(
  ppResult: PayProofVerificationResult,
  fallbackRef: string
): ProviderVerificationResult {
  const statusMap: Record<PayProofVerificationResult['status'], ProviderVerificationResult['status']> = {
    VERIFIED: 'VERIFIED',
    AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
    INVALID_RECEIPT: 'INVALID_RECEIPT',
    FAILED_UPSTREAM: 'FAILED_UPSTREAM',
    WRONG_RECEIVER: 'WRONG_RECEIVER',
    FLAGGED_DUPLICATE: 'FLAGGED_DUPLICATE',
    ACCOUNT_NOT_REGISTERED: 'ACCOUNT_NOT_REGISTERED',
  };

  return {
    status: statusMap[ppResult.status] ?? 'FAILED_UPSTREAM',
    amountExtracted: ppResult.settledAmount || ppResult.amount || 0,
    payerName: ppResult.senderName || undefined,
    receiverAccount: ppResult.receiverAccount || undefined,
    receiverName: ppResult.receiverName || ppResult.to_name || undefined,
    senderAccount: ppResult.senderPhone || undefined,
    date: ppResult.transactionDate,
    reference: ppResult.reference || ppResult.txnReference || fallbackRef,
    code: ppResult.code,
    message: ppResult.message,
  };
}

export interface TelebirrVerifierDeps {
  verifyDirect?: typeof verifyTelebirr;
  verifyPayProof?: typeof verifyTelebirrReferenceViaPayProof;
  isDirectAvailable?: typeof directTelebirrAvailable;
  recordDirectFailure?: typeof recordDirectTelebirrFailure;
  recordDirectSuccess?: typeof recordDirectTelebirrSuccess;
  isPayProofEnabled?: () => boolean;
}

export class TelebirrVerifier implements ProviderVerifier {
  private readonly verifyDirect: typeof verifyTelebirr;
  private readonly verifyPayProof: typeof verifyTelebirrReferenceViaPayProof;
  private readonly isDirectAvailable: typeof directTelebirrAvailable;
  private readonly recordDirectFailure: typeof recordDirectTelebirrFailure;
  private readonly recordDirectSuccess: typeof recordDirectTelebirrSuccess;
  private readonly isPayProofEnabled: () => boolean;

  constructor(deps?: TelebirrVerifierDeps) {
    this.verifyDirect = deps?.verifyDirect ?? verifyTelebirr;
    this.verifyPayProof = deps?.verifyPayProof ?? verifyTelebirrReferenceViaPayProof;
    this.isDirectAvailable = deps?.isDirectAvailable ?? directTelebirrAvailable;
    this.recordDirectFailure = deps?.recordDirectFailure ?? recordDirectTelebirrFailure;
    this.recordDirectSuccess = deps?.recordDirectSuccess ?? recordDirectTelebirrSuccess;
    this.isPayProofEnabled = deps?.isPayProofEnabled ?? defaultIsPayProofConfigured;
  }

  private async verifyViaPayProof(payload: VerificationRequest): Promise<ProviderVerificationResult> {
    const ppResult = await this.verifyPayProof(payload.txnReference!, {
      registeredAccounts: payload.registeredAccounts,
    });
    return mapPayProofToProviderResult(ppResult, payload.txnReference!);
  }

  async verify(payload: VerificationRequest): Promise<ProviderVerificationResult> {
    const registeredAccounts = payload.registeredAccounts || [];
    if (registeredAccounts.length === 0) {
      return {
        status: 'INVALID_RECEIPT',
        amountExtracted: 0,
        message: 'No registered Telebirr accounts found for this organization. Cannot verify.',
      };
    }

    if (!payload.txnReference) {
      return { status: 'INVALID_RECEIPT', amountExtracted: payload.amount || 0, message: 'Missing Telebirr transaction reference.' };
    }

    if (!this.isDirectAvailable() && this.isPayProofEnabled()) {
      logger.info(`[TelebirrVerifier] Direct Ethio Telecom portal unavailable; verifying '${payload.txnReference}' via PayProof`);
      return this.verifyViaPayProof(payload);
    }

    try {
      const directCapMs = Math.min(
        10_000,
        Math.max(1_500, Number(process.env.TELEBIRR_DIRECT_TIMEOUT_MS ?? 4_000) || 4_000)
      );
      const res = this.isPayProofEnabled()
        ? await (() => {
            let timer: NodeJS.Timeout | undefined;
            const timeoutPromise = new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                const err: any = new Error(
                  `Telebirr direct portal timed out after ${directCapMs}ms (ETIMEDOUT).`
                );
                err.isNetworkBlocked = true;
                err.statusCode = 504;
                reject(err);
              }, directCapMs);
            });
            return Promise.race([this.verifyDirect(payload.txnReference), timeoutPromise]).finally(() => {
              if (timer) clearTimeout(timer);
            });
          })()
        : await this.verifyDirect(payload.txnReference);
      if (!res) {
        if (this.isPayProofEnabled()) {
          logger.warn(`[TelebirrVerifier] Direct Telebirr returned empty data for '${payload.txnReference}'; failing over to PayProof`);
          return this.verifyViaPayProof(payload);
        }
        return { status: 'FAILED_UPSTREAM', amountExtracted: 0, message: 'Telebirr verification returned no data.' };
      }

      this.recordDirectSuccess();

      const txStatusRaw = (res.transactionStatus || '').trim();
      if (txStatusRaw && /fail|cancel|declin|revers|pending|unpaid|error|reject/i.test(txStatusRaw)) {
        return {
          status: 'INVALID_RECEIPT',
          amountExtracted: 0,
          reference: res.receiptNo || payload.txnReference,
          transactionStatus: txStatusRaw,
          message: `Telebirr transaction status is "${txStatusRaw}" (not completed).`,
        };
      }

      // Try settledAmount first, then totalPaidAmount (some Telebirr page variants)
      const scrapedSettled = res.settledAmount ? parseFloat(res.settledAmount.replace(/,/g, '')) : 0;
      const scrapedTotal = res.totalPaidAmount ? parseFloat(res.totalPaidAmount.replace(/,/g, '')) : 0;
      const parsedAmount = scrapedSettled > 0 ? scrapedSettled : scrapedTotal;
      const receiverPhone = res.creditedPartyAccountNo;
      const receiverName = res.creditedPartyName;

      // ── Freshness check: reject old receipts on the direct portal path ──
      const envAge = process.env.RECEIPT_MAX_AGE_HOURS;
      const maxAgeHours = envAge !== undefined ? Number(envAge) : 0;
      let txDate: Date | undefined;
      if (res.paymentDate) {
        const m = res.paymentDate.match(/(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})/);
        if (m) {
          const [, dd, mm, yyyy, hh, min, ss] = m;
          const eatDate = new Date(`${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}+03:00`);
          if (!isNaN(eatDate.getTime())) txDate = eatDate;
        } else {
          const d = new Date(res.paymentDate);
          if (!isNaN(d.getTime())) txDate = d;
        }
      }

      if (maxAgeHours > 0 && txDate) {
        const ageMs = Date.now() - txDate.getTime();
        const maxAgeMs = maxAgeHours * 60 * 60 * 1000;
        if (ageMs > maxAgeMs) {
          logger.warn(
            `[TelebirrVerifier] Telebirr receipt ${payload.txnReference} is older than max allowed age (${maxAgeHours}h): ${txDate.toISOString()}`
          );
          return {
            status: 'INVALID_RECEIPT',
            amountExtracted: parsedAmount > 0 ? parsedAmount : (payload.amount || 0),
            reference: res.receiptNo || payload.txnReference,
            receiverAccount: receiverPhone || undefined,
            payerName: res.payerName,
            date: txDate,
            message: `Receipt is older than ${maxAgeHours} hours (${Math.round(ageMs / (3600 * 1000))} hours old).`,
          };
        }
      }

      logger.info(
        `[TelebirrVerifier] scraped settledAmount="${res.settledAmount}" → parsedAmount=${parsedAmount}, ` +
        `totalPaidAmount="${res.totalPaidAmount}", payload.amount=${payload.amount}`
      );

      // ── Match receiver: phone → name → OCR phone → OCR name ──────────────
      let matchedAccount = registeredAccounts.find((acc) =>
        phonesMatch(receiverPhone, acc.accountNumber)
      );

      let matchedByName = false;
      if (!matchedAccount && receiverName) {
        const rWords = receiverName.toUpperCase().split(/\s+/).filter((w) => w.length > 1);
        matchedAccount = registeredAccounts.find((acc) => {
          if (!acc.accountHolderName) return false;
          const aWords = acc.accountHolderName.toUpperCase().split(/\s+/).filter((w) => w.length > 1);
          return rWords.some((w) => aWords.includes(w)) || aWords.some((w) => rWords.includes(w));
        });
        if (matchedAccount) matchedByName = true;
      }

      let matchedByOcr = false;
      if (!matchedAccount && payload.rawText) {
        const ocrDigits = payload.rawText.replace(/\D/g, '');
        matchedAccount = registeredAccounts.find((acc) => {
          const normalized = normalizePhone(acc.accountNumber);
          if (normalized.length >= 7 && ocrDigits.includes(normalized)) return true;
          const full = acc.accountNumber.replace(/\D/g, '');
          if (full.length >= 9 && ocrDigits.includes(full)) return true;
          return false;
        });
        if (matchedAccount) {
          matchedByOcr = true;
          logger.info(`[TelebirrVerifier] Matched account by phone in OCR text → ${matchedAccount.accountNumber}`);
        }
      }

      let matchedByOcrName = false;
      if (!matchedAccount && payload.rawText) {
        const ocrUpper = payload.rawText.toUpperCase();
        matchedAccount = registeredAccounts.find((acc) => {
          if (!acc.accountHolderName) return false;
          const aWords = acc.accountHolderName.toUpperCase().split(/\s+/).filter((w) => w.length > 2);
          return aWords.some((w) => ocrUpper.includes(w));
        });
        if (matchedAccount) {
          matchedByOcrName = true;
          logger.info(
            `[TelebirrVerifier] Matched account by holder name in OCR text → ${matchedAccount.accountNumber} (${matchedAccount.accountHolderName})`
          );
        }
      }

      if (!matchedAccount) {
        logger.warn(
          `[TelebirrVerifier] Receiver phone "${receiverPhone}" / name "${receiverName}" did not match any registered accounts: ` +
            registeredAccounts.map((a) => `${a.accountNumber} (${a.accountHolderName})`).join(', ')
        );
        const receiverNameStr = receiverName || (res.creditedPartyName || 'Unknown');
        const cleanAmt = parsedAmount > 0 ? parsedAmount.toFixed(2) : (payload.amount || 0).toFixed(2);

        return {
          status: 'ACCOUNT_NOT_REGISTERED',
          code: 'ACCOUNT_NOT_REGISTERED',
          amountExtracted: parsedAmount > 0 ? parsedAmount : (payload.amount || 0),
          reference: res.receiptNo || payload.txnReference,
          receiverAccount: receiverPhone || undefined,
          receiverName: receiverNameStr,
          payerName: res.payerName,
          date: txDate,
          transactionStatus: txStatusRaw || undefined,
          message: `Payment of ETB ${cleanAmt} to "${receiverNameStr}"${receiverPhone ? ` (${receiverPhone})` : ''} at TELEBIRR is not registered to your company. If this account is yours, add it in Accounts so future receipts can verify.`,
        };
      }

      if (matchedByName) {
        logger.info(`[TelebirrVerifier] Matched account by receiver name "${receiverName}" → ${matchedAccount.accountNumber}`);
      }
      if (matchedByOcr) {
        logger.info(`[TelebirrVerifier] Matched account via OCR text phone scan → ${matchedAccount.accountNumber}`);
      }
      if (matchedByOcrName) {
        logger.info(`[TelebirrVerifier] Matched account via OCR text name scan → ${matchedAccount.accountNumber} (${matchedAccount.accountHolderName})`);
      }

      let warningMessage: string | undefined;
      if (res.creditedPartyName && matchedAccount.accountHolderName) {
        const rName = res.creditedPartyName.toUpperCase();
        const aName = matchedAccount.accountHolderName.toUpperCase();
        const rWords = rName.split(/\s+/).filter((w) => w.length > 2);
        const aWords = aName.split(/\s+/).filter((w) => w.length > 2);
        const sharesName = rWords.some((w) => aWords.includes(w)) || aWords.some((w) => rWords.includes(w));
        if (!sharesName) {
          warningMessage = `Warning: Receiver name on receipt ("${res.creditedPartyName}") does not closely match registered account holder ("${matchedAccount.accountHolderName}").`;
          logger.warn(`[TelebirrVerifier] ${warningMessage}`);
        }
      }

      return {
        status: 'VERIFIED',
        amountExtracted: parsedAmount > 0 ? parsedAmount : (payload.amount || 0),
        payerName: res.payerName || undefined,
        receiverAccount: receiverPhone || undefined,
        receiverName: receiverName || undefined,
        date: txDate,
        reference: res.receiptNo || payload.txnReference,
        transactionStatus: txStatusRaw || undefined,
        message: warningMessage,
      };
    } catch (e: any) {
      // ── api.check.et confirmed previously verified ─────────────────────────
      if (e.isAlreadyVerified) {
        const finalAmount = (e.alreadyVerifiedAmount as number | undefined) || payload.amount || 0;
        logger.info(
          `[TelebirrVerifier] ✅ Ref '${payload.txnReference}' accepted: api.check.et previously verified. Amount = ${finalAmount}`
        );
        return {
          status: 'VERIFIED',
          amountExtracted: finalAmount,
          payerName: payload.payerName,
          reference: payload.txnReference,
          message:
            'Payment confirmed by api.check.et (previously verified). ' +
            (e.alreadyVerifiedAmount
              ? 'Amount sourced from verification service.'
              : 'Amount sourced from receipt/OCR.'),
        };
      }

      // ── Auth / rate-limit ──────────────────────────────────────────────────
      if (e.isAuthError || e.isRateLimited) {
        return {
          status: 'FAILED_UPSTREAM',
          amountExtracted: 0,
          message: e.isRateLimited
            ? 'Verification service rate limit reached. Please retry shortly.'
            : 'Verification service credentials rejected.',
        };
      }

      // ── Transaction not found ──────────────────────────────────────────────
      const isNotFound =
        e.statusCode === 404 ||
        e.statusCode === 400 ||
        (e.message && e.message.toLowerCase().includes('not found'));

      if (isNotFound) {
        const hasImageProof = !!payload.receiptImageUrl;
        const ocrAmount = payload.amount || 0;

        if (registeredAccounts.length === 0) {
          return {
            status: 'ACCOUNT_NOT_REGISTERED',
            code: 'ACCOUNT_NOT_REGISTERED',
            amountExtracted: ocrAmount,
            reference: payload.txnReference,
            message: `Payment at TELEBIRR is not registered to your company. If this account is yours, add it in Accounts so future receipts can verify.`,
          };
        }

        // Match against registered accounts if image proof is present
        let matchedFallback = false;
        if (payload.rawText) {
          const ocrUpper = payload.rawText.toUpperCase();
          const ocrDigits = payload.rawText.replace(/\D/g, '');
          matchedFallback = registeredAccounts.some((acc) => {
            const na = normalizePhone(acc.accountNumber);
            if (na.length >= 7 && ocrDigits.includes(na)) return true;
            if (acc.accountHolderName) {
              const aWords = acc.accountHolderName.toUpperCase().split(/\s+/).filter((w) => w.length > 2);
              if (aWords.some((w) => ocrUpper.includes(w))) return true;
            }
            return false;
          });
        }

        if (!matchedFallback) {
          return {
            status: 'ACCOUNT_NOT_REGISTERED',
            code: 'ACCOUNT_NOT_REGISTERED',
            amountExtracted: ocrAmount,
            reference: payload.txnReference,
            message: `Payment at TELEBIRR is not registered to your company. If this account is yours, add it in Accounts so future receipts can verify.`,
          };
        }

        if (hasImageProof && ocrAmount > 0) {
          return {
            status: 'VERIFIED',
            amountExtracted: ocrAmount,
            payerName: payload.payerName,
            reference: payload.txnReference,
            message:
              `Verified via uploaded receipt image (OCR). External API could not find ref '${payload.txnReference}' ` +
              `— may be a merchant or B2B transfer. Image stored as audit proof.`,
          };
        }

        if (hasImageProof) {
          return {
            status: 'INVALID_RECEIPT',
            amountExtracted: 0,
            message:
              `Could not auto-verify transaction '${payload.txnReference}' from image. ` +
              `The receipt was scanned but the amount could not be read clearly. ` +
              `Try entering the amount manually or ask the payer to share the Telebirr app receipt link.`,
          };
        }

        return {
          status: 'INVALID_RECEIPT',
          amountExtracted: 0,
          message: e.message || 'Transaction not found or invalid Telebirr reference.',
        };
      }

      // ── Network blocked (firewall / ISP / TCP timeout) or upstream 5xx ──
      const isUpstreamOrNetwork = Boolean(e.isNetworkBlocked) || (typeof e.statusCode === 'number' && e.statusCode >= 500);
      if (e.isNetworkBlocked) {
        this.recordDirectFailure();
      }

      if (isUpstreamOrNetwork && this.isPayProofEnabled()) {
        logger.warn(
          `[TelebirrVerifier] Direct Telebirr fetch failed (${e.message || e.statusCode}); failing over to PayProof for '${payload.txnReference}'`
        );
        return this.verifyViaPayProof(payload);
      }

      if (e.isNetworkBlocked) {
        return {
          status: 'FAILED_UPSTREAM',
          amountExtracted: 0,
          message:
            `Cannot reach Telebirr servers from this network (${e.message.split('(')[1]?.split(')')[0] ?? 'ETIMEDOUT'}). ` +
            `Make sure the server has outbound access to transactioninfo.ethiotelecom.et:443. ` +
            `If you are testing locally, use the deployed server instead.`,
        };
      }

      return { status: 'FAILED_UPSTREAM', amountExtracted: 0, message: e.message || 'Telebirr verification failed.' };
    }
  }
}
