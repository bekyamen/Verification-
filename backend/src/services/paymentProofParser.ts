import { Api } from 'grammy';
import { dissectPayload } from './linkDissector';
import { receiptAccountMatchesRegistered } from './cbeVerifier';
import logger from '../utils/logger';

export type PaymentProvider = 'CBE' | 'TELEBIRR';

export interface ExtractedProofResult {
  ok: true;
  provider: PaymentProvider;
  txnReference: string;
  switchedFromSelected: boolean;
  fallbackNotice?: string;
}

export interface ExtractedProofError {
  ok: false;
  reason: string;
}

/**
 * Mask phone numbers (e.g. 0911223344 -> 0911****44, 251911223344 -> 2519****3344).
 */
export function maskPhone(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.includes('*')) return trimmed;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length >= 10) {
    const prefix = digits.startsWith('251') ? digits.slice(0, 4) : digits.slice(0, 4);
    const suffix = digits.slice(-2);
    return `${prefix}****${suffix}`;
  }
  if (digits.length >= 6) {
    return `${digits.slice(0, 2)}****${digits.slice(-2)}`;
  }
  return '****';
}

/**
 * Mask bank account numbers or phones for logs, DB sanitized responses, and admin screens.
 */
export function maskAccount(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.includes('*')) return trimmed;
  const clean = trimmed.replace(/\s+/g, '');
  if (/^(?:\+?251|0)[79]\d{8}$/.test(clean)) {
    return maskPhone(clean);
  }
  if (clean.length >= 8) {
    return `${clean.slice(0, 4)}****${clean.slice(-4)}`;
  }
  if (clean.length >= 4) {
    return `${clean.slice(0, 2)}****${clean.slice(-2)}`;
  }
  return '****';
}

/**
 * Scrub long account/phone digit sequences from free-text messages so logs never leak raw numbers.
 */
export function scrubSensitiveNumbers(text?: string | null): string | undefined {
  if (!text) return undefined;
  return text.replace(/\b(?:\+?251|0)?\d{8,15}\b/g, (match) => maskAccount(match) || '****');
}

/**
 * Sanitize provider verification metadata before persisting or displaying.
 * Never retains pasted raw SMS text or full unmasked phones/accounts.
 */
export function sanitizeRawResponse(raw: Record<string, any> | null | undefined): Record<string, any> {
  if (!raw || typeof raw !== 'object') return {};
  const sanitized: Record<string, any> = {};

  if (typeof raw.status === 'string') sanitized.status = raw.status;
  if (typeof raw.code === 'string') sanitized.code = raw.code;
  if (typeof raw.reference === 'string') sanitized.reference = raw.reference;
  if (typeof raw.amountExtracted === 'number') sanitized.amountExtracted = raw.amountExtracted;
  if (typeof raw.transactionStatus === 'string') sanitized.transactionStatus = raw.transactionStatus;
  if (typeof raw.switchedFromSelected === 'boolean') {
    sanitized.switchedFromSelected = raw.switchedFromSelected;
  }
  if (raw.date instanceof Date) {
    sanitized.date = raw.date.toISOString();
  } else if (typeof raw.date === 'string') {
    sanitized.date = raw.date;
  }
  if (typeof raw.receiverAccount === 'string') {
    sanitized.receiverAccount = maskAccount(raw.receiverAccount);
  }
  if (typeof raw.receiverPhone === 'string') {
    sanitized.receiverPhone = maskPhone(raw.receiverPhone);
  }
  if (typeof raw.creditedPartyAccountNo === 'string') {
    sanitized.creditedPartyAccountNo = maskAccount(raw.creditedPartyAccountNo);
  }
  if (typeof raw.payerPhone === 'string') {
    sanitized.payerPhone = maskPhone(raw.payerPhone);
  }
  if (typeof raw.senderAccount === 'string') {
    sanitized.senderAccount = maskAccount(raw.senderAccount);
  }
  if (typeof raw.message === 'string') {
    sanitized.message = scrubSensitiveNumbers(raw.message)?.slice(0, 300);
  }

  return sanitized;
}

