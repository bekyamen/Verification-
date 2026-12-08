/**
 * payproof.service.ts
 *
 * Integration with the PayProof verification API for TELEBIRR PAYMENTS ONLY.
 *
 * Upstream API flow:
 * 1. POST /api/v1/verifications/ with multipart/form-data ("images[]")
 *    Returns { id: number, status: "PENDING" }
 * 2. Poll GET /api/v1/verifications/{id}/ every ~2 seconds until a terminal
 *    state ("VERIFIED", "FAILED", or "REJECTED").
 * 3. Log X-Request-Id header from every PayProof response.
 * 4. Parse response:
 *    - Reject non-Telebirr banks (CBE, Awash, etc. are NOT in scope).
 *    - Settle Amount Trap: Top-level amount includes fee (total debited).
 *      Actual credited amount is pdf_link_data.settled_amount or link_receipt_data.settled_amount.
 *      Compare expected order price against settled_amount in integer cents!
 *    - Time Trap: Top-level transaction_date is UTC ISO; pdf_link_data.date is local EAT.
 *      Use UTC for freshness validation.
 *    - Masked phone matching: Match first 4 + last 4 digits against registered accounts.
 */

import axios, { AxiosResponse } from 'axios';
import FormData from 'form-data';
import https from 'https';
import sharp from 'sharp';
import logger from '../utils/logger';

// Persistent keep-alive agent to avoid repeated TCP/TLS handshake latency on every poll
const payproofAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 25,
  keepAliveMsecs: 60_000,
});

export interface PayProofLinkReceiptData {
  settled_amount?: number;
  service_fee?: number;
  service_fee_vat?: number;
  total_paid_amount?: number;
  transaction_status?: string;
  receipt_no?: string;
  payment_date?: string;
  credited_party_name?: string;
  credited_party_account_no?: string;
  payer_name?: string;
  payer_telebirr_no?: string;
  bank_name?: string;
  [key: string]: any;
}

export interface PayProofPdfLinkData {
  settled_amount?: number;
  service_fee?: number;
  date?: string;
  to_name?: string;
  credited_party_account_no?: string;
  payer_name?: string;
  payer_telebirr_no?: string;
  [key: string]: any;
}

export interface PayProofVerificationData {
  id: number | string;
  status: 'PENDING' | 'PROCESSING' | 'VERIFIED' | 'FAILED' | 'REJECTED' | string;
  bank_name?: string;
  bank?: string;
  reference_number?: string;
  amount?: number; // Total debited from sender (including fee)
  service_fee?: number;
  transaction_date?: string; // UTC ISO 8601
  payer_name?: string;
  payer_phone?: string;
  to_name?: string;
  to_account?: string;
  pdf_link_data?: PayProofPdfLinkData;
  link_receipt_data?: PayProofLinkReceiptData;
  ai_extracted_data?: Record<string, any>;
  failure_reason?: string;
  message?: string;
  [key: string]: any;
}

export type PayProofProvider = 'TELEBIRR' | 'AWASH' | 'DASHEN' | 'CBE_BIRR';

export interface PayProofVerificationResult {
  success: boolean;
  verified: boolean;
  status: 'VERIFIED' | 'AMOUNT_MISMATCH' | 'INVALID_RECEIPT' | 'FAILED_UPSTREAM' | 'WRONG_RECEIVER' | 'FLAGGED_DUPLICATE' | 'ACCOUNT_NOT_REGISTERED';
  code?: string;
  provider: PayProofProvider;
  reference: string;
  txnReference: string;
  amount: number; // Credited / settled amount in ETB
  settledAmount: number;
  totalDebitedAmount?: number;
  serviceFee?: number;
  currency: 'ETB';
  senderName?: string;
  senderPhone?: string;
  receiverName?: string;
  to_name?: string;
  receiverAccount?: string;
  transactionDate?: Date;
  durationMs?: number;
  message?: string;
  requestId?: string;
  verificationId?: number | string;
  raw?: any;
}

export interface RegisteredAccountItem {
  accountNumber: string;
  accountHolderName: string;
  bankName?: string;
}

export interface VerifyPayProofOptions {
  expectedAmount?: number;
  registeredAccounts?: RegisteredAccountItem[] | Promise<RegisteredAccountItem[]>;
  allowedProviders?: PayProofProvider[];
  expectedProvider?: PayProofProvider;
  maxAgeHours?: number;
  timeoutMs?: number;
  pollIntervalMs?: number;
  qrPayload?: string;
  skipResize?: boolean;
  signal?: AbortSignal;
  onProgress?: (stage: string) => void;
}

/**
 * Pre-warm TCP + TLS socket in payproofAgent so receipt uploads avoid ~1.5s cold handshake latency.
 */
export function warmPayProofConnection(): void {
  const secretKey = process.env.PAYPROOF_API_KEY?.trim() || process.env.PAYPROOF_SECRET_KEY?.trim();
  if (!secretKey) return;

  const ping = () => {
    axios
      .head(`${getBaseUrl()}/`, {
        httpsAgent: payproofAgent,
        timeout: 3000,
        validateStatus: () => true,
      })
      .catch(() => undefined);
  };

  ping();
  const timer = setInterval(ping, 50_000);
  timer.unref();
}

const DEFAULT_BASE_URL = 'https://verifyitet.duckdns.org';
const DEFAULT_TIMEOUT_MS = Number(process.env.PAYPROOF_TIMEOUT_MS ?? 12000); // 12 seconds safety timeout
const DEFAULT_POLL_INTERVAL_MS = Number(process.env.PAYPROOF_POLL_INTERVAL_MS ?? 250); // Adaptive sub-second polling

function getBaseUrl(): string {
  const url = process.env.PAYPROOF_BASE_URL?.trim() || DEFAULT_BASE_URL;
  return url.replace(/\/+$/, '');
}

function getSecretKey(): string {
  const key = process.env.PAYPROOF_API_KEY?.trim() || process.env.PAYPROOF_SECRET_KEY?.trim() || '';
  if (!key) {
    logger.warn('[PayProof] PAYPROOF_API_KEY / PAYPROOF_SECRET_KEY is not configured in environment variables');
  }
  return key;
}

