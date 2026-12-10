import '../polyfills';
import { createWorker, createScheduler, PSM } from 'tesseract.js';
const pdfParse = require('pdf-parse');
import { ExtractedReceiptData } from '../types';
import os from 'os';
import path from 'path';
import fs from 'fs';

const TELEBIRR_STOP_WORDS = new Set([
  'COMPLETED',
  'SUCCESSFUL',
  'TRANSFERRED',
  'TRANSACTION',
  'BENEFICIARY',
  'AVAILABLE',
  'TELEBIRR',
  'ETHIOTELECOM',
  'DOWNLOAD',
  'REFERENCE',
  'ACCOUNT',
  'DETAILS',
  'TRANSFER',
  'RECEIVED',
  'CREDITED',
  'PAYMENT',
  'RECEIPT',
  'INVOICE',
  'MERCHANT',
  'AMOUNT',
  'SERVICE',
  'NUMBER',
  'STATUS',
  'SETTLED',
]);

function isValidTelebirrCandidate(token: string): boolean {
  const upper = token.toUpperCase();
  if (upper.length < 8 || upper.length > 18) return false;
  if (TELEBIRR_STOP_WORDS.has(upper)) return false;
  if (/(?:ETB|BIRR)$/i.test(upper)) return false;
  if (/^\d{4}(?:AM|PM)$/i.test(upper) || /^\d{6,8}(?:AM|PM)$/i.test(upper)) return false;
  // Require both letters and digits, or at least not a pure English word
  const hasLetter = /[A-Z]/.test(upper);
  const hasDigit = /\d/.test(upper);
  return hasLetter && hasDigit;
}

export function looksLikeTelebirrText(rawText: string): boolean {
  const upper = rawText.toUpperCase().replace(/\s+/g, ' ');
  return (
    /TELEBIRR|TE1EBIRR|TELEB1RR|TELEBINR|TEIEBIRR/.test(upper) ||
    /ETHIO\s*TELECOM|ETHIOTELECOM|ETHI0\s*TELEC0M|TRANSACTIONINFO\.ETHIOTELECOM/.test(upper) ||
    upper.includes('TRANSACTION NUMBER') ||
    upper.includes('TRANSACTION TO') ||
    upper.includes('TRANSFER MONEY') ||
    upper.includes('PAYER TELEBIRR') ||
    upper.includes('CREDITED PARTY') ||
    upper.includes('SETTLED AMOUNT') ||
    upper.includes('TOTAL PAID AMOUNT') ||
    (upper.includes('TRANSACTION TIME') && upper.includes('TRANSACTION TYPE')) ||
    (upper.includes('YOU HAVE TRANSFERRED') && upper.includes('ETB')) ||
    (upper.includes('YOU HAVE RECEIVED') && upper.includes('ETB'))
  );
}

export function extractTelebirrReference(rawText: string): string | null {
  if (!rawText) return null;
  const upper = rawText.toUpperCase().replace(/\s+/g, ' ');

  // 0. Telebirr receipt portal URL
  const urlMatch = rawText.match(/ethiotelecom\.et\/receipt\/([A-Z0-9]{6,20})/i);
  if (urlMatch?.[1] && isValidTelebirrCandidate(urlMatch[1])) {
    return urlMatch[1].toUpperCase();
  }

  // 1. Strictly labeled patterns (require NUMBER/NO/ID/REF so "Transaction Completed" doesn't false-match)
  const labelRegexes = [
    /(?:TRANSACTION|TXN)\s*(?:NUMB(?:ER)?|NO\.?|ID|REF(?:ERENCE)?)\s*(?:IS)?\s*[:;\-|\s.]*\b([A-Z0-9]{8,18})\b/g,
    /(?:RECEIPT|INVOICE|ORDER)\s*(?:NUMB(?:ER)?|NO\.?|ID)\s*(?:IS)?\s*[:;\-|\s.]*\b([A-Z0-9]{8,18})\b/g,
    /(?:REF(?:ERENCE)?)\s*(?:NUMB(?:ER)?|NO\.?|ID)\s*(?:IS)?\s*[:;\-|\s.]*\b([A-Z0-9]{8,18})\b/g,
  ];
  for (const re of labelRegexes) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(upper)) !== null) {
      if (m[1] && isValidTelebirrCandidate(m[1])) {
        return m[1].toUpperCase();
      }
    }
  }

  // 2. Same-line or next-line value right after "Transaction Number" / "Receipt No" when OCR splits columns
  const multiLineMatch = rawText.match(
    /(?:Transaction|Txn|Receipt)\s*(?:Number|No\.?|ID|Ref(?:erence)?)\s*[:;\-|]?\s*(?:\r?\n\s*|\s+)([A-Z0-9]{8,18})\b/i
  );
  if (multiLineMatch?.[1] && isValidTelebirrCandidate(multiLineMatch[1])) {
    return multiLineMatch[1].toUpperCase();
  }

  // 3. Standalone Telebirr alphanumeric reference (8-14 chars, contains both letters & digits)
  const candidates = upper.match(/\b(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{8,14}\b/g) || [];
  for (const cand of candidates) {
    if (isValidTelebirrCandidate(cand)) {
      return cand;
    }
  }

  return null;
}

