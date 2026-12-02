import { ProviderVerifier, VerificationRequest, ProviderVerificationResult } from './verificationEngine';
import {
  AwashFetchDeps,
  extractAndValidateAwashUrl,
  fetchAndParseAwashReceipt,
  maskAwashName,
  validateAwashReceiptUrl,
} from './verifyAwash';
import logger from '../utils/logger';

export function getAwashReceiptMaxAgeHours(): number {
  const raw = process.env.AWASH_RECEIPT_MAX_AGE_HOURS;
  if (raw === undefined || raw === '') return 0; // No expiration limit by default (matches CBE & Telebirr)
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Pattern match for masked Awash account numbers:
 * - Same length
 * - Same digits before the first '*'
 * - Same digits after the last '*'
 */
export function awashMaskedAccountMatches(maskedReceipt: string, storedAccount: string): boolean {
  if (!maskedReceipt || !storedAccount) return false;

  const masked = maskedReceipt.trim().replace(/\s+/g, '').replace(/\/[A-Za-z]+$/, '');
  const stored = storedAccount.trim().replace(/\s+/g, '').replace(/[^0-9*]/g, '');
  if (!masked || !stored) return false;

  if (!masked.includes('*')) {
    return masked.replace(/[^0-9]/g, '') === stored;
  }

  const firstStar = masked.indexOf('*');
  const lastStar = masked.lastIndexOf('*');
  const prefix = masked.slice(0, firstStar);
  const suffix = masked.slice(lastStar + 1);

  if (!prefix || !suffix) return false;
  if (!/^\d+$/.test(prefix) || !/^\d+$/.test(suffix)) return false;
  if (masked.length !== stored.length) return false;

  return stored.startsWith(prefix) && stored.endsWith(suffix);
}

/**
 * Order-insensitive, uppercase, punctuation-stripped token-based name comparison.
 */
export function awashNamesMatch(receiptName: string, storedHolderName: string): boolean {
  const tokenize = (input: string): string[] =>
    (input || '')
      .toUpperCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);

  const a = tokenize(receiptName);
  const b = tokenize(storedHolderName);
  if (a.length === 0 || b.length === 0) return false;

  const setA = new Set(a);
  const setB = new Set(b);

  if (setA.size === 1 || setB.size === 1) {
    // Single-token stored name must match if single token, otherwise require all tokens in shorter >= 2
    if (setA.size === 1 && setB.size === 1) return a[0] === b[0];
    return false;
  }

  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const tok of smaller) {
    if (!larger.has(tok)) return false;
  }
  return true;
}

export interface AwashVerifierOptions extends AwashFetchDeps {
  now?: Date;
  maxAgeHours?: number;
}

export class AwashVerifier implements ProviderVerifier {
  private readonly defaultDeps: AwashVerifierOptions;

  constructor(deps: AwashVerifierOptions = {}) {
    this.defaultDeps = deps;
  }

