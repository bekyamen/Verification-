import { Provider } from '@prisma/client';
import { parseReceiptLink } from './receiptLink';
import { extractAndValidateAwashUrl } from './verifyAwash';
import { parseBoaReferenceAndSuffix, tryDecryptBoaQrPayload, validateBoaReceiptUrl } from './verifyAbyssinia';

export interface NormalizedPayload {
  provider: Provider;
  txnReference: string;
  receivingAccount?: string;
  senderAccount?: string;
  payerPhone?: string;
  amount?: number;
  printedDate?: Date;
  payerName?: string;
  receiptUrl?: string;
  tokenHash?: string;
}


export const dissectPayload = (input: string): NormalizedPayload => {
  const text = input.trim();
  const normalized: Partial<NormalizedPayload> = {
    provider: 'UNKNOWN'
  };

  // 0. Look for Awash Bank receipt URL alone or embedded in surrounding text
  const awashUrlCheck = extractAndValidateAwashUrl(text);
  if (awashUrlCheck) {
    if (!awashUrlCheck.ok) {
      normalized.provider = 'AWASH';
      normalized.txnReference = '';
      return normalized as NormalizedPayload;
    }
    normalized.provider = 'AWASH';
    normalized.txnReference = awashUrlCheck.token;
    normalized.receiptUrl = awashUrlCheck.url;
    normalized.tokenHash = awashUrlCheck.tokenHash;
    if (!text.includes('\n') && /^https?:\/\/\S+$/i.test(text)) {
      return normalized as NormalizedPayload;
    }
  }

  // 1. Look for CBE Token URL directly in text (from QR code or raw input)
  const embeddedTokenMatch = text.match(/https?:\/\/(?:mbreciept|mbreceipt)\.cbe\.com\.et\/([A-Za-z0-9-]+)/i);
  if (embeddedTokenMatch) {
      normalized.provider = 'CBE';
      normalized.txnReference = embeddedTokenMatch[1];
  }

  try {
    if (text.startsWith('http://') || text.startsWith('https://')) {
      // Only accept URLs that are genuine CBE or Telebirr receipt links (SSRF guard).
      const parsed = parseReceiptLink(text);
      if (!parsed) {
        // Unrecognised URL — do not follow or scrape
        normalized.provider = 'UNKNOWN';
        normalized.txnReference = '';
        return normalized as NormalizedPayload;
      }

      if (parsed.provider === 'AWASH') {
        normalized.provider = 'AWASH';
        normalized.txnReference = parsed.ref;
        normalized.receiptUrl = parsed.url;
        normalized.tokenHash = parsed.tokenHash;
      } else if (parsed.provider === 'BOA') {
        normalized.provider = 'BOA';
        const boaParts = parseBoaReferenceAndSuffix({ receiptUrl: parsed.url, txnReference: parsed.ref });
        normalized.txnReference = boaParts.reference || parsed.ref;
        if (boaParts.suffix) normalized.senderAccount = boaParts.suffix;
        normalized.receiptUrl = parsed.url;
      } else if (parsed.provider === 'CBE') {
        normalized.provider = 'CBE';
        // The ref from receiptLink is the token/path or query value;
        // also check for an FT reference in the original URL params.
        const urlObj = new URL(text);
        normalized.txnReference =
          urlObj.searchParams.get('ref') ||
          urlObj.searchParams.get('txnId') ||
          parsed.ref;
        normalized.receivingAccount =
          urlObj.searchParams.get('account') ||
          urlObj.searchParams.get('to') ||
          undefined;
      } else {
        // TELEBIRR
        normalized.provider = 'TELEBIRR';
        normalized.txnReference = parsed.ref;
      }

      if (normalized.txnReference) {
        if (!text.includes('\n')) {
          return normalized as NormalizedPayload;
        }
      }
    }
  } catch (e) {
    // Ignore URL parse errors
  }

  const upperText = text.toUpperCase();
  const rawCleanText = text.replace(/\s+/g, ' ');

  // Date parsing heuristic
  const dateMatch = rawCleanText.match(/(?:Date|Time|Date & Time)\s*:?\s*([\d\/-]+(?:\s+[\d:]+(?:\s*[APM]{2})?)?)/i) || 
                    rawCleanText.match(/([\d]{2}\/[\d]{2}\/[\d]{4}\s+[\d]{2}:[\d]{2}(?::[\d]{2})?)/);
  if (dateMatch && dateMatch[1]) {
     const pDate = new Date(dateMatch[1]);
     if (!isNaN(pDate.getTime())) {
         normalized.printedDate = pDate;
     }
  }

  // Amount parsing heuristic (Look for Transferred Amount first to avoid fee)
  // Priority 1: Telebirr screenshot OCR produces '-6 . 0 0 (ETB)' — spaced digits + parenthesized currency
  // We strip internal spaces from digit sequences and take absolute value (sender paid the amount)
  const spacedTelebirrAmount = rawCleanText.match(/-?\s*([\d][\d\s]*\.\s*[\d][\d\s]*)\s*\(\s*ETB\s*\)/i);
  const amountMatch = spacedTelebirrAmount
      ? [null, spacedTelebirrAmount[1].replace(/\s+/g, '')]
      : (
          rawCleanText.match(/(?:Transferred\s*Amount|Amount\s*Transferred)\s*:?\s*ETB\s*([\d,]+(?:\.\d{1,2})?)/i) || 
          rawCleanText.match(/(?:Transferred\s*Amount|Amount\s*Transferred)\s*:?\s*([\d,]+(?:\.\d{1,2})?)/i) ||
          rawCleanText.match(/(?:ETB|BIRR|AMOUNT|PAID)[:\s]*([\d,]+(?:\.\d{1,2})?)/i) || 
          rawCleanText.match(/([\d,]+(?:\.\d{1,2})?)[\s]*(?:ETB|BIRR)/i)
        );
  if (amountMatch && amountMatch[1]) {
     const parsedAmount = Math.abs(parseFloat(amountMatch[1].replace(/,/g, '')));
     if (!isNaN(parsedAmount) && parsedAmount > 0) {
         normalized.amount = parsedAmount;
     }
  }

  // If a validated Awash URL was extracted above, return immediately so other bank keywords in surrounding text cannot override it
  if (normalized.provider === 'AWASH' && normalized.receiptUrl && normalized.txnReference) {
    return normalized as NormalizedPayload;
  }

  const accountPattern = /(?:Payer|Sender)[^\n]*?(?:Account\s*:?\s*[A-Z0-9*]*(\d{4}))/i;
  let payerAccMatch = rawCleanText.match(accountPattern);
  if (!payerAccMatch) {
       payerAccMatch = rawCleanText.match(/(?:Payer|Sender)[^\n]*?(?:[A-Z0-9*]+(\d{4}))\b/i);
  }
  if (payerAccMatch) {
      normalized.senderAccount = payerAccMatch[1];
  }

  const recPattern = /(?:Receiver|Beneficiary)[^\n]*?(?:Account\s*:?\s*[A-Z0-9*]*(\d{4}))/i;
  let recAccMatch = rawCleanText.match(recPattern);
  if (!recAccMatch) {
       recAccMatch = rawCleanText.match(/(?:Receiver|Beneficiary)[^\n]*?(?:[A-Z0-9*]+(\d{4}))\b/i);
  }
  if (recAccMatch) {
      if (!normalized.receivingAccount) {
         normalized.receivingAccount = recAccMatch[1];
      }
  }

  // App/SMS Message fallback for missing fields
  // e.g. ETB 500.00 debited from AHIMED NUREDIN KELIFA for BEREKET TEREFE AYELE-ETB-9374 on 12-Jan-2025
  const smsMatch = rawCleanText.match(/debited from (.*?) for (.*?)[-\s]+(?:ETB|CBE)-*(\d{4})(?:\s+on\s+([\d-a-zA-Z\s:,]+?))?(?=\s+with\b|\s+ID\b|\.|$)/i);
  if (smsMatch) {
      if (!normalized.payerName) normalized.payerName = smsMatch[1].trim();
      if (!normalized.receivingAccount) normalized.receivingAccount = smsMatch[3];
      if (!normalized.printedDate && smsMatch[4]) {
         const pDate = new Date(smsMatch[4]);
         if (!isNaN(pDate.getTime())) normalized.printedDate = pDate;
      }
  }

  // Awash Specific
  const awashMatch = upperText.match(/\b(AW[A-Z0-9]{8,14})\b/);
  if (awashMatch || upperText.includes('AWASH')) {
    normalized.provider = 'AWASH';
    if (!normalized.txnReference) normalized.txnReference = awashMatch ? awashMatch[1] : extractGenericRef(upperText);
    return normalized as NormalizedPayload;
  }

  // CBE / CBE_BIRR
  if (upperText.includes('CBE BIRR') || upperText.includes('CBEBIRR')) {
    normalized.provider = 'CBE_BIRR';
    if (!normalized.txnReference) normalized.txnReference = extractGenericRef(upperText);
    normalized.payerPhone = (upperText.match(/251[79]\d{8}/))?.[0] || undefined;
    return normalized as NormalizedPayload;
  }
  
  // Bank of Abyssinia (BOA) AES-encrypted QR payload or URL embedded in text
  const decodedBoaQr = tryDecryptBoaQrPayload(text);
  if (decodedBoaQr) {
    normalized.provider = 'BOA';
    normalized.txnReference = decodedBoaQr.reference;
    normalized.amount = decodedBoaQr.amount;
    normalized.payerName = decodedBoaQr.payerName || undefined;
    normalized.senderAccount = decodedBoaQr.payerAccount || undefined;
    normalized.receivingAccount = decodedBoaQr.receiverAccount || undefined;
    normalized.printedDate = decodedBoaQr.date;
    return normalized as NormalizedPayload;
  }

  const embeddedBoaUrlMatch = text.match(/https:\/\/cs\.bankofabyssinia\.com\/\S+/i);
  if (embeddedBoaUrlMatch) {
    const validBoa = validateBoaReceiptUrl(embeddedBoaUrlMatch[0]);
    if (validBoa.ok) {
      normalized.provider = 'BOA';
      const boaParts = parseBoaReferenceAndSuffix({ receiptUrl: validBoa.url });
      normalized.txnReference = boaParts.reference || validBoa.combinedId;
      if (boaParts.suffix) normalized.senderAccount = boaParts.suffix;
      normalized.receiptUrl = validBoa.url;
      return normalized as NormalizedPayload;
    }
  }

  // CBE v2 receipt link or standalone v2- token (case-sensitive!)
  const cbeV2UrlMatch = text.match(/https?:\/\/(?:mbreciept|mbreceipt)\.cbe\.com\.et\/([A-Za-z0-9_-]{12,60})/i);
  const cbeV2TokenMatch = text.match(/\b(v2-[A-Za-z0-9_-]{10,60})\b/i);
  if (cbeV2UrlMatch?.[1] || cbeV2TokenMatch?.[1]) {
    normalized.provider = 'CBE';
    if (!normalized.txnReference) {
      normalized.txnReference = cbeV2UrlMatch?.[1] || cbeV2TokenMatch![1];
    }
    if (!normalized.receivingAccount) {
      normalized.receivingAccount = (upperText.match(/\b(1000\d{9}|100\d{8,11})\b/))?.[0] || undefined;
    }
    return normalized as NormalizedPayload;
  }

  if (normalized.provider === 'CBE' || upperText.includes('CBE') || upperText.includes('COMMERCIAL BANK')) {
    normalized.provider = 'CBE';
    const cbeRefMatch = upperText.match(/\b(FT[A-Z0-9]{8,14})\b/);
    if (!normalized.txnReference) {
      normalized.txnReference = cbeRefMatch ? cbeRefMatch[1] : extractGenericRef(upperText);
    }
    if (!normalized.receivingAccount) {
        normalized.receivingAccount = (upperText.match(/\b(1000\d{9}|100\d{8,11})\b/))?.[0] || undefined;
    }
    return normalized as NormalizedPayload;
  }

  if (upperText.includes('TELEBIRR') || upperText.includes('ETHIO TELECOM') || upperText.includes('TRANSACTION TO') || upperText.includes('TRANSFER MONEY') || upperText.includes('TRANSACTION NUMBER')) {
    normalized.provider = 'TELEBIRR';
    if (!normalized.txnReference) {
      // Telebirr transaction numbers are 10-11 alphanumeric chars containing both letters & digits
      // e.g. DJD5QVJV5EN, TT12345678A
      // Look for them near the 'Transaction Numb' or 'Transaction Number' label first
      const telebirrLabelMatch = upperText.match(/TRANSACTION\s+(?:NUMB(?:ER)?|NO|ID)\s*:?\s*([A-Z0-9]{8,15})/) ||
                                  upperText.match(/(?:TXN|REF(?:ERENCE)?)\s*(?:NO|NUMBER|ID)?\s*:?\s*([A-Z0-9]{8,15})/i);
      if (telebirrLabelMatch) {
        normalized.txnReference = telebirrLabelMatch[1];
      } else {
        // Fallback: a standalone 10-11 char token with both letters and digits (strict Telebirr format)
        const strictMatch = upperText.match(/\b(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*[0-9])[A-Z0-9]{10,11}\b/);
        normalized.txnReference = strictMatch ? strictMatch[0] : extractGenericRef(upperText);
      }
    }
    return normalized as NormalizedPayload;
  }

  if (/\bBOA\b/.test(upperText) || upperText.includes('ABYSSINIA')) {
    normalized.provider = 'BOA';
    const boaParts = parseBoaReferenceAndSuffix({ rawText: text });
    if (!normalized.txnReference) {
      normalized.txnReference = boaParts.reference || (upperText.match(/\b(FT[A-Z0-9]{8,14})\b/))?.[0] || extractGenericRef(upperText);
    }
    if (!normalized.senderAccount && boaParts.suffix) {
      normalized.senderAccount = boaParts.suffix;
    }
    return normalized as NormalizedPayload;
  }
  
  if (upperText.includes('DASHEN')) {
    normalized.provider = 'DASHEN';
    if (!normalized.txnReference) normalized.txnReference = extractGenericRef(upperText);
    return normalized as NormalizedPayload;
  }

  // Use word-boundary to avoid matching 'ZemenGEBEYA' ad banners on Telebirr receipts.
  // 'ZEMEN BANK' or standalone 'ZEMEN' as a bank keyword — not embedded in other words.
  if (/\bZEMEN\s+BANK\b/.test(upperText) || (/\bZEMEN\b/.test(upperText) && !upperText.includes('ZEMENGEBEYA') && !upperText.includes('ZEMEN GEBEYA'))) {
    normalized.provider = 'ZEMEN';
    if (!normalized.txnReference) normalized.txnReference = extractGenericRef(upperText);
    return normalized as NormalizedPayload;
  }
  
  if (upperText.includes('M-PESA') || upperText.includes('MPESA') || upperText.includes('SAFARICOM')) {
    normalized.provider = 'MPESA';
    if (!normalized.txnReference) normalized.txnReference = extractGenericRef(upperText);
    return normalized as NormalizedPayload;
  }

  if (upperText.includes('SIINQEE')) {
    normalized.provider = 'SIINQEE';
    if (!normalized.txnReference) normalized.txnReference = extractGenericRef(upperText);
    return normalized as NormalizedPayload;
  }

  if (!normalized.txnReference) normalized.txnReference = extractGenericRef(upperText);
  return normalized as NormalizedPayload;
};

const STOP_WORDS = new Set([
  'RECEIPT', 'SUCCESS', 'TRANSACTION', 'AMOUNT', 'COMPLETED', 
  'SUMMARY', 'DEBITED', 'CREDITED', 'COMMERCIAL', 'ETHIOPIA', 
  'BRANCH', 'TRANSFER', 'REASON', 'SERVICE', 'CHARGE', 'DISASTER'
]);

function extractGenericRef(text: string): string {
    const rx = /\b([A-Z0-9]{6,16})\b/g;
    let match;
    const candidates = [];
    
    while ((match = rx.exec(text)) !== null) {
        const word = match[1];
        // Strict safety check: Transaction references in Ethiopia are virtually always Alphanumeric.
        // It MUST contain at least one digit AND at least one letter. 
        // This completely prevents it from accidentally picking up normal English words like "COMPANY".
        if (/[0-9]/.test(word) && /[A-Z]/.test(word)) {
           candidates.push(word);
        }
    }
    
    if (candidates.length > 0) return candidates[0];
    
    return '';
}
