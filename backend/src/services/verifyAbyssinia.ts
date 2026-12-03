import axios, { AxiosError } from 'axios';
import crypto from 'crypto';
import https from 'https';
import logger from '../utils/logger';
import { VerifyResult } from './verifyCBE';

export interface AbyssiniaReceipt {
  sourceAccountName: string;
  vat: string;
  transferredAmountInWord: string;
  address: string;
  transactionType: string;
  serviceCharge: string;
  sourceAccount: string;
  paymentReference: string;
  tel: string;
  payerName: string;
  narrative: string;
  transferredAmount: string;
  transactionReference: string;
  transactionDate: string;
  totalAmountIncludingVAT: string;
}

export interface AbyssiniaVerifyResult extends VerifyResult {
  transactionType?: string;
  serviceCharge?: number;
}

export interface AbyssiniaFetchDeps {
  httpGet?: (url: string, config: Record<string, any>) => Promise<{ status: number; data: any }>;
  sleepFn?: (ms: number) => Promise<void>;
}

const BOA_BASE_URL = 'https://cs.bankofabyssinia.com/api/onlineSlip/getDetails/';
const BOA_TIMEOUT_MS = Number(process.env.BOA_TIMEOUT_MS ?? 15_000);
const BOA_MAX_RETRIES = 2;
const boaAgent = new https.Agent({ keepAlive: true });

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Validate a Bank of Abyssinia receipt URL (SSRF allowlist).
 * Accepts https://cs.bankofabyssinia.com/slip/?trx=... or /api/onlineSlip/getDetails/?id=...
 */
export function validateBoaReceiptUrl(rawUrl: string): { ok: true; url: string; combinedId: string } | { ok: false } {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed.startsWith('https://')) return { ok: false };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return { ok: false };
    if (parsed.hostname.toLowerCase() !== 'cs.bankofabyssinia.com') return { ok: false };
    const idParam = parsed.searchParams.get('id') || parsed.searchParams.get('trx') || '';
    const cleanId = idParam.trim().toUpperCase();
    if (!/^[A-Z0-9]{10,30}$/.test(cleanId)) return { ok: false };
    return { ok: true, url: trimmed, combinedId: cleanId };
  } catch {
    return { ok: false };
  }
}

/**
 * Extract BOA transaction reference and sender's 5-digit account suffix from URL, combined ID,
 * explicit senderAccount, or text (e.g. "FT262597FRJ611795", "FT262597FRJ6 11795").
 * Note: Masked accounts like "2****1795" only expose 4 trailing digits and are NOT treated as 5 digits.
 */