export const parseRawText = (rawText: string): ExtractedReceiptData => {
  const normalizedText = rawText.toUpperCase().replace(/\s+/g, ' ');

  let provider: ExtractedReceiptData['provider'] = 'UNKNOWN';
  let txnReference: string | null = null;
  let amount: number | null = null;

  // Amount extraction helper
  // Handles formats like:
  //   "ETB 6.00", "6.00 ETB", "AMOUNT: 1,500.00", "Settled Amount 500 Birr"
  //   "-6 . 0 0 (ETB)"  <- Telebirr app receipt (sender view, OCR-spaced digits)
  const extractAmount = (text: string): number | null => {
    // Pre-process: collapse OCR-space-padded decimals like "-6 . 0 0" => "6.00"
    const collapsed = text.replace(/-?\s*(\d[\d\s,]*)\s*\.\s*([\d\s]+)/g, (_m, intPart, decPart) => {
      return intPart.replace(/[\s,]/g, '') + '.' + decPart.replace(/\s/g, '');
    });

    const settledMatch = collapsed.match(/(?:SETTLED|TRANSFERRED|TOTAL\s+PAID)\s*AMOUNT[:\s)]*(-?[\d,]+(?:\.\d{1,2})?)/i);
    if (settledMatch && settledMatch[1]) {
      const n = parseFloat(settledMatch[1].replace(/,/g, ''));
      if (!isNaN(n) && n > 0) return Math.abs(n);
    }

    // Keyword-anchored patterns - also match "(ETB)" with optional parens
    const anchored =
      collapsed.match(/(?:ETB|BIRR|AMOUNT|PAID)[:\s)]*(-?[\d,]+(?:\.\d{1,2})?)/i) ||
      collapsed.match(/(-?[\d,]+(?:\.\d{1,2})?)\s*[\[(]?\s*(?:ETB|BIRR)\s*[\])]?/i);
    if (anchored && anchored[1]) {
      const n = parseFloat(anchored[1].replace(/,/g, ''));
      if (!isNaN(n) && n > 0) return Math.abs(n); // always positive (sender view is negative)
    }

    // Fallback: any properly-formatted decimal number
    const fallbackMatch = collapsed.match(/\b(\d{1,3}(?:,\d{3})*(?:\.\d{2}))\b/);
    if (fallbackMatch && fallbackMatch[1]) {
      return Math.abs(parseFloat(fallbackMatch[1].replace(/,/g, '')));
    }
    return null;
  };

  // Heuristics for Awash Bank / AwashBirr Pro (checked BEFORE loose 'FT' fallback)
  const awashUrlMatch = rawText.match(/https:\/\/awashpay\.awashbank\.com:8225\/[A-Za-z0-9_-]+/i);
  if (
    awashUrlMatch ||
    normalizedText.includes('AWASHBANK') ||
    normalizedText.includes('AWASH BANK') ||
    normalizedText.includes('AWASHBIRR') ||
    normalizedText.includes('AWASHPAY.AWASHBANK.COM') ||
    normalizedText.includes('EDRRF CONTRIBUTION')
  ) {
    provider = 'AWASH';
    if (awashUrlMatch) {
      txnReference = awashUrlMatch[0];
    } else {
      const awashTxnMatch =
        normalizedText.match(/(?:TRANSACTION\s*ID|TXN\s*ID|REF(?:ERENCE)?)[:\s]+([A-Z0-9_-]{8,32})/) ||
        normalizedText.match(/\b(\d{12,20})\b/);
      if (awashTxnMatch?.[1]) {
        txnReference = awashTxnMatch[1];
      }
    }
    amount = extractAmount(normalizedText);
  }

  // Heuristics for Bank of Abyssinia (BOA) — MUST run before CBE because BOA references also start with FT
  else if (
    normalizedText.includes('BANK OF ABYSSINIA') ||
    normalizedText.includes('ABYSSINIA') ||
    normalizedText.includes('WITHIN BOA') ||
    normalizedText.includes('CS.BANKOFABYSSINIA.COM') ||
    /\bBOA\b/.test(normalizedText)
  ) {
    provider = 'BOA';
    const boaCombinedMatch = normalizedText.match(/\b(FT[A-Z0-9]{13,20})\b/);
    const boaRefMatch = normalizedText.match(/\b(FT[A-Z0-9]{8,12})\b/);
    if (boaCombinedMatch?.[1]) {
      txnReference = boaCombinedMatch[1];
    } else if (boaRefMatch?.[1]) {
      txnReference = boaRefMatch[1];
    }
    amount = extractAmount(normalizedText);
  }

  // Heuristics for CBE Birr (checked BEFORE Commercial Bank of Ethiopia)
  else if (
    /\bCBE\s*BIRR\b/.test(normalizedText) ||
    normalizedText.includes('CBEBIRR') ||
    normalizedText.includes('CBEPAY1.CBE.COM.ET')
  ) {
    provider = 'CBE_BIRR';
    txnReference = extractTelebirrReference(rawText);
    amount = extractAmount(normalizedText);
  }

  // Heuristics for Telebirr (checked BEFORE loose 'FT' matching so words like AFTER/GIFT/FTB never steal Telebirr receipts)
  else if (looksLikeTelebirrText(rawText)) {
    provider = 'TELEBIRR';
    txnReference = extractTelebirrReference(rawText);
    amount = extractAmount(normalizedText);
  }

  // Heuristics for CBE (requires CBE keyword or actual FT+alphanumeric reference, never substring 'FT' inside words)
  else if (
    /\bCBE\b/.test(normalizedText) ||
    normalizedText.includes('COMMERCIAL BANK') ||
    /\bFT\s*[A-Z0-9]{8,14}\b/.test(normalizedText)
  ) {
    provider = 'CBE';
    // 1. Standard FT reference (8-14 alphanumeric characters)
    const cbeRefMatch = normalizedText.match(/\b(FT[A-Z0-9]{8,14})\b/);
    if (cbeRefMatch) {
      txnReference = cbeRefMatch[1];
    } else {
      // 2. Labeled: e.g. "TXN ID: FT26286ZF0XC" or "REFERENCE: FT..."
      const labeledMatch = normalizedText.match(/(?:TXN|TRANS|REF|TRANSACTION|REFERENCE)(?:\s*(?:ID|NO|NUMBER))?[:\s]+(FT[A-Z0-9]{8,14})\b/);
      if (labeledMatch) {
        txnReference = labeledMatch[1];
      } else {
        // 3. Spaced FT due to OCR: "FT 26286ZF0XC"
        const spacedMatch = normalizedText.match(/\bFT\s+([A-Z0-9]{8,14})\b/);
        if (spacedMatch) {
          txnReference = 'FT' + spacedMatch[1];
        } else {
          // 4. Glitch: F7 / FI / PT
          const altMatch = normalizedText.match(/\b(F[T|7|I|1][A-Z0-9]{8,14})\b/);
          if (altMatch) txnReference = 'FT' + altMatch[1].slice(2);
        }
      }
    }
    amount = extractAmount(normalizedText);
  }

  // Final sanitization
  return {
    provider,
    txnReference: txnReference || null,
    amount: amount || null,
    rawText
  };
};

