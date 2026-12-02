import crypto from 'crypto';
import fs from 'fs';
import https from 'https';
import axios from 'axios';
import * as cheerio from 'cheerio';
import logger from '../utils/logger';

const AWASH_HOST = 'awashpay.awashbank.com';
const AWASH_PORT = '8225';
const AWASH_PATH_REGEX = /^\/([A-Za-z0-9_-]{6,80})$/;
const AWASH_MAX_BYTES = 1024 * 1024; // 1 MB
const AWASH_TIMEOUT_MS = 10_000; // 10 seconds

export interface AwashParsedReceipt {
  transactionDate: Date;
  transactionDateRaw: string;
  transactionType: string;
  amount: number;
  charge?: string;
  vat?: string;
  edrrfContribution?: string;
  senderAccount: string;
  senderName: string;
  receiverAccount: string;
  receiverName: string;
  reason?: string;
  transactionId: string;
}

export type AwashUrlValidationResult =
  | { ok: true; url: string; token: string; tokenHash: string }
  | { ok: false; reason: string };

export function hashAwashToken(token: string): string {
  return crypto.createHash('sha256').update(token.trim()).digest('hex');
}

export function maskAwashName(name?: string | null): string {
  if (!name) return '***';
  return name
    .trim()
    .split(/\s+/)
    .map((part) => (part.length <= 2 ? `${part[0] || '*'}*` : `${part.slice(0, 2)}***`))
    .join(' ');
}

/**
 * Strictly validate an Awash Bank receipt URL before making any network request.
 * Protects against SSRF, lookalike hosts, HTTP downgrade, wrong ports, query strings,
 * credentials in URL, and directory traversal.
 */
export function validateAwashReceiptUrl(rawUrl: string): AwashUrlValidationResult {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { ok: false, reason: 'Receipt URL is empty.' };
  }

  const trimmed = rawUrl.trim();
  if (!trimmed.toLowerCase().startsWith('https://')) {
    return { ok: false, reason: 'Awash receipt link must use https:// scheme.' };
  }

  // Reject query strings or fragments even if empty (? or #)
  if (trimmed.includes('?') || trimmed.includes('#')) {
    return { ok: false, reason: 'Awash receipt link must not contain query strings or fragments.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'Invalid Awash receipt URL syntax.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Awash receipt link must use HTTPS.' };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: 'Awash receipt link must not include credentials.' };
  }

  if (parsed.hostname.toLowerCase() !== AWASH_HOST) {
    return { ok: false, reason: `Invalid Awash host "${parsed.hostname}".` };
  }

  if (parsed.port !== AWASH_PORT) {
    return { ok: false, reason: `Awash receipt link must use port :${AWASH_PORT}.` };
  }

  if (parsed.search !== '' || parsed.hash !== '') {
    return { ok: false, reason: 'Awash receipt link must not contain query strings.' };
  }

  const pathMatch = parsed.pathname.match(AWASH_PATH_REGEX);
  if (!pathMatch) {
    return { ok: false, reason: 'Invalid Awash receipt token path.' };
  }

  const token = pathMatch[1];
  const canonicalUrl = `https://${AWASH_HOST}:${AWASH_PORT}/${token}`;
  return {
    ok: true,
    url: canonicalUrl,
    token,
    tokenHash: hashAwashToken(token),
  };
}

/**
 * Extract an Awash URL from standalone input or pasted text and validate it strictly.
 * Returns null if no Awash-like URL is found; returns { ok: false } if an invalid/lookalike
 * Awash link is found so callers reject it without touching any network.
 */