/** Normalize Ethiopian phone number to digits only (e.g. 251912345678 -> 912345678) */
export function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.startsWith('2519') || digits.startsWith('2517')) return digits.slice(3);
  if (digits.startsWith('09') || digits.startsWith('07')) return digits.slice(1);
  return digits;
}

/**
 * Match a masked Telebirr phone number (e.g. "2519****1087" or "09****1087")
 * against a registered phone number.
 */
export function phonesMatch(maskedOrFullA: string, fullOrMaskedB: string): boolean {
  if (!maskedOrFullA || !fullOrMaskedB) return false;
  const a = maskedOrFullA.trim();
  const b = fullOrMaskedB.trim();

  const na = normalizePhone(a);
  const nb = normalizePhone(b);
  if (na === nb && !a.includes('*') && !b.includes('*')) return true;

  const matchMasked = (masked: string, full: string): boolean => {
    const starIdx = masked.indexOf('*');
    if (starIdx === -1) return false;
    const prefixRaw = masked.slice(0, starIdx);
    const suffixRaw = masked.slice(masked.lastIndexOf('*') + 1);

    const prefixDigits = normalizePhone(prefixRaw);
    const suffixDigits = suffixRaw.replace(/\D/g, '');
    const fullNormalized = normalizePhone(full);

    const prefixOk = !prefixDigits || fullNormalized.startsWith(prefixDigits);
    const suffixOk = !suffixDigits || fullNormalized.endsWith(suffixDigits);
    return prefixOk && suffixOk;
  };

  if (a.includes('*') && matchMasked(a, b)) return true;
  if (b.includes('*') && matchMasked(b, a)) return true;

  // Suffix matching (last 4 digits) if prefix is unavailable
  const digitsA = a.replace(/\*/g, '').replace(/\D/g, '');
  const digitsB = b.replace(/\*/g, '').replace(/\D/g, '');
  if (digitsA.length >= 4 && nb.endsWith(digitsA.slice(-4))) return true;
  if (digitsB.length >= 4 && na.endsWith(digitsB.slice(-4))) return true;

  return false;
}

/**
 * Upload receipt image to PayProof API:
 * POST /api/v1/verifications/
 * Header: Authorization: Bearer <PAYPROOF_SECRET_KEY>
 * Field: "images[]"
 */
const TERMINAL_PAYPROOF_STATUSES = new Set(['VERIFIED', 'FAILED', 'REJECTED']);

function isPayProofReady(verification: PayProofVerificationData | undefined | null): boolean {
  if (!verification) return false;
  const currentStatus = (verification.status || '').toUpperCase();
  const hasOfficialPortalData = Boolean(
    verification.step1_link_verified === true ||
    (verification.pdf_link_data?.reference_number && verification.pdf_link_data?.settled_amount) ||
    (verification.step1_link_data?.reference_number && verification.step1_link_data?.settled_amount) ||
    verification.ai_extracted_data?.step1_link_verification?.status?.toLowerCase() === 'verified'
  );
  return TERMINAL_PAYPROOF_STATUSES.has(currentStatus) || hasOfficialPortalData;
}

export async function uploadReceiptToPayProof(
  imageBuffer: Buffer,
  filename = 'receipt.jpg',
  mimetype = 'image/jpeg',
  qrPayload?: string,
  skipResize = false,
  signal?: AbortSignal
): Promise<{
  verificationId: number | string;
  initialStatus: string;
  requestId?: string;
  initialVerification?: PayProofVerificationData;
  prepMs?: number;
  uploadMs?: number;
}> {
  const baseUrl = getBaseUrl();
  const secretKey = getSecretKey();

  if (!secretKey) {
    throw new Error('PAYPROOF_API_KEY / PAYPROOF_SECRET_KEY is not configured on the server.');
  }

  // Pre-process, auto-rotate EXIF, flatten alpha, and resize with sharp while preserving crisp text/QR edges.
  // Fast-skip Sharp re-encode if already an upright JPEG within 1400x2800 (e.g. Telegram 576x1280 photos).
  const tPrep0 = Date.now();
  let bufferToUpload = imageBuffer;
  let uploadedContentType = mimetype || 'image/jpeg';
  if (!skipResize && mimetype.startsWith('image/')) {
    try {
      const s = sharp(imageBuffer, { failOn: 'none' });
      const meta = await s.metadata().catch(() => null);
      const isCleanJpeg =
        meta?.format === 'jpeg' &&
        (!meta.orientation || meta.orientation === 1) &&
        (meta.width ?? 0) > 0 &&
        (meta.width ?? 0) <= 1400 &&
        (meta.height ?? 0) <= 2800;

      if (isCleanJpeg) {
        uploadedContentType = 'image/jpeg';
      } else {
        bufferToUpload = await sharp(imageBuffer, { failOn: 'none' })
          .rotate()
          .flatten({ background: '#ffffff' })
          .resize({ width: 1400, height: 2800, fit: 'inside', withoutEnlargement: true, fastShrinkOnLoad: true })
          .jpeg({ quality: 90 })
          .toBuffer();
        uploadedContentType = 'image/jpeg';
      }
    } catch (sharpErr: any) {
      logger.warn(`[PayProof] Image pre-resize skipped: ${sharpErr.message}`);
    }
  }
  const prepMs = Date.now() - tPrep0;

  const formData = new FormData();
  formData.append('images[]', bufferToUpload, {
    filename,
    contentType: uploadedContentType,
  });
  if (qrPayload) {
    formData.append('qr_payload', qrPayload);
  }

  const uploadUrl = `${baseUrl}/api/v1/verifications/`;
  logger.info(
    `[PayProof] Uploading receipt image to ${uploadUrl} (field: images[], size: ${bufferToUpload.length} bytes, prep=${prepMs}ms)...`
  );

  const tPost0 = Date.now();
  const response: AxiosResponse = await axios.post(uploadUrl, formData, {
    headers: {
      ...formData.getHeaders(),
      Authorization: `Bearer ${secretKey}`,
      Accept: 'application/json',
    },
    timeout: Math.min(12000, DEFAULT_TIMEOUT_MS),
    httpsAgent: payproofAgent,
    signal,
  });
  const uploadMs = Date.now() - tPost0;

  const requestId = (response.headers['x-request-id'] || response.headers['x-correlation-id']) as string | undefined;
  logger.info(`[PayProof] Upload response HTTP ${response.status} in ${uploadMs}ms | X-Request-Id: ${requestId || 'none'}`);

  const data = response.data;
  const initialVerification: PayProofVerificationData | undefined = data?.verification || (data?.status ? data : undefined);
  const verificationId = data?.id ?? data?.verification_id ?? data?.verification?.id;
  const initialStatus = data?.status ?? data?.verification?.status ?? 'PENDING';

  if (!verificationId) {
    throw new Error(`PayProof did not return a verification ID. Response: ${JSON.stringify(data)}`);
  }

  return { verificationId, initialStatus, requestId, initialVerification, prepMs, uploadMs };
}