let scheduler: any = null;
let initPromise: Promise<void> | null = null;

const cpuCount = os.cpus()?.length || 1;
const DEFAULT_WORKERS = cpuCount > 1 ? 2 : 1;
const WORKER_COUNT = process.env.OCR_WORKERS ? parseInt(process.env.OCR_WORKERS, 10) || DEFAULT_WORKERS : DEFAULT_WORKERS;

/** Locate local eng.traineddata to avoid CDN network overhead and latency */
function getLocalTessdataDir(): string | null {
  const candidates = [
    process.cwd(),
    path.resolve(process.cwd(), 'backend'),
    path.resolve(__dirname, '../../'),
    path.resolve(__dirname, '../..'),
    path.resolve(__dirname, '..'),
    '/app',
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'eng.traineddata'))) {
      return dir;
    }
  }
  return null;
}

/**
 * Initialize Tesseract scheduler with worker pool.
 * Does not keep a rejected promise on failure so subsequent requests can retry.
 */
async function initOcrScheduler(): Promise<void> {
  if (scheduler && scheduler.getNumWorkers() > 0) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const newScheduler = createScheduler();
      const localDir = getLocalTessdataDir();
      const workerOptions: any = {
        gzip: false,
        errorHandler: () => {},
      };
      if (localDir) {
        workerOptions.langPath = localDir;
      }

      for (let i = 0; i < WORKER_COUNT; i++) {
        const worker = await createWorker('eng', 1, workerOptions);
        await worker.setParameters({
          // PSM.AUTO handles multi-column receipt cards, headers, banners, and QR blocks
          // much more reliably than PSM.SINGLE_BLOCK.
          tessedit_pageseg_mode: PSM.AUTO,
        });
        newScheduler.addWorker(worker);
      }
      scheduler = newScheduler;
    } catch (err) {
      // Reset so next caller can attempt initialization again
      initPromise = null;
      throw err;
    }
  })();

  return initPromise;
}