export function parseBoaReferenceAndSuffix(params: {
  txnReference?: string;
  receiptUrl?: string;
  senderAccount?: string;
  rawText?: string;
}): { reference: string | null; suffix: string | null } {
  let reference: string | null = null;
  let suffix: string | null = null;

  // 1. Check receiptUrl or URL inside rawText
  const urlCandidate =
    (params.receiptUrl && validateBoaReceiptUrl(params.receiptUrl)) ||
    (() => {
      const m = (params.rawText || '').match(/https:\/\/cs\.bankofabyssinia\.com\/\S+/i);
      return m ? validateBoaReceiptUrl(m[0]) : null;
    })() ||
    (() => {
      const m = (params.txnReference || '').match(/https:\/\/cs\.bankofabyssinia\.com\/\S+/i);
      return m ? validateBoaReceiptUrl(m[0]) : null;
    })();

  if (urlCandidate && urlCandidate.ok) {
    const combined = urlCandidate.combinedId;
    const split = combined.match(/^(FT[A-Z0-9]{8,14})(\d{5})$/i);
    if (split) {
      return { reference: split[1].toUpperCase(), suffix: split[2] };
    }
  }

  // 2. Check explicit senderAccount (must have >= 5 unmasked trailing digits)
  if (params.senderAccount) {
    const cleanAcct = params.senderAccount.trim().replace(/\s+/g, '');
    const trailingDigits = cleanAcct.includes('*')
      ? cleanAcct.slice(cleanAcct.lastIndexOf('*') + 1).replace(/\D/g, '')
      : cleanAcct.replace(/\D/g, '');
    if (trailingDigits.length >= 5) {
      suffix = trailingDigits.slice(-5);
    }
  }

  // 3. Check txnReference (combined FT...+5digits, separated pair, or standalone FT ref)
  const rawRef = (params.txnReference || '').trim();
  if (rawRef) {
    const sepMatch = rawRef.match(/^(FT[A-Z0-9]{8,14})[\s:\-/]+(\d{5})$/i);
    if (sepMatch) {
      reference = sepMatch[1].toUpperCase();
      if (!suffix) suffix = sepMatch[2];
    } else {
      const combinedMatch = rawRef.length >= 15 ? rawRef.match(/^(FT[A-Z0-9]{8,14})(\d{5})$/i) : null;
      if (combinedMatch) {
        reference = combinedMatch[1].toUpperCase();
        if (!suffix) suffix = combinedMatch[2];
      } else {
        const plainMatch = rawRef.match(/\b(FT[A-Z0-9]{6,16})\b/i) || rawRef.match(/^([A-Z0-9]{6,20})$/i);
        if (plainMatch) {
          reference = plainMatch[1].toUpperCase();
        }
      }
    }
  }

  // 4. Scan rawText if reference or suffix still missing
  const text = params.rawText || '';
  if (text && !reference) {
    const combinedInText = text.match(/\b(FT[A-Z0-9]{8,14})(\d{5})\b/i);
    if (combinedInText && combinedInText[0].length >= 15) {
      reference = combinedInText[1].toUpperCase();
      if (!suffix) suffix = combinedInText[2];
    } else {
      const ftInText = text.match(/\b(FT[A-Z0-9]{8,14})\b/i);
      if (ftInText) reference = ftInText[1].toUpperCase();
    }
  }

  if (text && !suffix) {
    const labelMatch = text.match(
      /(?:last\s*5\s*(?:digits)?|sender\s*(?:suffix|account)|source\s*account)\s*[:#-]?\s*\*{0,}(\d{5,})\b/i
    );
    if (labelMatch?.[1]) {
      suffix = labelMatch[1].slice(-5);
    }
  }

  return { reference, suffix };
}

/**
 * Parse Bank of Abyssinia date strings in Ethiopia time (UTC+3):
 * - "16/09/26 18:54" (DD/MM/YY HH:mm[:ss])
 * - "16/09/2026, 18:54:53" (DD/MM/YYYY[, ]HH:mm[:ss])
 */
export function parseBoaDate(raw: unknown): Date | undefined {
  if (!raw) return undefined;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? undefined : raw;
  const s = String(raw).trim();
  if (!s) return undefined;

  const dmy = s.match(
    /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2}|\d{4})(?:[,\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i
  );
  if (dmy) {
    const day = parseInt(dmy[1], 10);
    const month = parseInt(dmy[2], 10);
    const rawYear = parseInt(dmy[3], 10);
    const year = dmy[3].length === 2 ? 2000 + rawYear : rawYear;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      let hour = dmy[4] ? parseInt(dmy[4], 10) : 0;
      const min = dmy[5] ? parseInt(dmy[5], 10) : 0;
      const sec = dmy[6] ? parseInt(dmy[6], 10) : 0;
      const ampm = dmy[7]?.toUpperCase();
      if (ampm === 'PM' && hour < 12) hour += 12;
      if (ampm === 'AM' && hour === 12) hour = 0;

      const utcMs = Date.UTC(year, month - 1, day, hour - 3, min, sec, 0);
      const parsed = new Date(utcMs);
      return Number.isNaN(parsed.getTime()) ? undefined : parsed;
    }
  }

  const generic = new Date(s);
  return Number.isNaN(generic.getTime()) ? undefined : generic;
}