  async verify(
    payload: VerificationRequest,
    overrideDeps?: AwashVerifierOptions
  ): Promise<ProviderVerificationResult> {
    const deps = { ...this.defaultDeps, ...overrideDeps };
    const now = deps.now ?? new Date();

    const registeredAccounts = payload.registeredAccounts || [];
    if (registeredAccounts.length === 0) {
      return {
        status: 'ACCOUNT_NOT_REGISTERED',
        code: 'ACCOUNT_NOT_REGISTERED',
        awashResult: 'MISMATCH',
        mismatchReason: 'NO_REGISTERED_ACCOUNT',
        amountExtracted: 0,
        skipCreditDeduction: true,
        message: 'No registered Awash receiving account found for this business. Add your Awash account in Accounts first.',
      };
    }

    // Extract & strictly validate URL BEFORE making any network call
    const rawCandidate =
      (payload.receiptUrl && payload.receiptUrl.trim()) ||
      (payload.rawText && payload.rawText.trim()) ||
      (payload.txnReference && payload.txnReference.trim()) ||
      '';

    const extracted = extractAndValidateAwashUrl(rawCandidate) ?? validateAwashReceiptUrl(rawCandidate);
    if (!extracted.ok) {
      return {
        status: 'INVALID_RECEIPT',
        code: 'UNVERIFIABLE',
        awashResult: 'UNVERIFIABLE',
        amountExtracted: 0,
        skipCreditDeduction: true,
        message: `Invalid Awash receipt link (${extracted.reason}). Send the full https://awashpay.awashbank.com:8225/... link.`,
      };
    }

    const fetchRes = await fetchAndParseAwashReceipt(extracted.url, deps);
    if (!fetchRes.ok) {
      if (fetchRes.kind === 'PROVIDER_ERROR') {
        return {
          status: 'FAILED_UPSTREAM',
          code: 'PROVIDER_ERROR',
          awashResult: 'PROVIDER_ERROR',
          amountExtracted: 0,
          tokenHash: extracted.tokenHash,
          skipCreditDeduction: true,
          message: fetchRes.message,
        };
      }
      return {
        status: 'INVALID_RECEIPT',
        code: 'UNVERIFIABLE',
        awashResult: 'UNVERIFIABLE',
        amountExtracted: 0,
        tokenHash: extracted.tokenHash,
        skipCreditDeduction: true,
        message: fetchRes.message,
      };
    }

    const receipt = fetchRes.data;
    logger.info(
      `[AwashVerifier] Parsed receipt txnId=${receipt.transactionId} token=*${fetchRes.tokenLast4} amount=${receipt.amount} receiver=${receipt.receiverAccount} receiverName="${maskAwashName(receipt.receiverName)}"`
    );

    // Check 5: Date window in UTC+3 — reject future dates, and only enforce max age if configured (> 0)
    const maxAgeHours = deps.maxAgeHours ?? getAwashReceiptMaxAgeHours();
    if (receipt.transactionDate.getTime() > now.getTime() + 60_000) {
      return {
        status: 'INVALID_RECEIPT',
        code: 'MISMATCH',
        awashResult: 'MISMATCH',
        mismatchReason: 'FUTURE_DATE',
        amountExtracted: receipt.amount,
        payerName: receipt.senderName,
        senderAccount: receipt.senderAccount,
        receiverAccount: receipt.receiverAccount,
        receiverName: receipt.receiverName,
        date: receipt.transactionDate,
        reference: receipt.transactionId,
        tokenHash: fetchRes.tokenHash,
        transactionType: receipt.transactionType,
        charge: receipt.charge,
        vat: receipt.vat,
        edrrfContribution: receipt.edrrfContribution,
        reason: receipt.reason,
        message: 'Receipt date is in the future (UTC+3) and cannot be accepted.',
      };
    }

    if (maxAgeHours > 0 && now.getTime() - receipt.transactionDate.getTime() > maxAgeHours * 60 * 60 * 1000) {
      return {
        status: 'INVALID_RECEIPT',
        code: 'RECEIPT_TOO_OLD',
        awashResult: 'MISMATCH',
        mismatchReason: 'RECEIPT_EXPIRED',
        amountExtracted: receipt.amount,
        payerName: receipt.senderName,
        senderAccount: receipt.senderAccount,
        receiverAccount: receipt.receiverAccount,
        receiverName: receipt.receiverName,
        date: receipt.transactionDate,
        reference: receipt.transactionId,
        tokenHash: fetchRes.tokenHash,
        transactionType: receipt.transactionType,
        charge: receipt.charge,
        vat: receipt.vat,
        edrrfContribution: receipt.edrrfContribution,
        reason: receipt.reason,
        message: `This Awash receipt is older than ${maxAgeHours} hours.`,
      };
    }

    // Check 2: Receiver account matches business's registered Awash account pattern
    const accountMatches = registeredAccounts.filter((acc) =>
      awashMaskedAccountMatches(receipt.receiverAccount, acc.accountNumber)
    );

    if (accountMatches.length === 0) {
      return {
        status: 'WRONG_RECEIVER',
        code: 'RECEIVER_ACCOUNT_MISMATCH',
        awashResult: 'MISMATCH',
        mismatchReason: 'RECEIVER_ACCOUNT_MISMATCH',
        amountExtracted: receipt.amount,
        payerName: receipt.senderName,
        senderAccount: receipt.senderAccount,
        receiverAccount: receipt.receiverAccount,
        receiverName: receipt.receiverName,
        date: receipt.transactionDate,
        reference: receipt.transactionId,
        tokenHash: fetchRes.tokenHash,
        transactionType: receipt.transactionType,
        charge: receipt.charge,
        vat: receipt.vat,
        edrrfContribution: receipt.edrrfContribution,
        reason: receipt.reason,
        message: `Receiver account (${receipt.receiverAccount}) does not match your registered Awash account.`,
      };
    }

    // Check 3: Receiver name matches stored holder name (order-insensitive tokens)
    const nameMatchedAccount = accountMatches.find((acc) =>
      awashNamesMatch(receipt.receiverName, acc.accountHolderName)
    );

    if (!nameMatchedAccount) {
      const expectedNames = accountMatches.map((a) => a.accountHolderName).join(' / ');
      return {
        status: 'NEEDS_REVIEW' as any,
        code: 'RECEIVER_NAME_MISMATCH',
        awashResult: 'NEEDS_REVIEW',
        mismatchReason: 'RECEIVER_NAME_MISMATCH',
        amountExtracted: receipt.amount,
        payerName: receipt.senderName,
        senderAccount: receipt.senderAccount,
        receiverAccount: receipt.receiverAccount,
        receiverName: receipt.receiverName,
        date: receipt.transactionDate,
        reference: receipt.transactionId,
        tokenHash: fetchRes.tokenHash,
        transactionType: receipt.transactionType,
        charge: receipt.charge,
        vat: receipt.vat,
        edrrfContribution: receipt.edrrfContribution,
        reason: receipt.reason,
        skipCreditDeduction: true,
        message: `Account pattern (${receipt.receiverAccount}) matched, but receiver name "${receipt.receiverName}" does not match registered name ("${expectedNames}"). Needs manual review.`,
      };
    }

    // Check 4: Amount >= expectedAmount (Amount field only; ignore Charge/VAT/EDRRF)
    if (payload.expectedAmount && payload.expectedAmount > 0 && receipt.amount + 0.001 < payload.expectedAmount) {
      const shortfall = Math.round((payload.expectedAmount - receipt.amount) * 100) / 100;
      return {
        status: 'AMOUNT_MISMATCH',
        code: 'UNDERPAID',
        awashResult: 'UNDERPAID',
        mismatchReason: 'UNDERPAID',
        shortfall,
        amountExtracted: receipt.amount,
        payerName: receipt.senderName,
        senderAccount: receipt.senderAccount,
        receiverAccount: receipt.receiverAccount,
        receiverName: receipt.receiverName,
        date: receipt.transactionDate,
        reference: receipt.transactionId,
        tokenHash: fetchRes.tokenHash,
        transactionType: receipt.transactionType,
        charge: receipt.charge,
        vat: receipt.vat,
        edrrfContribution: receipt.edrrfContribution,
        reason: receipt.reason,
        message: `Underpaid: received ${receipt.amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ETB, expected ${payload.expectedAmount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ETB (shortfall: ${shortfall.toFixed(2)} ETB).`,
      };
    }

    return {
      status: 'VERIFIED',
      awashResult: 'VERIFIED',
      amountExtracted: receipt.amount,
      payerName: receipt.senderName,
      senderAccount: receipt.senderAccount,
      receiverAccount: receipt.receiverAccount,
      receiverName: receipt.receiverName,
      date: receipt.transactionDate,
      reference: receipt.transactionId,
      tokenHash: fetchRes.tokenHash,
      transactionType: receipt.transactionType,
      charge: receipt.charge,
      vat: receipt.vat,
      edrrfContribution: receipt.edrrfContribution,
      reason: receipt.reason,
    };
  }
}