/**
 * Pre-warm the Tesseract scheduler workers on server startup.
 */
export function warmOcrWorkers(): void {
  initOcrScheduler().catch((err) => {
    console.warn('[OCR] Worker pre-warm failed:', err?.message ?? err);
  });
}

export const warmOcr = () => initOcrScheduler().catch(() => undefined);

export async function terminateOcrWorkers(): Promise<void> {
  if (initPromise) {
    try {
      await initPromise;
    } catch {
      // Ignore init error during teardown
    }
  }
  if (scheduler) {
    try {
      await scheduler.terminate();
    } catch {
      // Ignore cleanup errors
    }
    scheduler = null;
    initPromise = null;
  }
}

interface PreprocessOptions {
  targetWidth: number;
  upscaleMinWidth?: number;
  contrastBoost?: boolean;
  skipSharpen?: boolean;
  binarize?: boolean;
}

/**
 * Pre-process an image buffer with sharp:
 *  - Auto-rotate (EXIF) & flatten transparency on white
 *  - Auto-detect dark-mode screenshots and invert blue channel to dark-on-white
 *  - Preserve native crisp glyphs (only upscale tiny thumbnails when upscaleMinWidth is requested)
 *  - Normalize contrast and emit lossless fast PNG
 */
async function preprocessImage(buf: Buffer, targetWidthOrOpts: number | PreprocessOptions): Promise<Buffer> {
  const opts: PreprocessOptions =
    typeof targetWidthOrOpts === 'number' ? { targetWidth: targetWidthOrOpts } : targetWidthOrOpts;

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sharpMod = require('sharp');
    const sharpFn: (input: Buffer, options?: any) => any = sharpMod.default ?? sharpMod;

    const base = sharpFn(buf, { failOn: 'none' }).rotate().flatten({ background: '#ffffff' });
    const meta = await base.metadata().catch(() => ({ width: 0, height: 0, channels: 3 }));
    const srcWidth = meta?.width || 0;

    // Detect predominantly dark images (dark-mode Telebirr/phone screenshots)
    let isDarkMode = false;
    try {
      const stats = await base.clone().resize(64, 64, { fit: 'fill' }).grayscale().stats();
      const meanLuma = stats?.channels?.[0]?.mean ?? 200;
      isDarkMode = meanLuma < 115;
    } catch {
      isDarkMode = false;
    }

    let pipeline = base;
    if (opts.upscaleMinWidth && srcWidth > 0 && srcWidth < opts.upscaleMinWidth) {
      pipeline = pipeline.resize({ width: opts.upscaleMinWidth, kernel: 'lanczos3' });
    } else {
      pipeline = pipeline.resize({ width: opts.targetWidth, withoutEnlargement: true });
    }

    if (isDarkMode) {
      // In dark-mode Telebirr screenshots, extracting the blue channel before negating
      // turns BOTH light-on-dark body text AND white-on-green banner amounts into crisp black-on-white.
      pipeline = (meta?.channels ?? 3) >= 3
        ? pipeline.extractChannel('blue').negate()
        : pipeline.grayscale().negate({ alpha: false });
    } else {
      pipeline = pipeline.grayscale();
    }
    pipeline = pipeline.normalize();

    if (opts.contrastBoost) {
      pipeline = opts.skipSharpen
        ? pipeline.linear(1.35, -35)
        : pipeline.linear(1.35, -35).sharpen({ sigma: 0.85 });
    }

    if (opts.binarize) {
      pipeline = pipeline.threshold(155);
    }

    return await pipeline.png({ compressionLevel: 1 }).toBuffer() as Buffer;
  } catch {
    return buf;
  }
}