const toBoaNumber = (v: unknown): number | undefined => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string') {
    const cleaned = v.replace(/,/g, '').replace(/[^\d.-]/g, '');
    if (!cleaned) return undefined;
    const n = parseFloat(cleaned);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
};

export interface BoaQrDecoded {
  payerAccount: string;
  payerName: string;
  amount: number;
  reference: string;
  date?: Date;
  receiverAccount: string;
  receiverName: string;
}

const BOA_QR_PASSPHRASE = Buffer.from('ELqVy2g4pGWLUIKSa+1ijwpPy6eDxBFBLBPrJ24v/IA=', 'utf8');
const BOA_QR_SALT = Buffer.from('salt', 'utf8');
const BOA_QR_IV = Buffer.from('1234567890123456', 'utf8');
const BOA_QR_AES_KEY = crypto.pbkdf2Sync(BOA_QR_PASSPHRASE, BOA_QR_SALT, 10_000, 32, 'sha1');

function decryptSingleBoaQrToken(token: string): BoaQrDecoded | null {
  const clean = token.trim();
  if (clean.length < 48 || clean.length > 512 || clean.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null;

  try {
    const decipher = crypto.createDecipheriv('aes-256-cbc', BOA_QR_AES_KEY, BOA_QR_IV);
    let decrypted = decipher.update(clean, 'base64', 'utf8');
    decrypted += decipher.final('utf8');

    const parts = decrypted.split(',').map((p) => p.trim());
    if (parts.length < 7) return null;

    const [payerAccount, payerName, rawAmount, rawRef, rawDate, receiverAccount, ...restName] = parts;
    const receiverName = restName.join(', ').trim();
    const reference = rawRef.toUpperCase();
    const amount = toBoaNumber(rawAmount);
    const receiverDigits = receiverAccount.replace(/\D/g, '');

    if (!/^[A-Z0-9]{6,25}$/.test(reference)) return null;
    if (amount === undefined || amount <= 0) return null;
    if (receiverDigits.length < 6) return null;

    return {
      payerAccount,
      payerName,
      amount,
      reference,
      date: parseBoaDate(rawDate),
      receiverAccount,
      receiverName,
    };
  } catch {
    return null;
  }
}

/**
 * Decode & decrypt an official Bank of Abyssinia receipt QR payload (AES-256-CBC Base64).
 * Decrypted CSV format: senderAccount,senderName,amount,reference,date,receiverAccount,receiverName
 */
export function tryDecryptBoaQrPayload(rawQrOrText: string): BoaQrDecoded | null {
  if (!rawQrOrText || typeof rawQrOrText !== 'string') return null;

  const direct = decryptSingleBoaQrToken(rawQrOrText);
  if (direct) return direct;

  const candidates = rawQrOrText.match(/[A-Za-z0-9+/]{48,}={0,2}/g);
  if (!candidates) return null;
  for (const cand of candidates) {
    const decoded = decryptSingleBoaQrToken(cand);
    if (decoded) return decoded;
  }
  return null;
}

/**
 * Verify Bank of Abyssinia transaction by fetching JSON data from BOA public slip API:
 * GET https://cs.bankofabyssinia.com/api/onlineSlip/getDetails/?id={REFERENCE}{LAST_5_DIGITS}
 */
export async function verifyAbyssinia(
  reference: string,
  suffix: string,
  deps: AbyssiniaFetchDeps = {}
): Promise<AbyssiniaVerifyResult> {
  const cleanRef = (reference || '').trim().toUpperCase();
  const cleanSuffix = (suffix || '').replace(/\D/g, '');

  if (!/^[A-Z0-9]{6,20}$/.test(cleanRef)) {
    return { success: false, statusCode: 400, error: 'Invalid BOA transaction reference format.' };
  }
  if (!/^\d{5}$/.test(cleanSuffix)) {
    return {
      success: false,
      statusCode: 400,
      error: 'Last 5 digits of the sender BOA account number are required.',
    };
  }

  const apiUrl = `${BOA_BASE_URL}?id=${encodeURIComponent(`${cleanRef}${cleanSuffix}`)}`;
  const httpGet =
    deps.httpGet ??
    ((url: string, config: Record<string, any>) => axios.get(url, config));
  const sleepFn = deps.sleepFn ?? defaultSleep;

  for (let attempt = 1; attempt <= BOA_MAX_RETRIES + 1; attempt++) {
    try {
      logger.info(`[BOA] Fetching receipt details ref=${cleanRef} suffix=***${cleanSuffix.slice(-2)} attempt=${attempt}`);

      const response = await httpGet(apiUrl, {
        httpsAgent: boaAgent,
        timeout: BOA_TIMEOUT_MS,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });

      const jsonData = response.data;
      if (!jsonData || !jsonData.header || !Array.isArray(jsonData.body)) {
        logger.warn(`[BOA] Invalid JSON structure for ref=${cleanRef}`);
        return { success: false, statusCode: 502, error: 'Invalid response from Bank of Abyssinia API.' };
      }

      const headerStatus = String(jsonData.header.status || '').trim().toLowerCase();
      if (headerStatus !== 'success' || jsonData.body.length === 0) {
        logger.info(`[BOA] Receipt not found ref=${cleanRef} status=${jsonData.header.status} size=${jsonData.body.length}`);
        return {
          success: false,
          statusCode: 404,
          error: 'Bank of Abyssinia receipt not found or sender account digits did not match.',
        };
      }

      const tx = jsonData.body[0] ?? {};
      const amount = toBoaNumber(
        tx['Transferred Amount'] ?? tx['Total Amount including VAT'] ?? tx.Amount
      );
      const txRef = String(tx['Transaction Reference'] ?? tx['Payment Reference'] ?? cleanRef).trim().toUpperCase();
      const date = parseBoaDate(tx['Transaction Date'] ?? tx['Transaction Time']);
      const serviceCharge = toBoaNumber(tx['Service Charge']);

      if (!txRef || amount === undefined || amount <= 0) {
        logger.warn(`[BOA] Missing essential fields in BOA response for ref=${cleanRef}`);
        return { success: false, statusCode: 502, error: 'Bank of Abyssinia response missing amount or reference.' };
      }

      const result: AbyssiniaVerifyResult = {
        success: true,
        payer: tx["Payer's Name"] || tx['Source Account Name'] || undefined,
        payerAccount: tx['Source Account'] || tx["Payer's Account"] || undefined,
        receiver: tx["Receiver's Name"] || tx['Beneficiary Name'] || undefined,
        receiverAccount: tx["Receiver's Account"] || tx['Beneficiary Account'] || undefined,
        amount,
        date,
        reference: txRef,
        transactionType: tx['Transaction Type'] || undefined,
        serviceCharge,
        reason: tx['Narrative'] || tx['Transaction Type'] || null,
      };

      logger.info(`[BOA] Parsed receipt ref=${result.reference} amount=${result.amount} receiver=${result.receiverAccount || 'unknown'}`);
      return result;
    } catch (error: any) {
      const axiosErr = error as AxiosError;
      const status = axiosErr.response?.status;

      if (status === 404) {
        return { success: false, statusCode: 404, error: 'Bank of Abyssinia receipt not found.' };
      }

      const retryable = !status || status >= 500 || ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND'].includes(axiosErr.code ?? '');
      if (retryable && attempt <= BOA_MAX_RETRIES) {
        await sleepFn(250 * attempt);
        continue;
      }

      logger.warn(`[BOA] Failed fetching receipt ref=${cleanRef}: ${error?.message || 'unknown error'}`);
      return {
        success: false,
        statusCode: status && status < 500 ? status : 502,
        error: 'Could not reach Bank of Abyssinia verification service. Please retry shortly.',
      };
    }
  }

  return {
    success: false,
    statusCode: 502,
    error: 'Could not reach Bank of Abyssinia verification service.',
  };
}