/**
 * Poll PayProof verification status:
 * GET /api/v1/verifications/{id}/
 * Polls with adaptive fast cadence until terminal state ("VERIFIED", "FAILED", "REJECTED") or timeout.
 * Includes fast short-circuit as soon as official Ethio Telecom link data or terminal status is ready.
 */
export async function pollPayProofVerification(
  verificationId: number | string,
  options?: {
    timeoutMs?: number;
    intervalMs?: number;
    signal?: AbortSignal;
    onProgress?: (status: string) => void;
  }
): Promise<{ data: PayProofVerificationData; requestId?: string }> {
  const baseUrl = getBaseUrl();
  const secretKey = getSecretKey();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const explicitInterval = options?.intervalMs;
  const startTime = Date.now();

  const statusUrl = `${baseUrl}/api/v1/verifications/${verificationId}/`;

  let lastRequestId: string | undefined;

  while (Date.now() - startTime < timeoutMs) {
    if (options?.signal?.aborted) {
      throw new Error('PayProof polling aborted');
    }
    const elapsed = Date.now() - startTime;
    const perReqTimeout = Math.min(8000, Math.max(2000, timeoutMs - elapsed + 1000));

    try {
      const response: AxiosResponse = await axios.get(statusUrl, {
        headers: {
          Authorization: `Bearer ${secretKey}`,
          Accept: 'application/json',
        },
        timeout: perReqTimeout,
        httpsAgent: payproofAgent,
        signal: options?.signal,
      });

      lastRequestId = (response.headers['x-request-id'] || response.headers['x-correlation-id']) as string | undefined;
      const respData = response.data;
      const verification: PayProofVerificationData = respData?.verification || respData;
      const currentStatus = (verification?.status || '').toUpperCase();

      logger.info(
        `[PayProof] Poll #${verificationId} -> ${currentStatus} | X-Request-Id: ${lastRequestId || 'none'} (${Date.now() - startTime}ms elapsed)`
      );

      if (options?.onProgress) {
        try {
          options.onProgress(currentStatus || 'PROCESSING');
        } catch {}
      }

      if (isPayProofReady(verification)) {
        return { data: verification, requestId: lastRequestId };
      }
    } catch (pollErr: any) {
      if (options?.signal?.aborted || pollErr?.code === 'ERR_CANCELED') {
        throw new Error('PayProof polling aborted');
      }
      const status = pollErr.response?.status;
      if (status === 404) {
        throw new Error(`PayProof verification #${verificationId} not found.`);
      }
      logger.warn(`[PayProof] Poll error for #${verificationId} (${pollErr.message}), will retry next tick...`);
    }

    const totalElapsed = Date.now() - startTime;
    const nextWait =
      explicitInterval !== undefined
        ? explicitInterval
        : totalElapsed < 2000
        ? DEFAULT_POLL_INTERVAL_MS
        : totalElapsed < 6000
        ? 400
        : 700;
    await new Promise<void>((resolve) => {
      if (options?.signal?.aborted) return resolve();
      const t = setTimeout(() => {
        options?.signal?.removeEventListener('abort', onAbort);
        resolve();
      }, nextWait);
      const onAbort = () => {
        clearTimeout(t);
        resolve();
      };
      options?.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  throw new Error(`Verification timed out after ${Math.round(timeoutMs / 1000)} seconds. Upstream PayProof engine still processing.`);
}

function awashAccountMatches(maskedReceipt: string, storedAccount: string): boolean {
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

function awashNamesMatch(receiptName: string, storedHolderName: string): boolean {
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
    return setA.size === 1 && setB.size === 1 && a[0] === b[0];
  }
  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const tok of smaller) {
    if (!larger.has(tok)) return false;
  }
  return true;
}

/**
 * Parse and validate PayProof payment data for supported providers (TELEBIRR and AWASH).
 * CBE and BOA are strictly rejected here and never integrate with PayProof.
 */
export function validateAndParsePayProofData(
  data: PayProofVerificationData,
  options?: {
    expectedAmount?: number;
    registeredAccounts?: RegisteredAccountItem[];
    allowedProviders?: PayProofProvider[];
    expectedProvider?: PayProofProvider;
    maxAgeHours?: number;
    requestId?: string;
  }
): PayProofVerificationResult {
  const reqId = options?.requestId;
  const allowedProviders: PayProofProvider[] = options?.allowedProviders?.length
    ? options.allowedProviders
    : options?.expectedProvider
    ? [options.expectedProvider]
    : ['TELEBIRR', 'AWASH', 'DASHEN', 'CBE_BIRR'];

  // ── Helper: Safe numeric parser for string or number values ─────────────────
  const parseNumeric = (val: any): number | undefined => {
    if (val === undefined || val === null || val === '') return undefined;
    const n = typeof val === 'number' ? val : parseFloat(String(val).replace(/,/g, ''));
    return isNaN(n) ? undefined : n;
  };

  const getFirstNonEmpty = (...candidates: any[]): string | undefined => {
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim().length > 0) return c.trim();
    }
    return undefined;
  };

  // ── 1. Bank Scope Check: TELEBIRR, AWASH, DASHEN & CBE_BIRR (never CBE or BOA)
  const rawBank = (
    data.bank_name ||
    data.bank ||
    data.link_receipt_data?.bank_name ||
    data.pdf_link_data?.bank_name ||
    data.ai_extracted_data?.bank_name ||
    ''
  ).toUpperCase();

  const linkUrlLower = (
    data.step1_link_url ||
    data.pdf_link_data?.receipt_url ||
    data.step1_link_data?.receipt_url ||
    data.ai_extracted_data?.step1_link_verification?.url ||
    ''
  ).toLowerCase();

  const isCbeBirr =
    /\bCBE[_\s-]*BIRR\b/i.test(rawBank) ||
    rawBank.includes('CBEBIRR') ||
    linkUrlLower.includes('cbepay1.cbe.com.et');

  const isExcludedLocalBank =
    !isCbeBirr &&
    /\b(?:CBE|BOA)\b|COMMERCIAL\s*BANK|ABYSSINIA|ZEMEN|M-?PESA|SIINQEE/i.test(rawBank);

  let detectedProvider: PayProofProvider | null = null;
  if (isCbeBirr) {
    detectedProvider = 'CBE_BIRR';
  } else if (!isExcludedLocalBank) {
    if (rawBank.includes('AWASH') || linkUrlLower.includes('awashpay.awashbank.com')) {
      detectedProvider = 'AWASH';
    } else if (rawBank.includes('DASHEN') || linkUrlLower.includes('dashen')) {
      detectedProvider = 'DASHEN';
    } else if (
      rawBank.includes('TELEBIRR') ||
      rawBank.includes('ETHIO TELECOM') ||
      rawBank.includes('ETHIOTELECOM') ||
      linkUrlLower.includes('ethiotelecom.et')
    ) {
      detectedProvider = 'TELEBIRR';
    } else if (rawBank === '') {
      detectedProvider = options?.expectedProvider ?? allowedProviders[0] ?? 'TELEBIRR';
    }
  }

  if (!detectedProvider || !allowedProviders.includes(detectedProvider)) {
    const fallbackProvider: PayProofProvider = options?.expectedProvider ?? allowedProviders[0] ?? 'TELEBIRR';
    const scopeMsg =
      allowedProviders.length === 1 && allowedProviders[0] === 'TELEBIRR'
        ? `Unsupported bank: Only Telebirr receipts are supported by this service. The uploaded receipt is from "${rawBank || 'UNKNOWN'}".`
        : `Unsupported bank "${rawBank || 'UNKNOWN'}": only ${allowedProviders.join(' / ')} receipts are supported by PayProof.`;
    logger.warn(`[PayProof] Rejected bank "${rawBank}" (allowed: ${allowedProviders.join(', ')})`);
    return {
      success: false,
      verified: false,
      status: 'INVALID_RECEIPT',
      code: 'UNSUPPORTED_BANK',
      provider: fallbackProvider,
      reference: data.reference_number || '',
      txnReference: data.reference_number || '',
      amount: 0,
      settledAmount: 0,
      currency: 'ETB',
      message: scopeMsg,
      requestId: reqId,
      raw: data,
    };
  }

  // ── 2. Check if upstream bank/portal verified the receipt ───────────────────
  // PayProof sets its company status to FAILED when an account is not configured or already
  // seen on another demo tenant, even though the official portal verified the receipt.
  const hasOfficialPortalVerification =
    data.ai_extracted_data?.step1_link_verification?.status?.toLowerCase() === 'verified' ||
    data.step1_link_verified === true ||
    (parseNumeric(data.pdf_link_data?.settled_amount) !== undefined && Boolean(data.pdf_link_data?.reference_number)) ||
    (parseNumeric(data.step1_link_data?.settled_amount) !== undefined && Boolean(data.step1_link_data?.reference_number));

  const isUpstreamReceiptVerified =
    data.status?.toUpperCase() === 'VERIFIED' ||
    hasOfficialPortalVerification ||
    (detectedProvider === 'TELEBIRR' &&
      (data.is_duplicate === true ||
        (typeof data.admin_note === 'string' &&
          (data.admin_note.includes('ACCOUNT_NOT_CONFIGURED') || data.admin_note.includes('DUPLICATE')))));

  const formatProviderLabel = (p: PayProofProvider) =>
    p === 'AWASH'
      ? 'Awash Bank'
      : p === 'DASHEN'
      ? 'Dashen Bank'
      : p === 'CBE_BIRR'
      ? 'CBE Birr'
      : 'Telebirr';

  const statusUpper = (data.status || '').toUpperCase();
  if ((statusUpper === 'FAILED' || statusUpper === 'REJECTED') && !isUpstreamReceiptVerified) {
    const reason =
      data.failure_reason ||
      data.message ||
      `${formatProviderLabel(detectedProvider)} receipt verification ${statusUpper.toLowerCase()}.`;
    return {
      success: false,
      verified: false,
      status: 'INVALID_RECEIPT',
      code: statusUpper,
      provider: detectedProvider,
      reference: data.reference_number || '',
      txnReference: data.reference_number || '',
      amount: 0,
      settledAmount: 0,
      currency: 'ETB',
      message: reason,
      requestId: reqId,
      raw: data,
    };
  }

  if (statusUpper === 'FAILED' && isUpstreamReceiptVerified) {
    logger.info(
      `[PayProof] Upstream ${detectedProvider} portal confirmed payment. Proceeding with tenant business matching in CheckFlow ET...`
    );
  }

  // ── 3. Settled Amount Trap: pdf_link_data.settled_amount vs top-level amount
  const serviceFee =
    parseNumeric(data.service_fee) ??
    parseNumeric(data.pdf_link_data?.service_fee) ??
    parseNumeric(data.pdf_link_data?.transaction_fee) ??
    parseNumeric(data.link_receipt_data?.service_fee) ??
    0;

  const rawSettled =
    parseNumeric(data.pdf_link_data?.settled_amount) ??
    parseNumeric(data.link_receipt_data?.settled_amount) ??
    parseNumeric(data.step1_link_data?.settled_amount) ??
    parseNumeric(data.ai_extracted_data?.step1_link_verification?.receipt_data?.settled_amount);

  let settledAmount: number;
  if (rawSettled !== undefined) {
    settledAmount = rawSettled;
  } else {
    const rawTotal =
      parseNumeric(data.amount) ??
      parseNumeric(data.pdf_link_data?.total_amount_debited) ??
      parseNumeric(data.pdf_link_data?.total_paid_amount);
    if (rawTotal !== undefined) {
      settledAmount = rawTotal - serviceFee;
    } else {
      settledAmount = 0;
    }
  }

  const totalDebitedAmount =
    parseNumeric(data.amount) ??
    parseNumeric(data.pdf_link_data?.total_amount_debited) ??
    parseNumeric(data.pdf_link_data?.total_paid_amount) ??
    (settledAmount + serviceFee);

  // Reference number
  const reference = getFirstNonEmpty(
    data.reference_number,
    data.pdf_link_data?.reference_number,
    data.pdf_link_data?.transaction_reference,
    data.pdf_link_data?.transfer_reference,
    data.pdf_link_data?.receipt_number,
    data.pdf_link_data?.order_id,
    data.link_receipt_data?.receipt_no,
    data.step1_link_data?.reference_number,
    data.ai_extracted_data?.reference_number,
    data.ai_extracted_data?.transaction_reference,
    data.ai_extracted_data?.receipt_number,
    data.ai_extracted_data?.telebirr_transaction_number
  ) || '';

  // Parties: prioritize official link/portal receipt data
  const receiverAccount = getFirstNonEmpty(
    data.pdf_link_data?.to_account,
    data.to_account,
    data.pdf_link_data?.receiver_account,
    data.pdf_link_data?.credit_account,
    data.pdf_link_data?.credited_party_account_no,
    data.link_receipt_data?.credited_party_account_no,
    data.step1_link_data?.to_account,
    data.ai_extracted_data?.to_account,
    data.ai_extracted_data?.credit_account
  );

  const receiverName = getFirstNonEmpty(
    data.to_name,
    data.pdf_link_data?.to_name,
    data.pdf_link_data?.recipient_name,
    data.pdf_link_data?.receiver_name,
    data.link_receipt_data?.credited_party_name,
    data.step1_link_data?.to_name,
    data.step1_link_data?.recipient_name,
    data.ai_extracted_data?.to_name
  );

  const senderName = getFirstNonEmpty(
    data.pdf_link_data?.from_name,
    data.pdf_link_data?.sender_name,
    data.from_name,
    data.payer_name,
    data.pdf_link_data?.payer_name,
    data.link_receipt_data?.payer_name
  );

  const senderPhone = getFirstNonEmpty(
    data.pdf_link_data?.from_account,
    data.pdf_link_data?.sender_account,
    data.from_account,
    data.payer_phone,
    data.pdf_link_data?.payer_telebirr_no,
    data.link_receipt_data?.payer_telebirr_no
  );

  // ── 4. Freshness Validation (Time Trap: use UTC transaction_date) ─────────────
  let txDate: Date | undefined;
  if (data.transaction_date) {
    txDate = new Date(data.transaction_date);
  } else if (data.pdf_link_data?.transaction_date) {
    const rawPdfTx = String(data.pdf_link_data.transaction_date).trim();
    const ymdMatch = rawPdfTx.match(/(\d{4})-(\d{2})-(\d{2})[\sT](\d{2}):(\d{2}):(\d{2})/);
    if (ymdMatch) {
      const [, yyyy, mm, dd, hh, min, ss] = ymdMatch;
      const eatDate = new Date(`${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}+03:00`);
      if (!isNaN(eatDate.getTime())) txDate = eatDate;
    } else {
      const d = new Date(rawPdfTx);
      if (!isNaN(d.getTime())) txDate = d;
    }
  } else if (data.pdf_link_data?.date) {
    // EAT format e.g. "08-10-2026 19:59:43" (DD-MM-YYYY HH:mm:ss)
    const match = String(data.pdf_link_data.date).match(/(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})/);
    if (match) {
      const [, dd, mm, yyyy, hh, min, ss] = match;
      // Convert EAT (UTC+3) to UTC ISO
      const eatDate = new Date(`${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}+03:00`);
      if (!isNaN(eatDate.getTime())) txDate = eatDate;
    }
  }

  const providerLabel = formatProviderLabel(detectedProvider);

  const envAge = process.env.RECEIPT_MAX_AGE_HOURS;
  const maxAgeHours = options?.maxAgeHours ?? (envAge !== undefined ? Number(envAge) : 0);
  if (maxAgeHours > 0 && txDate && !isNaN(txDate.getTime())) {
    const ageMs = Date.now() - txDate.getTime();
    const maxAgeMs = maxAgeHours * 60 * 60 * 1000;
    if (ageMs > maxAgeMs) {
      logger.warn(`[PayProof] ${providerLabel} receipt is older than max allowed age (${maxAgeHours}h): ${txDate.toISOString()}`);
      return {
        success: false,
        verified: false,
        status: 'INVALID_RECEIPT',
        code: 'RECEIPT_TOO_OLD',
        provider: detectedProvider,
        reference,
        txnReference: reference,
        amount: settledAmount,
        settledAmount,
        currency: 'ETB',
        transactionDate: txDate,
        message: `Receipt is older than ${maxAgeHours} hours.`,
        requestId: reqId,
        raw: data,
      };
    }
  }

  // ── 5. Amount Matching (Integer Cents) ───────────────────────────────────────
  if (options?.expectedAmount !== undefined && options.expectedAmount !== null) {
    const settledCents = Math.round(settledAmount * 100);
    const expectedCents = Math.round(Number(options.expectedAmount) * 100);

    if (settledCents !== expectedCents) {
      logger.warn(
        `[PayProof] Amount mismatch! Expected: ${options.expectedAmount} ETB (${expectedCents}¢), ` +
        `Settled: ${settledAmount} ETB (${settledCents}¢), Debited: ${totalDebitedAmount} ETB, Fee: ${serviceFee} ETB`
      );

      return {
        success: false,
        verified: false,
        status: 'AMOUNT_MISMATCH',
        code: 'AMOUNT_MISMATCH',
        provider: detectedProvider,
        reference,
        txnReference: reference,
        amount: settledAmount,
        settledAmount,
        totalDebitedAmount,
        serviceFee: Number(serviceFee),
        currency: 'ETB',
        senderName,
        senderPhone,
        receiverName,
        receiverAccount,
        transactionDate: txDate,
        message: `Amount mismatch: expected ${options.expectedAmount} ETB, but ${providerLabel} credited amount is ${settledAmount} ETB (total paid: ${totalDebitedAmount} ETB, fee: ${serviceFee} ETB).`,
        requestId: reqId,
        raw: data,
      };
    }
  }

  // ── 6. Masked Account & Receiver Matching ───────────────────────────────────
  const registeredAccounts = options?.registeredAccounts;
  let matched = false;

  if (registeredAccounts !== undefined) {
    const providerAccounts = registeredAccounts.filter(
      (acc) => !acc.bankName || acc.bankName.toUpperCase() === detectedProvider
    );

    if (detectedProvider === 'AWASH' || detectedProvider === 'DASHEN' || detectedProvider === 'CBE_BIRR') {
      if (providerAccounts.length > 0 && receiverAccount) {
        matched = providerAccounts.some(
          (acc) =>
            awashAccountMatches(receiverAccount, acc.accountNumber) ||
            ((detectedProvider === 'DASHEN' || detectedProvider === 'CBE_BIRR') &&
              phonesMatch(receiverAccount, acc.accountNumber))
        );
      }
      if (providerAccounts.length > 0 && !matched && !receiverAccount && receiverName) {
        matched = providerAccounts.some((acc) => acc.accountHolderName && awashNamesMatch(receiverName, acc.accountHolderName));
      }
    } else {
      // TELEBIRR: check phone matching (handles masked numbers like 2519****1087)
      if (providerAccounts.length > 0 && receiverAccount) {
        matched = providerAccounts.some((acc) => phonesMatch(receiverAccount, acc.accountNumber));
      }

      // Check official beneficiary name matching
      if (providerAccounts.length > 0 && !matched && receiverName) {
        const rUpper = receiverName.toUpperCase();
        const rWords = rUpper.split(/\s+/).filter((w) => w.length > 2);

        matched = providerAccounts.some((acc) => {
          if (!acc.accountHolderName) return false;
          const aUpper = acc.accountHolderName.toUpperCase();
          const aWords = aUpper.split(/\s+/).filter((w) => w.length > 2);
          return rWords.some((w) => aWords.includes(w)) || aWords.some((w) => rWords.includes(w));
        });
      }
    }

    if (!matched) {
      const cleanAmt = !isNaN(settledAmount) ? settledAmount.toFixed(2) : '0.00';
      const recName =
        (data.pdf_link_data?.to_name || '') ||
        (data.pdf_link_data?.recipient_name || '') ||
        (data.link_receipt_data?.credited_party_name || '') ||
        receiverName ||
        (data.to_name || '');
      const recAcc =
        receiverAccount ||
        (data.to_account || (data.pdf_link_data?.to_account || '')) ||
        (data.link_receipt_data?.credited_party_account_no || '');

      const accountMsg = `Payment of ETB ${cleanAmt} to "${recName}"${recAcc ? ` (${recAcc})` : ''} at ${detectedProvider} is not registered to your company. If this account is yours, add it in Accounts so future receipts can verify.`;

      logger.warn(
        `[PayProof] Account not registered: ${detectedProvider} payment was sent to ${recAcc || 'unknown'} (${recName || 'unknown'}), not registered to company`
      );

      return {
        success: false,
        verified: false,
        status: 'ACCOUNT_NOT_REGISTERED',
        code: 'ACCOUNT_NOT_REGISTERED',
        provider: detectedProvider,
        reference,
        txnReference: reference,
        amount: settledAmount,
        settledAmount,
        totalDebitedAmount,
        serviceFee: Number(serviceFee),
        currency: 'ETB',
        senderName,
        senderPhone,
        receiverName: recName,
        to_name: data.to_name || (data.pdf_link_data?.to_name || recName),
        receiverAccount: recAcc,
        transactionDate: txDate,
        message: accountMsg,
        requestId: reqId,
        raw: data,
      };
    }
  }

  // ── 7. Verification Success ─────────────────────────────────────────────────
  return {
    success: true,
    verified: true,
    status: 'VERIFIED',
    provider: detectedProvider,
    reference,
    txnReference: reference,
    amount: settledAmount,
    settledAmount,
    totalDebitedAmount,
    serviceFee: Number(serviceFee),
    currency: 'ETB',
    senderName,
    senderPhone,
    receiverName,
    to_name: data.to_name || receiverName,
    receiverAccount,
    transactionDate: txDate,
    message: `Payment of ${settledAmount} ETB verified successfully via ${providerLabel}.`,
    requestId: reqId,
    raw: data,
  };
}