const COMMON_ENGLISH_UPPER_WORDS = new Set([
  'TRANSACTION',
  'TELEBIRR',
  'COMMERCIAL',
  'ETHIOTELECOM',
  'COMPLETED',
  'SUCCESSFUL',
  'RECEIVED',
  'TRANSFERRED',
  'CREDITED',
  'DEBITED',
  'ACCOUNT',
  'BALANCE',
  'YOURSELF',
  'REFERENCE',
  'RECEIPT',
  'PAYMENT',
  'AMOUNT',
  'SERVICE',
]);

function extractCbeReference(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // 1. CBE legacy receipt URL (?id=FT...)
  const urlMatch = trimmed.match(/apps\.cbe\.com\.et(?::\d+)?\/?\?id=([A-Za-z0-9]+)/i);
  if (urlMatch?.[1]) {
    return urlMatch[1].toUpperCase();
  }

  // 2. CBE mobile receipt URL (mbreceipt / mbreciept) — tokens are CASE-SENSITIVE!
  const mbReceiptMatch = trimmed.match(
    /https?:\/\/(?:mbreciept|mbreceipt)\.cbe\.com\.et\/([A-Za-z0-9_-]{12,60})/i
  );
  if (mbReceiptMatch?.[1]) {
    return mbReceiptMatch[1];
  }

  // 3. CBE v2 token anywhere in text/SMS (e.g. v2-hfHCxHB8wsoQ4CTceO2v) — CASE-SENSITIVE!
  const v2TokenMatch = trimmed.match(/\b(v2-[A-Za-z0-9_-]{10,60})\b/i);
  if (v2TokenMatch?.[1]) {
    return v2TokenMatch[1];
  }

  // 4. Standard CBE FT transaction reference anywhere in text/SMS
  const ftMatch = trimmed.match(/\b(FT[A-Z0-9]{8,14})\b/i);
  if (ftMatch?.[1]) {
    return ftMatch[1].toUpperCase();
  }

  // 5. Single token fallback via dissectPayload when explicitly CBE-shaped
  const dissected = dissectPayload(trimmed);
  if (dissected.provider === 'CBE' && dissected.txnReference) {
    return /^v2-/i.test(dissected.txnReference) || dissected.txnReference.length >= 16
      ? dissected.txnReference
      : dissected.txnReference.toUpperCase();
  }

  // 6. Bare single-line reference (no spaces, not telebirr URL)
  if (
    !/\s/.test(trimmed) &&
    !/ethiotelecom|telebirr/i.test(trimmed) &&
    /^[A-Z0-9]{8,24}$/i.test(trimmed) &&
    /^FT/i.test(trimmed)
  ) {
    return trimmed.toUpperCase();
  }

  return null;
}