export function extractAndValidateAwashUrl(input: string): AwashUrlValidationResult | null {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();

  // If pure URL candidate
  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    if (/awashpay\.awashbank\.com|awashbank/i.test(trimmed)) {
      return validateAwashReceiptUrl(trimmed);
    }
    return null;
  }

  // Embedded URL inside surrounding text/SMS
  const urlMatches = trimmed.match(/https?:\/\/[^\s"'<>()]+/gi) || [];
  for (const rawCandidate of urlMatches) {
    const cleaned = rawCandidate.replace(/[.,;!]+$/, '');
    if (/awashpay\.awashbank\.com|awashbank/i.test(cleaned)) {
      return validateAwashReceiptUrl(cleaned);
    }
  }

  return null;
}

/**
 * Parse "YYYY-MM-DD HH:mm:ss" as Ethiopia Time (UTC+3).
 */
export function parseAwashDateEat(raw: string): Date | null {
  const clean = (raw || '').trim().replace(/\s+/g, ' ');
  const m = clean.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6] || '0');

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  const isoEat = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] || '00'}+03:00`;
  const d = new Date(isoEat);
  if (Number.isNaN(d.getTime())) return null;

  // Guard rollover dates like 2026-02-31
  const eatCheck = new Date(d.getTime() + 3 * 60 * 60 * 1000);
  if (
    eatCheck.getUTCFullYear() !== year ||
    eatCheck.getUTCMonth() + 1 !== month ||
    eatCheck.getUTCDate() !== day
  ) {
    return null;
  }

  return d;
}

/**
 * Parse Awash amount field (e.g. "100,000 ETB", "1,250.50 ETB").
 */
export function parseAwashAmount(raw: string): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const m = raw.trim().match(/([\d,]+(?:\.\d{1,2})?)/);
  if (!m?.[1]) return null;
  const val = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(val) && val > 0 ? val : null;
}

function sanitizeSampleForLog(html: string): string {
  const stripped = (html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const masked = stripped.replace(/\b\d[\d*]{4,}\d\b/g, (s) => `${s.slice(0, 3)}***${s.slice(-2)}`);
  return masked.slice(0, 240);
}

function getSectionLabel($: cheerio.CheerioAPI, tableEl: any): string {
  const $table = $(tableEl);
  const parts: string[] = [];

  const captionText = $table.find('caption').first().text().trim();
  if (captionText) parts.push(captionText);

  const prevHeading = $table
    .prevAll('h1, h2, h3, h4, h5, h6, .section-title, .card-header, .panel-heading, p, div, strong')
    .first()
    .text()
    .trim();
  if (prevHeading) parts.push(prevHeading);

  const parentHeading = $table
    .parent()
    .children('h1, h2, h3, h4, h5, h6, .section-title, .card-header, .panel-heading')
    .first()
    .text()
    .trim();
  if (parentHeading) parts.push(parentHeading);

  const firstHeaderRow = $table.find('tr').first().find('th').text().trim();
  if (firstHeaderRow) parts.push(firstHeaderRow);

  return parts.join(' | ').toLowerCase();
}

export type ParseAwashHtmlResult =
  | { ok: true; data: AwashParsedReceipt }
  | { ok: false; reason: string; sanitizedSample: string };

/**
 * Parse Awash Bank receipt HTML strictly as untrusted static text using cheerio.
 * Only reads the "Transaction/Payment Information" <table class="info-table"> block,
 * ignoring Company/Customer Information tables.
 */
export function parseAwashReceiptHtml(html: string): ParseAwashHtmlResult {
  if (!html || typeof html !== 'string' || !html.trim()) {
    return { ok: false, reason: 'Empty receipt HTML response.', sanitizedSample: '' };
  }

  const $ = cheerio.load(html);
  const infoTables = $('table.info-table').toArray();
  if (infoTables.length === 0) {
    return {
      ok: false,
      reason: 'Could not find <table class="info-table"> on receipt page.',
      sanitizedSample: sanitizeSampleForLog(html),
    };
  }

  // Filter out Company Information & Customer Information tables; prefer Transaction/Payment Information
  const candidateTables: any[] = [];
  const preferredTables: any[] = [];

  for (const tbl of infoTables) {
    const label = getSectionLabel($, tbl);
    const isNonTxn =
      /\b(company|customer|merchant|client)\s+info(?:rmation)?\b/i.test(label) &&
      !/\b(transaction|payment)\b/i.test(label);
    if (isNonTxn) continue;

    if (/\b(transaction|payment)\s*(?:\/\s*payment)?\s*info(?:rmation)?\b/i.test(label)) {
      preferredTables.push(tbl);
    } else {
      candidateTables.push(tbl);
    }
  }

  const tablesToInspect = preferredTables.length > 0 ? preferredTables : candidateTables;
  if (tablesToInspect.length === 0) {
    return {
      ok: false,
      reason: 'Transaction/Payment Information table was not found on page.',
      sanitizedSample: sanitizeSampleForLog(html),
    };
  }

  // Extract 3-cell label/:/value rows case-insensitively regardless of row order
  const fields = new Map<string, string>();
  for (const tbl of tablesToInspect) {
    const rows = $(tbl).find('tr').toArray();
    for (const row of rows) {
      const cells = $(row).find('td, th').toArray();
      if (cells.length < 2) continue;

      let rawLabel = '';
      let rawValue = '';

      if (cells.length >= 3) {
        rawLabel = $(cells[0]).text().trim();
        const mid = $(cells[1]).text().trim();
        // Expect 3 cells (label, ":", value); still handle extra spacing safely
        if (mid === ':' || mid === '') {
          rawValue = $(cells[2]).text().trim();
        } else {
          continue;
        }
      } else {
        rawLabel = $(cells[0]).text().trim();
        rawValue = $(cells[1]).text().trim();
      }

      const normLabel = rawLabel.replace(/\s+/g, ' ').replace(/:$/, '').trim().toLowerCase();
      if (!normLabel) continue;
      if (!fields.has(normLabel)) {
        fields.set(normLabel, rawValue.replace(/\s+/g, ' ').trim());
      }
    }
  }

  const getField = (...aliases: string[]): string => {
    for (const alias of aliases) {
      const v = fields.get(alias.toLowerCase());
      if (v) return v;
    }
    return '';
  };

  const transactionDateRaw = getField('transaction date', 'tx date', 'date');
  const transactionType = getField('transaction type', 'payment type');
  const amountRaw = getField('amount', 'transfer amount');
  const charge = getField('charge', 'service charge') || undefined;
  const vat = getField('vat') || undefined;
  const edrrfContribution = getField('edrrf contribution', 'edrrf') || undefined;
  const senderAccount = getField('sender account', 'from account');
  const senderName = getField('sender name', 'from name');
  const receiverAccount = getField('receiver account', 'to account', 'beneficiary account');
  const receiverName = getField('receiver name', 'to name', 'beneficiary name');
  const reason = getField('reason', 'remark', 'narration') || undefined;
  const transactionId = getField('transaction id', 'txn id', 'reference', 'reference no');

  const transactionDate = parseAwashDateEat(transactionDateRaw);
  const amount = parseAwashAmount(amountRaw);

  const missing: string[] = [];
  if (!transactionDate) missing.push('Transaction Date');
  if (!transactionType) missing.push('Transaction Type');
  if (amount === null) missing.push('Amount');
  if (!senderAccount) missing.push('Sender Account');
  if (!senderName) missing.push('Sender Name');
  if (!receiverAccount) missing.push('Receiver Account');
  if (!receiverName) missing.push('Receiver Name');
  if (!transactionId) missing.push('Transaction ID');

  if (missing.length > 0 || !transactionDate || amount === null) {
    return {
      ok: false,
      reason: `Incomplete Awash receipt table (missing/invalid: ${missing.join(', ')}).`,
      sanitizedSample: sanitizeSampleForLog(html),
    };
  }

  return {
    ok: true,
    data: {
      transactionDate,
      transactionDateRaw,
      transactionType,
      amount,
      charge,
      vat,
      edrrfContribution,
      senderAccount,
      senderName,
      receiverAccount,
      receiverName,
      reason,
      transactionId,
    },
  };
}

export type AwashFetchAndParseResult =
  | {
      ok: true;
      url: string;
      tokenHash: string;
      tokenLast4: string;
      data: AwashParsedReceipt;
    }
  | {
      ok: false;
      kind: 'INVALID_URL' | 'UNVERIFIABLE' | 'PROVIDER_ERROR';
      message: string;
      attempts: number;
      tlsChainError?: boolean;
    };

export interface AwashFetchDeps {
  httpGet?: (
    url: string,
    config: {
      timeout: number;
      maxContentLength: number;
      maxBodyLength: number;
      maxRedirects: number;
      httpsAgent: https.Agent;
      headers: Record<string, string>;
    }
  ) => Promise<{ status: number; data: string }>;
  sleepFn?: (ms: number) => Promise<void>;
  baseBackoffMs?: number;
}

function buildAwashHttpsAgent(): https.Agent {
  let ca: string | Buffer | undefined;
  if (process.env.AWASH_CA_CERT_PEM) {
    ca = process.env.AWASH_CA_CERT_PEM.replace(/\\n/g, '\n');
  } else if (process.env.AWASH_CA_CERT_PATH && fs.existsSync(process.env.AWASH_CA_CERT_PATH)) {
    ca = fs.readFileSync(process.env.AWASH_CA_CERT_PATH);
  }
  return new https.Agent({
    rejectUnauthorized: true,
    ...(ca ? { ca } : {}),
  });
}

function isTlsChainError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return (
    /UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID/i.test(
      code
    ) || /unable to verify the first certificate|self-signed certificate|certificate has expired/i.test(msg)
  );
}

/**
 * Fetch and parse an Awash receipt URL with strict security guards:
 * - Strict SSRF URL validation before any request
 * - GET only, 10s timeout, 1MB max response, no redirects, no cookies, strict TLS
 * - Retry up to 2 times (3 attempts total) ONLY on network/timeout/5xx errors
 * - Never retries parse errors
 */
export async function fetchAndParseAwashReceipt(
  rawUrl: string,
  deps?: AwashFetchDeps
): Promise<AwashFetchAndParseResult> {
  const validated = validateAwashReceiptUrl(rawUrl);
  if (!validated.ok) {
    return {
      ok: false,
      kind: 'INVALID_URL',
      message: validated.reason,
      attempts: 0,
    };
  }

  const tokenLast4 = validated.token.slice(-4);
  const httpsAgent = buildAwashHttpsAgent();
  const sleepFn = deps?.sleepFn ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const baseBackoffMs = deps?.baseBackoffMs ?? 350;
  const doGet =
    deps?.httpGet ??
    (async (url, config) => {
      const res = await axios.get<string>(url, {
        ...config,
        responseType: 'text',
        decompress: true,
        validateStatus: (status) => status >= 200 && status < 600,
      });
      return { status: res.status, data: typeof res.data === 'string' ? res.data : String(res.data ?? '') };
    });

  const maxAttempts = 3; // initial + up to 2 retries
  let lastErrorMsg = 'Awash bank server request failed.';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await doGet(validated.url, {
        timeout: AWASH_TIMEOUT_MS,
        maxContentLength: AWASH_MAX_BYTES,
        maxBodyLength: AWASH_MAX_BYTES,
        maxRedirects: 0,
        httpsAgent,
        headers: {
          'User-Agent': 'Paycheck-Awash-Verifier/1.0',
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
          'Cache-Control': 'no-cache',
        },
      });

      if (response.status >= 300 && response.status < 400) {
        return {
          ok: false,
          kind: 'PROVIDER_ERROR',
          message: `Awash receipt URL returned a redirect (HTTP ${response.status}), which is blocked for security.`,
          attempts: attempt,
        };
      }

      if (response.status >= 500) {
        lastErrorMsg = `Awash bank server returned HTTP ${response.status}.`;
        logger.warn(`[AwashVerifier] ${lastErrorMsg} tokenHash=${validated.tokenHash.slice(0, 12)} attempt=${attempt}/${maxAttempts}`);
        if (attempt < maxAttempts) {
          await sleepFn(baseBackoffMs * attempt);
          continue;
        }
        return {
          ok: false,
          kind: 'PROVIDER_ERROR',
          message: `${lastErrorMsg} Please retry shortly.`,
          attempts: attempt,
        };
      }

      if (response.status !== 200) {
        // Non-5xx error (e.g. 404/400): do not retry
        return {
          ok: false,
          kind: 'UNVERIFIABLE',
          message: `Awash receipt page returned HTTP ${response.status} and could not be verified.`,
          attempts: attempt,
        };
      }

      if (Buffer.byteLength(response.data, 'utf8') > AWASH_MAX_BYTES) {
        return {
          ok: false,
          kind: 'UNVERIFIABLE',
          message: 'Awash receipt page exceeded maximum allowed size (1 MB).',
          attempts: attempt,
        };
      }

      const parsed = parseAwashReceiptHtml(response.data);
      if (!parsed.ok) {
        // Do NOT retry parse failures
        logger.warn(
          `[AwashVerifier] UNVERIFIABLE parse failure tokenHash=${validated.tokenHash.slice(0, 12)} (*${tokenLast4}): ${parsed.reason} sample="${parsed.sanitizedSample}"`
        );
        return {
          ok: false,
          kind: 'UNVERIFIABLE',
          message: `Awash receipt page could not be parsed (${parsed.reason}).`,
          attempts: attempt,
        };
      }

      return {
        ok: true,
        url: validated.url,
        tokenHash: validated.tokenHash,
        tokenLast4,
        data: parsed.data,
      };
    } catch (err: any) {
      if (isTlsChainError(err)) {
        logger.error(
          `[AwashVerifier] TLS certificate verification failed for ${AWASH_HOST} token=*${tokenLast4}: ${err?.code || err?.message}`
        );
        return {
          ok: false,
          kind: 'PROVIDER_ERROR',
          tlsChainError: true,
          message:
            'Awash TLS certificate verification failed. Pin the Awash host CA certificate using AWASH_CA_CERT_PATH or AWASH_CA_CERT_PEM rather than disabling TLS verification.',
          attempts: attempt,
        };
      }

      lastErrorMsg = err?.message || 'Network/timeout error calling Awash receipt server.';
      logger.warn(`[AwashVerifier] Fetch attempt=${attempt}/${maxAttempts} failed (*${tokenLast4}): ${lastErrorMsg}`);
      if (attempt < maxAttempts) {
        await sleepFn(baseBackoffMs * attempt);
        continue;
      }

      return {
        ok: false,
        kind: 'PROVIDER_ERROR',
        message: `Awash receipt lookup timed out or failed after ${attempt} attempts: ${lastErrorMsg}`,
        attempts: attempt,
      };
    }
  }

  return {
    ok: false,
    kind: 'PROVIDER_ERROR',
    message: lastErrorMsg,
    attempts: maxAttempts,
  };
}