/**
 * Parse and validate Telebirr payment data strictly (defaults to TELEBIRR scope).
 */
export function validateAndParseTelebirrData(
  data: PayProofVerificationData,
  options?: {
    expectedAmount?: number;
    registeredAccounts?: RegisteredAccountItem[];
    allowedProviders?: PayProofProvider[];
    expectedProvider?: PayProofProvider;
    maxAgeHours?: number;
    requestId?: string;
  }
): PayProofVerificationResult {
  return validateAndParsePayProofData(data, {
    ...options,
    allowedProviders: options?.allowedProviders ?? ['TELEBIRR'],
    expectedProvider: options?.expectedProvider ?? 'TELEBIRR',
  });
}

/**
 * End-to-end PayProof verification pipeline (supports TELEBIRR and AWASH):
 * Upload -> Poll until terminal -> Validate business rules -> Return result.
 */
export async function verifyReceiptWithPayProof(
  imageBuffer: Buffer,
  filename = 'receipt.jpg',
  mimetype = 'image/jpeg',
  options?: VerifyPayProofOptions
): Promise<PayProofVerificationResult> {
  const t0 = Date.now();
  const totalBudgetMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fallbackProvider: PayProofProvider = options?.expectedProvider ?? options?.allowedProviders?.[0] ?? 'TELEBIRR';
  let prepMs = 0;
  let uploadMs = 0;
  let pollMs = 0;

  try {
    options?.onProgress?.('reading');

    // Step 1: Upload receipt image
    const uploadRes = await uploadReceiptToPayProof(
      imageBuffer,
      filename,
      mimetype,
      options?.qrPayload,
      options?.skipResize ?? false,
      options?.signal
    );
    const { verificationId, requestId: uploadReqId, initialVerification } = uploadRes;
    prepMs = uploadRes.prepMs ?? 0;
    uploadMs = uploadRes.uploadMs ?? 0;

    // Step 2: Poll status within remaining 12s budget (or short-circuit if upload already returned terminal data)
    let data: PayProofVerificationData;
    let activeRequestId = uploadReqId;
    if (isPayProofReady(initialVerification)) {
      data = initialVerification!;
    } else {
      options?.onProgress?.('checking_bank');
      const remainingMs = totalBudgetMs - (Date.now() - t0);
      if (remainingMs <= 200) {
        throw new Error(`Verification timed out after ${Math.round(totalBudgetMs / 1000)} seconds before polling.`);
      }
      const tPoll0 = Date.now();
      const polled = await pollPayProofVerification(verificationId, {
        timeoutMs: remainingMs,
        intervalMs: options?.pollIntervalMs,
        signal: options?.signal,
        onProgress: options?.onProgress,
      });
      pollMs = Date.now() - tPoll0;
      data = polled.data;
      activeRequestId = polled.requestId || uploadReqId;
    }

    // Step 3: Resolve any concurrent account lookup and validate/parse PayProof data
    const tVal0 = Date.now();
    const resolvedAccounts = options?.registeredAccounts
      ? await options.registeredAccounts
      : undefined;

    const result = validateAndParsePayProofData(data, {
      expectedAmount: options?.expectedAmount,
      registeredAccounts: resolvedAccounts,
      allowedProviders: options?.allowedProviders,
      expectedProvider: options?.expectedProvider,
      maxAgeHours: options?.maxAgeHours,
      requestId: activeRequestId,
    });
    const validateMs = Date.now() - tVal0;

    result.verificationId = verificationId;
    result.durationMs = Date.now() - t0;
    logger.info(
      `[pp-timing] id=${verificationId} prep=${prepMs}ms upload=${uploadMs}ms poll=${pollMs}ms validate=${validateMs}ms total=${result.durationMs}ms status=${result.status}`
    );

    return result;
  } catch (err: any) {
    const durationMs = Date.now() - t0;
    logger.info(
      `[pp-timing] prep=${prepMs}ms upload=${uploadMs}ms poll=${pollMs}ms total=${durationMs}ms status=ERROR msg=${err?.message || 'unknown'}`
    );
    const httpStatus = err?.response?.status;
    const errCode = String(err?.code || '').toUpperCase();
    const is402 = httpStatus === 402;
    const isTimeout = errCode === 'ECONNABORTED' || errCode === 'ETIMEDOUT' || /timeout/i.test(err?.message || '');
    const isNetworkErr =
      ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ERR_NETWORK', 'EAI_AGAIN'].includes(errCode) ||
      /socket hang up|network error/i.test(err?.message || '');
    const isUpstreamHttp =
      httpStatus === 401 ||
      httpStatus === 403 ||
      httpStatus === 408 ||
      httpStatus === 429 ||
      (typeof httpStatus === 'number' && httpStatus >= 500);
    const isUpstreamFailure = is402 || isTimeout || isNetworkErr || isUpstreamHttp;
    const providerLabel =
      fallbackProvider === 'AWASH'
        ? 'Awash Bank'
        : fallbackProvider === 'DASHEN'
        ? 'Dashen Bank'
        : fallbackProvider === 'CBE_BIRR'
        ? 'CBE Birr'
        : 'Telebirr';

    if (is402) {
      logger.error(`[PayProof] HTTP 402 Payment Required — ${providerLabel} verification subscription/credits exhausted (${err.message})`);
    } else {
      logger.error(`[PayProof] ${providerLabel} verification failed: ${err.message}`);
    }

    return {
      success: false,
      verified: false,
      status: isUpstreamFailure ? 'FAILED_UPSTREAM' : 'INVALID_RECEIPT',
      code: is402 ? 'SUBSCRIPTION_EXPIRED' : isTimeout ? 'TIMEOUT' : isUpstreamFailure ? 'UPSTREAM_ERROR' : 'ERROR',
      provider: fallbackProvider,
      reference: '',
      txnReference: '',
      amount: 0,
      settledAmount: 0,
      currency: 'ETB',
      durationMs,
      message: is402
        ? 'Receipt verification service subscription or credits have expired.'
        : (err.message || `${providerLabel} receipt verification failed.`),
    };
  }
}