function extractTelebirrReference(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Never treat CBE v2 tokens or mbreceipt links as Telebirr references
  if (/mbrecie?pt\.cbe\.com\.et/i.test(trimmed) || /(?:^|\s)v2-[A-Za-z0-9_-]{10,60}/i.test(trimmed)) {
    return null;
  }

  // 1. Telebirr receipt URL
  const urlMatch = trimmed.match(/transactioninfo\.ethiotelecom\.et\/receipt\/([A-Za-z0-9]+)/i);
  if (urlMatch?.[1]) {
    return urlMatch[1].toUpperCase();
  }

  // 2. Telebirr confirmation SMS phrasing (EN / AM transliterated patterns)
  const smsPatterns = [
    /transaction\s+(?:number|no\.?|id)\s*(?:is|:)?\s*([A-Z0-9]{8,16})\b/i,
    /(?:receipt|txn|ref(?:erence)?)\s*(?:no\.?|number|id|#|:)?\s*(?:is|:)?\s*([A-Z0-9]{8,16})\b/i,
    /የግብይት\s*ቁጥር\s*[:\-]?\s*([A-Z0-9]{8,16})\b/i,
  ];
  for (const re of smsPatterns) {
    const match = trimmed.match(re);
    if (match?.[1] && !/^FT[A-Z0-9]{8,}$/i.test(match[1])) {
      return match[1].toUpperCase();
    }
  }

  // 3. Dissector check for Telebirr
  const dissected = dissectPayload(trimmed);
  if (dissected.provider === 'TELEBIRR' && dissected.txnReference) {
    return dissected.txnReference.toUpperCase();
  }

  // 4. Looks like Telebirr SMS or bare ref token (not FT...)
  const looksTelebirrText = /telebirr|ethiotelecom|birr/i.test(trimmed) && !/cbe|commercial bank/i.test(trimmed);
  if (looksTelebirrText) {
    const candidateMatches = trimmed.match(/\b([A-Z0-9]{9,14})\b/g) || [];
    for (const candidate of candidateMatches) {
      const upper = candidate.toUpperCase();
      if (
        !COMMON_ENGLISH_UPPER_WORDS.has(upper) &&
        !/^FT[A-Z0-9]{8,}$/.test(upper) &&
        /[A-Z]/.test(upper) &&
        /\d/.test(upper)
      ) {
        return upper;
      }
    }
  }

  // 5. Bare single reference token (not FT...)
  if (
    !/\s/.test(trimmed) &&
    !/cbe\.com\.et/i.test(trimmed) &&
    /^[A-Z0-9]{8,18}$/i.test(trimmed) &&
    !/^FT[A-Z0-9]{8,}$/i.test(trimmed)
  ) {
    return trimmed.toUpperCase();
  }

  return null;
}

/**
 * Extract transaction reference from either a bare reference or pasted confirmation SMS.
 * If the selected provider's parser finds nothing, tries the other provider's parser ONCE
 * before rejecting ("Wrong provider selected" edge case).
 */
export function extractBillingProof(
  rawInput: string,
  selectedProvider: PaymentProvider
): ExtractedProofResult | ExtractedProofError {
  const input = (rawInput || '').trim();
  if (!input || input.length < 6) {
    return {
      ok: false,
      reason: 'Please enter a valid transaction reference or paste the confirmation SMS text.',
    };
  }

  const primaryExtract = selectedProvider === 'CBE' ? extractCbeReference : extractTelebirrReference;
  const fallbackProvider: PaymentProvider = selectedProvider === 'CBE' ? 'TELEBIRR' : 'CBE';
  const fallbackExtract = fallbackProvider === 'CBE' ? extractCbeReference : extractTelebirrReference;

  const primaryRef = primaryExtract(input);
  if (primaryRef) {
    return {
      ok: true,
      provider: selectedProvider,
      txnReference: primaryRef,
      switchedFromSelected: false,
    };
  }

  // Try the other provider's parser once before rejecting
  const fallbackRef = fallbackExtract(input);
  if (fallbackRef) {
    return {
      ok: true,
      provider: fallbackProvider,
      txnReference: fallbackRef,
      switchedFromSelected: true,
      fallbackNotice: `Detected ${fallbackProvider} reference (${fallbackRef}) even though ${selectedProvider} was selected; verifying as ${fallbackProvider}.`,
    };
  }

  return {
    ok: false,
    reason:
      selectedProvider === 'CBE'
        ? 'Could not find a valid CBE reference (e.g. FT26...) or Telebirr transaction number in your message.'
        : 'Could not find a valid Telebirr transaction number or CBE reference in your message.',
  };
}

/**
 * Normalize Ethiopian phones (09.../07.../+251.../251...) for exact equality comparison.
 */
function normalizeEthPhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.startsWith('251') && digits.length === 12) return digits;
  if ((digits.startsWith('09') || digits.startsWith('07')) && digits.length === 10) {
    return `251${digits.slice(1)}`;
  }
  return digits;
}

/**
 * Strictly verify that the provider-reported receiver account/phone matches
 * the platform receiving account. Supports masked accounts returned by CBE/Telebirr.
 */