/** Run an OCR job requesting only plain text */
async function runOcrJob(imgBuf: Buffer): Promise<string> {
  await initOcrScheduler();
  const res = await scheduler.addJob(
    'recognize',
    imgBuf,
    {},
    { text: true, hocr: false, tsv: false, box: false }
  );
  return res?.data?.text ?? '';
}

function mergeParsedCandidates(primary: ExtractedReceiptData, secondary: ExtractedReceiptData): ExtractedReceiptData {
  const bestProvider =
    primary.provider && primary.provider !== 'UNKNOWN'
      ? primary.provider
      : secondary.provider || 'UNKNOWN';
  const bestRef = primary.txnReference || secondary.txnReference || null;
  const bestAmount = primary.amount || secondary.amount || null;
  const combinedRaw = [primary.rawText, secondary.rawText].filter(Boolean).join('\n');

  return {
    provider: bestProvider,
    txnReference: bestRef,
    amount: bestAmount,
    rawText: primary.rawText?.trim() ? combinedRaw : secondary.rawText,
  };
}

export const parseFileBuffer = async (
  fileBuffer: Buffer,
  mimetype: string,
  options?: { fastMode?: boolean }
): Promise<ExtractedReceiptData> => {
  if (mimetype === 'application/pdf') {
    try {
      const pdfData = await pdfParse(fileBuffer);
      if (!pdfData.text || pdfData.text.trim().length === 0) {
        throw new Error("PDF parsing yielded empty text");
      }
      return parseRawText(pdfData.text);
    } catch (error) {
      throw new Error(`Failed to parse PDF: ${error instanceof Error ? error.message : 'Unknown PDF error'}`);
    }
  }

  const fastMode = Boolean(options?.fastMode);

  // Multi-tier Image OCR
  try {
    // Tier 1: Preserve legibility with smaller frame in fastMode for live camera captures (~840px)
    const tier1Buf = await preprocessImage(fileBuffer, {
      targetWidth: fastMode ? 840 : 1400,
      upscaleMinWidth: 420,
    });
    const text1 = await runOcrJob(tier1Buf);
    let parsed = parseRawText(text1);

    // Tier 2: Contrast-boosted pass if reference is still missing (or provider missing in non-fastMode)
    if (!parsed.txnReference || (!fastMode && parsed.provider === 'UNKNOWN')) {
      const tier2Buf = await preprocessImage(fileBuffer, {
        targetWidth: fastMode ? 920 : 1600,
        upscaleMinWidth: fastMode ? 760 : 1200,
        contrastBoost: true,
        skipSharpen: fastMode,
      });
      const text2 = await runOcrJob(tier2Buf);
      if (text2 && text2.trim().length > 0) {
        const parsed2 = parseRawText(text2);
        parsed = parsed2.txnReference
          ? mergeParsedCandidates(parsed2, parsed)
          : mergeParsedCandidates(parsed, parsed2);
      }
    }

    // Tier 3: Binarized pass for low-contrast screenshots (skipped in fastMode to keep live photos under 4-6s)
    if (!fastMode && !parsed.txnReference) {
      const tier3Buf = await preprocessImage(fileBuffer, {
        targetWidth: 1600,
        upscaleMinWidth: 1200,
        contrastBoost: true,
        binarize: true,
      });
      const text3 = await runOcrJob(tier3Buf);
      if (text3 && text3.trim().length > 0) {
        const parsed3 = parseRawText(text3);
        parsed = parsed3.txnReference
          ? mergeParsedCandidates(parsed3, parsed)
          : mergeParsedCandidates(parsed, parsed3);
      }
    }

    if (!parsed.rawText || parsed.rawText.trim().length === 0) {
      throw new Error("OCR yielded empty text");
    }

    return parsed;
  } catch (error) {
    throw new Error(`Failed to parse image: ${error instanceof Error ? error.message : 'Unknown OCR error'}`);
  }
};