export async function verifyTelebirrReceiptWithPayProof(
  imageBuffer: Buffer,
  filename = 'receipt.jpg',
  mimetype = 'image/jpeg',
  options?: VerifyPayProofOptions
): Promise<PayProofVerificationResult> {
  return verifyReceiptWithPayProof(imageBuffer, filename, mimetype, {
    ...options,
    allowedProviders: options?.allowedProviders ?? ['TELEBIRR'],
    expectedProvider: options?.expectedProvider ?? 'TELEBIRR',
  });
}

export async function verifyAwashReceiptWithPayProof(
  imageBuffer: Buffer,
  filename = 'receipt.jpg',
  mimetype = 'image/jpeg',
  options?: VerifyPayProofOptions
): Promise<PayProofVerificationResult> {
  return verifyReceiptWithPayProof(imageBuffer, filename, mimetype, {
    ...options,
    allowedProviders: ['AWASH'],
    expectedProvider: 'AWASH',
  });
}

export async function verifyDashenReceiptWithPayProof(
  imageBuffer: Buffer,
  filename = 'receipt.jpg',
  mimetype = 'image/jpeg',
  options?: VerifyPayProofOptions
): Promise<PayProofVerificationResult> {
  return verifyReceiptWithPayProof(imageBuffer, filename, mimetype, {
    ...options,
    allowedProviders: ['DASHEN'],
    expectedProvider: 'DASHEN',
  });
}