export function matchesPlatformReceiver(
  receiptAccount: string | undefined,
  platformAccount: string
): boolean {
  const cleanPlatform = (platformAccount || '').trim();
  if (!cleanPlatform) return false;
  const cleanReceipt = (receiptAccount || '').trim();
  if (!cleanReceipt) return false;

  // Exact or phone-normalized digit equality
  const normReceipt = normalizeEthPhone(cleanReceipt);
  const normPlatform = normalizeEthPhone(cleanPlatform);
  if (normReceipt && normPlatform && normReceipt === normPlatform) {
    return true;
  }

  // Masked comparison (handles 1000****6789 / 2519****1234 / 09****1234)
  if (cleanReceipt.includes('*')) {
    const starMatch = cleanReceipt.replace(/\s+/g, '').match(/^([A-Za-z0-9]+)\*+([A-Za-z0-9]+)$/);
    if (starMatch) {
      const prefix = starMatch[1].toUpperCase();
      const suffix = starMatch[2].toUpperCase();
      if (prefix.length >= 2 && suffix.length >= 2) {
        const candidates = [
          cleanPlatform.replace(/\s+/g, '').toUpperCase(),
          normPlatform.toUpperCase(),
          normPlatform.startsWith('251') ? `0${normPlatform.slice(3)}` : '',
        ].filter(Boolean);
        for (const cand of candidates) {
          if (
            cand.length >= prefix.length + suffix.length &&
            cand.startsWith(prefix) &&
            cand.endsWith(suffix)
          ) {
            return true;
          }
        }
      }
    }

    if (receiptAccountMatchesRegistered(cleanReceipt, cleanPlatform)) {
      return true;
    }
    if (normPlatform && receiptAccountMatchesRegistered(cleanReceipt, normPlatform)) {
      return true;
    }
    const localPlatform = normPlatform.startsWith('251') ? `0${normPlatform.slice(3)}` : '';
    if (localPlatform && receiptAccountMatchesRegistered(cleanReceipt, localPlatform)) {
      return true;
    }
  }

  return false;
}

export interface SuspiciousPaymentAlert {
  type:
    | 'RATE_LIMIT_EXCEEDED'
    | 'DUPLICATE_REFERENCE_CLAIM'
    | 'RECEIVER_MISMATCH'
    | 'PAYMENT_OVERPAYMENT'
    | 'PENDING_ESCALATED';
  userId?: string;
  organizationId?: string;
  provider?: string;
  txnReference?: string;
  maskedReceiver?: string | null;
  details: string;
}

/**
 * Emit masked security alert log and best-effort Telegram DM to ADMIN_TELEGRAM_IDS.
 */
export async function notifyAdminsSuspiciousPayment(alert: SuspiciousPaymentAlert): Promise<void> {
  const safeDetails = scrubSensitiveNumbers(alert.details) || alert.details;
  logger.warn(
    `[BillingSecurityAlert] ${alert.type}: ${safeDetails} (org=${alert.organizationId || '-'}, user=${alert.userId || '-'}, provider=${alert.provider || '-'}, ref=${alert.txnReference || '-'}, receiver=${alert.maskedReceiver ? maskAccount(alert.maskedReceiver) : '-'})`
  );

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const adminIds = (process.env.ADMIN_TELEGRAM_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s));

  if (!botToken || adminIds.length === 0) return;

  const lines = [
    `🚨 <b>Paycheck Billing Alert: ${alert.type}</b>`,
    alert.organizationId ? `Org: <code>${alert.organizationId}</code>` : '',
    alert.userId ? `User: <code>${alert.userId}</code>` : '',
    alert.provider ? `Provider: <b>${alert.provider}</b>` : '',
    alert.txnReference ? `Ref: <code>${alert.txnReference}</code>` : '',
    alert.maskedReceiver ? `Receiver: <code>${maskAccount(alert.maskedReceiver)}</code>` : '',
    `Details: ${safeDetails}`,
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const api = new Api(botToken);
    for (const chatId of adminIds) {
      await api.sendMessage(chatId, lines, { parse_mode: 'HTML' }).catch(() => {});
    }
  } catch {
    // Non-blocking alert
  }
}