/**
 * Fast crop-OCR pass (~0.3-0.8s) tailored for Telebirr screenshots:
 * crops the middle-lower transaction details band (Transaction Number / Time / Type)
 * so Tesseract skips the green banner & bottom chrome and extracts the reference quickly.
 */
export const extractTelebirrCropReference = async (
  fileBuffer: Buffer,
  mimetype: string,
  options?: { fastMode?: boolean }
): Promise<{ txnReference: string | null; amount: number | null; rawText: string } | null> => {
  if (mimetype === 'application/pdf') {
    try {
      const pdfData = await pdfParse(fileBuffer, { max: 1 });
      const text = pdfData?.text || '';
      return {
        txnReference: extractTelebirrReference(text),
        amount: parseRawText(text).amount,
        rawText: text,
      };
    } catch {
      return null;
    }
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sharpMod = require('sharp');
    const sharpFn: (input: Buffer, options?: any) => any = sharpMod.default ?? sharpMod;

    const fastMode = Boolean(options?.fastMode);
    const targetW = fastMode ? 840 : 1100;
    const base = sharpFn(fileBuffer, { failOn: 'none' }).rotate().flatten({ background: '#ffffff' });
    const meta = await base.metadata().catch(() => null);
    const w = meta?.width || 0;
    const h = meta?.height || 0;

    let work = base;
    if (w > 200 && h > Math.floor(w * 1.15)) {
      const top = Math.floor(h * 0.30);
      const cropHeight = Math.max(120, Math.min(h - top, Math.floor(h * 0.62)));
      work = work.extract({ left: 0, top, width: w, height: cropHeight });
    }

    // Single Sharp pipeline (avoid double encode/decode roundtrip)
    const croppedBuf = await work
      .resize({ width: w > 0 && w < 420 ? 420 : targetW, withoutEnlargement: w >= 420 })
      .grayscale()
      .normalize()
      .png({ compressionLevel: 1 })
      .toBuffer();

    const text = await runOcrJob(croppedBuf);
    if (!text || !text.trim()) return null;

    const parsed = parseRawText(text);
    const txnReference = parsed.txnReference || extractTelebirrReference(text);
    return {
      txnReference,
      amount: parsed.amount,
      rawText: text,
    };
  } catch {
    return null;
  }
};

export const scrapeURLSession = async (url: string): Promise<ExtractedReceiptData> => {
  try {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to fetch URL, status: ${response.status}`);
    }
    const htmlText = await response.text();
    // Simple HTML strip -> extract raw text
    const cleanText = htmlText.replace(/<[^>]*>?/gm, ' ');
    return parseRawText(cleanText);
  } catch (error) {
    throw new Error(`Failed to scrape URL: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
};