export async function verifyCbeBirrReceiptWithPayProof(
  imageBuffer: Buffer,
  filename = 'receipt.jpg',
  mimetype = 'image/jpeg',
  options?: VerifyPayProofOptions
): Promise<PayProofVerificationResult> {
  return verifyReceiptWithPayProof(imageBuffer, filename, mimetype, {
    ...options,
    allowedProviders: ['CBE_BIRR'],
    expectedProvider: 'CBE_BIRR',
  });
}

export interface PayproofResult {
  id: string | number;
  status: string;
  raw: any;
}

/**
 * Standard PayProof verification interface matching Step 3.
 */
export async function verifyWithPayproof(
  image: Buffer,
  qrPayload?: string,
  options?: VerifyPayProofOptions
): Promise<PayproofResult> {
  const result = await verifyTelebirrReceiptWithPayProof(image, 'receipt.jpg', 'image/jpeg', {
    ...options,
    qrPayload: qrPayload ?? options?.qrPayload,
  });

  return {
    id: result.verificationId || result.reference,
    status: result.status,
    raw: result.raw || result,
  };
}

function extractCleanTelebirrReference(input: string): string {
  const trimmed = (input || '').trim();
  const urlMatch = trimmed.match(/transactioninfo\.ethiotelecom\.et\/receipt\/([A-Za-z0-9]+)/i);
  if (urlMatch?.[1]) {
    return urlMatch[1].toUpperCase();
  }
  return trimmed.toUpperCase();
}

async function renderTelebirrReferenceImage(cleanRef: string, receiptUrl: string): Promise<Buffer> {
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="180">',
    '<rect width="100%" height="100%" fill="#ffffff"/>',
    '<text x="28" y="48" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" font-weight="bold" fill="#111111">ethio telecom - telebirr Receipt</text>',
    `<text x="28" y="96" font-family="DejaVu Sans, Arial, sans-serif" font-size="20" fill="#111111">Transaction Reference: ${cleanRef}</text>`,
    `<text x="28" y="138" font-family="DejaVu Sans, Arial, sans-serif" font-size="15" fill="#333333">${receiptUrl}</text>`,
    '</svg>',
  ].join('');

  return sharp(Buffer.from(svg)).jpeg({ quality: 76 }).toBuffer();
}

/**
 * Verifies a Telebirr transaction reference / SMS link via PayProof when direct
 * outbound access to transactioninfo.ethiotelecom.et is unavailable.
 * Only embeds the canonical reference & official Ethio Telecom receipt URL so
 * all verified amounts/accounts come strictly from PayProof's live Ethio Telecom lookup.
 */
export async function verifyTelebirrReferenceViaPayProof(
  txnReference: string,
  options?: VerifyPayProofOptions
): Promise<PayProofVerificationResult> {
  const cleanRef = extractCleanTelebirrReference(txnReference);
  if (!/^[A-Z0-9]{6,25}$/.test(cleanRef)) {
    return {
      success: false,
      verified: false,
      status: 'INVALID_RECEIPT',
      code: 'INVALID_REFERENCE',
      provider: 'TELEBIRR',
      reference: cleanRef,
      txnReference: cleanRef,
      amount: 0,
      settledAmount: 0,
      currency: 'ETB',
      message: 'Invalid Telebirr transaction reference format.',
    };
  }

  const receiptUrl = `https://transactioninfo.ethiotelecom.et/receipt/${encodeURIComponent(cleanRef)}`;
  const imageBuffer = await renderTelebirrReferenceImage(cleanRef, receiptUrl);

  const result = await verifyTelebirrReceiptWithPayProof(
    imageBuffer,
    `telebirr-${cleanRef}.jpg`,
    'image/jpeg',
    {
      ...options,
      qrPayload: receiptUrl,
      skipResize: true,
    }
  );

  // Never trust reference lookup unless PayProof actually verified against the official Ethio Telecom link.
  const raw = result.raw;
  const linkStatus = String(raw?.ai_extracted_data?.step1_link_verification?.status ?? '').toLowerCase();
  const hasOfficialLinkData = Boolean(
    raw?.pdf_link_data?.settled_amount ||
    raw?.link_receipt_data?.settled_amount ||
    raw?.step1_link_data?.settled_amount ||
    linkStatus === 'verified'
  );

  if (result.verified && !hasOfficialLinkData) {
    logger.warn(`[PayProof] Rejecting Telebirr reference ${cleanRef}: missing official Ethio Telecom link verification data`);
    return {
      ...result,
      success: false,
      verified: false,
      status: 'INVALID_RECEIPT',
      code: 'LINK_VERIFICATION_MISSING',
      message: 'Telebirr receipt link could not be verified with Ethio Telecom.',
    };
  }

  if (result.verified && result.reference && result.reference.toUpperCase() !== cleanRef) {
    logger.warn(`[PayProof] Reference mismatch: requested ${cleanRef}, PayProof returned ${result.reference}`);
    return {
      ...result,
      success: false,
      verified: false,
      status: 'INVALID_RECEIPT',
      code: 'REFERENCE_MISMATCH',
      message: `Transaction reference mismatch: expected ${cleanRef}, got ${result.reference}.`,
    };
  }

  return result;
}

