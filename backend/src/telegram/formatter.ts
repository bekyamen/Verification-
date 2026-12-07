/**
 * formatter.ts — Format processVerification results into Telegram MarkdownV2 messages.
 *
 * Telegram MarkdownV2 requires escaping: _ * [ ] ( ) ~ ` > # + - = | { } . !
 * Characters inside inline code (backticks) do NOT need escaping.
 */

import { formatQuotaExceededTelegram } from './billingMessages';

/** Escape all Telegram MarkdownV2 reserved characters in a plain string. */
export function esc(text: string | null | undefined): string {
  if (!text) return '';
  return String(text).replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
}

/** Format a number as clean ETB currency amount, e.g. "10" or "10.50" */
export function fmtCleanAmount(val: any): string {
  const n = Number(val);
  if (isNaN(n) || val === null || val === undefined) return '0';
  if (n % 1 === 0) {
    return n.toLocaleString('en-US');
  }
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Format a number as "ETB 1,500.00" */
export function fmtAmount(val: any): string {
  const n = Number(val);
  if (isNaN(n) || val === null || val === undefined) return 'N/A';
  return `ETB ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Format Gregorian date as "13 Oct 2026, 11:13 PM" (Africa/Addis_Ababa timezone) */
export function formatGregorian(d: Date): string {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Addis_Ababa',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).formatToParts(d);

    const m: Record<string, string> = {};
    for (const p of parts) m[p.type] = p.value;
    const dayPeriod = m.dayPeriod ? m.dayPeriod.toUpperCase() : '';
    return `${m.day} ${m.month} ${m.year}, ${m.hour}:${m.minute} ${dayPeriod}`.trim();
  } catch {
    return d.toISOString();
  }
}

/**
 * Format Ethiopian Calendar date and 12-hour traditional cycle time.
 * e.g. "ጥቅምት 3, 2019, 5:13 ከምሽት"
 */
export function formatEthiopian(d: Date): string {
  try {
    const ethMonths = [
      'መስከረም', 'ጥቅምት', 'ኅዳር', 'ታኅሣሥ', 'ጥር', 'የካቲት',
      'መጋቢት', 'ሚያዝያ', 'ግንቦት', 'ሰኔ', 'ሐምሌ', 'ነሐሴ', 'ጳጉሜ',
    ];

    const parts = new Intl.DateTimeFormat('en-US-u-ca-ethiopic', {
      timeZone: 'Africa/Addis_Ababa',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    }).formatToParts(d);

    const m: Record<string, string> = {};
    for (const p of parts) m[p.type] = p.value;

    const ethYear = m.year;
    const monthIdx = parseInt(m.month, 10) - 1;
    const ethMonthName = ethMonths[monthIdx] || m.month;
    const ethDay = m.day;

    const addisHour = parseInt(m.hour, 10) % 24;
    const minute = String(m.minute).padStart(2, '0');

    // Ethiopian 12-hour cycle (day starts at 6:00 AM)
    let ethHour = (addisHour - 6) % 12;
    if (ethHour <= 0) ethHour += 12;

    let period = '';
    if (addisHour >= 6 && addisHour < 12) {
      period = 'ከጠዋቱ';
    } else if (addisHour >= 12 && addisHour < 18) {
      period = 'ከሰዓት';
    } else if (addisHour >= 18 && addisHour < 24) {
      period = 'ከምሽት';
    } else {
      period = 'ከሌሊቱ';
    }

    return `${ethMonthName} ${ethDay}, ${ethYear}, ${ethHour}:${minute} ${period}`;
  } catch {
    return '';
  }
}

/**
 * Format relative elapsed time from verification.
 * e.g. "26d 13h from verification", "2h 15m from verification", "5m from verification"
 */
export function formatRelativeTime(targetDate: Date, baseDate: Date = new Date()): string {
  try {
    const diffMs = Math.max(0, baseDate.getTime() - targetDate.getTime());
    const diffMinutes = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMinutes / 60);
    const days = Math.floor(diffHours / 24);
    const hours = diffHours % 24;
    const minutes = diffMinutes % 60;

    if (days > 0) {
      return `${days}d ${hours}h from verification`;
    }
    if (hours > 0) {
      return `${hours}h ${minutes}m from verification`;
    }
    if (minutes > 0) {
      return `${minutes}m from verification`;
    }
    return '0m from verification';
  } catch {
    return '';
  }
}

/** Check if a string looks like a person or business name rather than an account number / digits / asterisks */
export function isLikelyPersonOrBusinessName(name?: string | null): boolean {
  if (!name || typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (trimmed.length < 2) return false;
  const digitsAndStars = trimmed.replace(/[^0-9*]/g, '').length;
  return digitsAndStars / trimmed.length <= 0.5;
}

/** Extract credited party / recipient or payer name from result */
export function extractPartyName(result: any): string {
  // 1. Direct receiver name fields (prefer short to_name / receiverParty if provided)
  const directReceiver =
    result.to_name ||
    result.receiverParty ||
    result.receiverName ||
    result.accountHolderName ||
    result.receiver;

  if (typeof directReceiver === 'string' && directReceiver.trim()) {
    const trimmed = directReceiver.trim();
    if (isLikelyPersonOrBusinessName(trimmed)) {
      return trimmed;
    }
  }

  // 2. Raw upstream payload fields
  const raw = result.raw;
  if (raw) {
    if (typeof raw.to_name === 'string' && raw.to_name.trim() && isLikelyPersonOrBusinessName(raw.to_name)) {
      return raw.to_name.trim();
    }
    if (raw.pdf_link_data?.to_name && typeof raw.pdf_link_data.to_name === 'string' && isLikelyPersonOrBusinessName(raw.pdf_link_data.to_name)) {
      return raw.pdf_link_data.to_name.trim();
    }
    if (raw.link_receipt_data?.credited_party_name && typeof raw.link_receipt_data.credited_party_name === 'string' && isLikelyPersonOrBusinessName(raw.link_receipt_data.credited_party_name)) {
      return raw.link_receipt_data.credited_party_name.trim();
    }
    if (typeof raw.creditAccountHolder === 'string' && raw.creditAccountHolder.trim() && isLikelyPersonOrBusinessName(raw.creditAccountHolder)) {
      return raw.creditAccountHolder.trim();
    }
    if (typeof raw.creditAccountName === 'string' && raw.creditAccountName.trim() && isLikelyPersonOrBusinessName(raw.creditAccountName)) {
      return raw.creditAccountName.trim();
    }
    if (typeof raw.receiver === 'string' && raw.receiver.trim() && isLikelyPersonOrBusinessName(raw.receiver)) {
      return raw.receiver.trim();
    }
  }

  // 3. Raw scanned text heuristics (e.g. "for <Name> ETB-..." or "Credited to: <Name>")
  if (result.rawScannedText && typeof result.rawScannedText === 'string') {
    const nameMatch =
      result.rawScannedText.match(/(?:for|credited to|beneficiary|receiver|to)\s+([A-Za-z\s]{3,30})(?:\s+ETB|\s+on|\s+dated|\s+account|\n|$)/i);
    if (nameMatch && nameMatch[1] && nameMatch[1].trim() && !/^(ETB|CBE|BIRR|TELEBIRR)$/i.test(nameMatch[1].trim())) {
      return nameMatch[1].trim();
    }
  }

  // 4. Fallback to receiving account (if not masked digits) or payer name
  if (result.receivingAccount && typeof result.receivingAccount === 'string' && result.receivingAccount.trim()) {
    const acc = result.receivingAccount.trim();
    if (isLikelyPersonOrBusinessName(acc)) {
      return acc;
    }
  }

  if (result.payerName && typeof result.payerName === 'string' && result.payerName.trim() && isLikelyPersonOrBusinessName(result.payerName)) {
    return result.payerName.trim();
  }

  // 5. Last resort: receiving account (even if masked), or payer phone
  if (result.receivingAccount && typeof result.receivingAccount === 'string' && result.receivingAccount.trim()) {
    return result.receivingAccount.trim();
  }

  if (result.payerPhone && typeof result.payerPhone === 'string' && result.payerPhone.trim()) {
    return result.payerPhone.trim();
  }
  return 'N/A';
}

/** Format account not registered / wrong receiver result into official company notice */
export function formatAccountNotRegistered(result: any): string {
  const cleanAmt = fmtCleanAmount(result.settledAmount ?? result.amount);
  const numAmt = Number(result.settledAmount ?? result.amount ?? 0);
  const amtStr = !isNaN(numAmt) ? numAmt.toFixed(2) : cleanAmt;

  const recName =
    (result.raw as any)?.pdf_link_data?.to_name ||
    (result.raw as any)?.link_receipt_data?.credited_party_name ||
    result.receiverName ||
    result.to_name ||
    (result.raw as any)?.to_name ||
    extractPartyName(result) ||
    'Unknown';

  const recAcc =
    result.receivingAccount ||
    result.receiverAccount ||
    (result.raw as any)?.pdf_link_data?.to_account ||
    (result.raw as any)?.to_account ||
    (result.raw as any)?.link_receipt_data?.credited_party_account_no ||
    '';

  const provStr = esc(String(result.provider ?? 'TELEBIRR').toUpperCase());
  const party = extractPartyName(result);

  const rawTxDate = result.transactionDate || (result.raw as any)?.transaction_date || result.createdAt;
  const txDate = rawTxDate ? new Date(rawTxDate) : new Date();
  const validTxDate = isNaN(txDate.getTime()) ? new Date() : txDate;

  const rawVerifyDate = result.verifiedAt;
  const verifyDate = rawVerifyDate ? new Date(rawVerifyDate) : new Date();
  const validVerifyDate =
    isNaN(verifyDate.getTime()) || verifyDate.getTime() === validTxDate.getTime() ? new Date() : verifyDate;

  const gregStr = formatGregorian(validTxDate);
  const ethStr = formatEthiopian(validTxDate);
  const relStr = formatRelativeTime(validTxDate, validVerifyDate);

  return (
    `❌ *Account not registered — አካውንት አልተመዘገበም*\n\n` +
    `Payment of ETB ${esc(amtStr)} to "${esc(recName)}"${recAcc ? ` \\(${esc(recAcc)}\\)` : ''} at ${provStr} is not registered to your company\\. If this account is yours, add it in Accounts so future receipts can verify\\.\n\n` +
    `ክፍያው ትክክል ነው፣ ነገር ግን የመድረሻ ድርጅት አካውንት አልተመዘገበም። የእርስዎ Accounts ውስጥ ያክሉት።\n` +
    `👥 *${esc(party)}*\n` +
    `📅 ${esc(gregStr)}\n` +
    (ethStr ? `   \\(${esc(ethStr)}\\)\n` : '') +
    (relStr ? `   ${esc(relStr)}` : '')
  );
}

export interface FormatOptions {
  httpStatus: number;
  result: any;
}

export function formatVerificationResult({ httpStatus, result }: FormatOptions): string {
  if (!result) {
    return '❓ *Unknown result* — no data returned\\.';
  }

  const status        = result.status as string | undefined;
  const provider      = String(result.provider ?? '?');
  const ref           = String(result.txnReference ?? result.id ?? result.reference ?? '?');
  const amount        = fmtAmount(result.amount);
  const expected      = result.expectedAmount != null ? fmtAmount(result.expectedAmount) : null;
  const payer         = esc(result.payerName || result.payerPhone || null) || 'N/A';
  const receiver      = esc(result.receivingAccount || null) || 'N/A';
  const message       = esc(result.message || null);

  switch (status) {
    case 'VERIFIED': {
      const cleanAmt = fmtCleanAmount(result.settledAmount ?? result.amount);
      const party = extractPartyName(result);

      const rawTxDate = result.transactionDate || result.createdAt;
      const txDate = rawTxDate ? new Date(rawTxDate) : new Date();
      const validTxDate = isNaN(txDate.getTime()) ? new Date() : txDate;

      const rawVerifyDate = result.verifiedAt;
      const verifyDate = rawVerifyDate ? new Date(rawVerifyDate) : new Date();
      const validVerifyDate =
        isNaN(verifyDate.getTime()) || verifyDate.getTime() === validTxDate.getTime() ? new Date() : verifyDate;

      const gregStr = formatGregorian(validTxDate);
      const ethStr = formatEthiopian(validTxDate);
      const relStr = formatRelativeTime(validTxDate, validVerifyDate);

      if (provider.toUpperCase() === 'AWASH') {
        const sender = esc(result.payerName || 'N/A');
        const maskedRec = esc(result.receivingAccount || 'N/A');
        const recName = esc(result.receiverName || party);
        return (
          `✅ *Verified / ተረጋግጧል*\n\n` +
          `🏦 \`AWASH \\(beta\\)\`\n` +
          `💰 *ETB ${cleanAmt}*\n` +
          `🔖 \`${esc(ref)}\`\n` +
          `👤 Sender / ላኪ: *${sender}*\n` +
          `📥 Receiver / ተቀባይ: \`${maskedRec}\` \\(${recName}\\)\n` +
          `📅 ${esc(gregStr)}\n` +
          (ethStr ? `   \\(${esc(ethStr)}\\)\n` : '') +
          (relStr ? `   ${esc(relStr)}` : '')
        );
      }

      return (
        `✅ *Verified / ተረጋግጧል*\n\n` +
        `🏦 \`${esc(provider)}\`\n` +
        `💰 *ETB ${cleanAmt}*\n` +
        `🔖 \`${esc(ref)}\`\n` +
        `👥 *${esc(party)}*\n` +
        `📅 ${esc(gregStr)}\n` +
        (ethStr ? `   \\(${esc(ethStr)}\\)\n` : '') +
        (relStr ? `   ${esc(relStr)}` : '')
      );
    }

    case 'NEEDS_REVIEW': {
      const cleanAmt = fmtCleanAmount(result.settledAmount ?? result.amount ?? 0);
      const rawTxDate = result.transactionDate || result.createdAt;
      const txDate = rawTxDate ? new Date(rawTxDate) : new Date();
      const validTxDate = isNaN(txDate.getTime()) ? new Date() : txDate;
      const gregStr = formatGregorian(validTxDate);
      const ethStr = formatEthiopian(validTxDate);
      return (
        `⚠️ *Needs Review / ክለሳ ያስፈልጋል*\n\n` +
        `🏦 \`${esc(provider)}${provider.toUpperCase() === 'AWASH' ? ' \\(beta\\)' : ''}\`\n` +
        `💰 *ETB ${cleanAmt}*\n` +
        `🔖 \`${esc(ref)}\`\n` +
        `👤 Sender / ላኪ: *${payer}*\n` +
        `📥 Receiver / ተቀባይ: \`${receiver}\`${result.receiverName ? ` \\(${esc(result.receiverName)}\\)` : ''}\n` +
        `📅 ${esc(gregStr)}${ethStr ? ` \\(${esc(ethStr)}\\)` : ''}\n\n` +
        `📋 ${message || 'Receiver account pattern matched, but the receiver name differs\\. Please verify manually\\.'}\n` +
        `የአካውንት ቁጥሩ ተመሳሳይ ቢሆንም የተቀባዩ ስም አልተዛመደም። እባክዎ በእጅ ያረጋግጡ።\n\n` +
        `_ℹ️ No verification credit was deducted\\._`
      );
    }

    case 'ACCOUNT_NOT_REGISTERED':
    case 'WRONG_RECEIVER': {
      if (provider.toUpperCase() === 'AWASH' && result.awashResult === 'MISMATCH') {
        const cleanAmt = fmtCleanAmount(result.settledAmount ?? result.amount ?? 0);
        const rawTxDate = result.transactionDate || result.createdAt;
        const txDate = rawTxDate ? new Date(rawTxDate) : new Date();
        const validTxDate = isNaN(txDate.getTime()) ? new Date() : txDate;
        const gregStr = formatGregorian(validTxDate);
        return (
          `❌ *Mismatch / ያልተዛመደ ደረሰኝ*\n\n` +
          `🏦 \`AWASH \\(beta\\)\`\n` +
          `💰 *ETB ${cleanAmt}*\n` +
          `🔖 \`${esc(ref)}\`\n` +
          `👤 Sender / ላኪ: *${payer}*\n` +
          `📥 Receiver / ተቀባይ: \`${receiver}\`\n` +
          `📅 ${esc(gregStr)}\n\n` +
          `📋 ${message || 'Receiver account does not match your registered Awash account\\.'}\n` +
          `ተቀባዩ አካውንት ከተመዘገበው የአዋሽ ባንክ አካውንትዎ ጋር አይዛመድም።`
        );
      }
      return formatAccountNotRegistered(result);
    }

    case 'FLAGGED_DUPLICATE': {
      const ownerName = result.ownerName || 'Beki Plc';
      const numAmt = Number(result.settledAmount ?? result.amount ?? 0);
      const amtStr = !isNaN(numAmt) ? numAmt.toFixed(2) : '0.00';
      const party = result.receiverParty || extractPartyName(result) || 'SADA';

      const rawVerifyDate = result.verifiedAt || result.createdAt;
      const verifyDate = rawVerifyDate ? new Date(rawVerifyDate) : new Date();
      const validVerifyDate = isNaN(verifyDate.getTime()) ? new Date() : verifyDate;

      const rawTxDate = result.transactionDate || result.verifiedAt || result.createdAt;
      const txDate = rawTxDate ? new Date(rawTxDate) : validVerifyDate;
      const validTxDate = isNaN(txDate.getTime()) ? validVerifyDate : txDate;

      const isoDateStr = validVerifyDate.toISOString().replace(/\.\d{3}Z$/, 'Z');
      const gregStr = formatGregorian(validTxDate);
      const ethStr = formatEthiopian(validTxDate);
      const relStr = formatRelativeTime(validTxDate, new Date());

      return (
        `🔄 *FLAGGED DUPLICATE / የተደገመ ደረሰኝ*\n\n` +
        `Already verified by *${esc(ownerName)}* at \`${isoDateStr}\`\\. Amount confirmed correct: *ETB ${esc(amtStr)}*\\.\n\n` +
        `ቀድሞውኑ በ*${esc(ownerName)}* በ\`${isoDateStr}\` ተረጋግጧል\\. የመጠን ማረጋገጫ፦ *ETB ${esc(amtStr)}*\\።\n` +
        `👥 *${esc(party)}*\n` +
        `📅 ${esc(gregStr)}\n` +
        (ethStr ? `   \\(${esc(ethStr)}\\)\n` : '') +
        (relStr ? `   ${esc(relStr)}\n` : '') +
        `\n_⚠ Duplicate blocked by CheckFlow ET_`
      );
    }

    case 'AMOUNT_MISMATCH':
      return (
        `❌ *${result.awashResult === 'UNDERPAID' ? 'UNDERPAID / ያልተሟላ ክፍያ' : 'AMOUNT MISMATCH'}*\n\n` +
        `The paid amount does not match the expected amount\\.\n` +
        `የተከፈለው መጠን ከሚጠበቀው ያነሰ ነው።\n\n` +
        `🏦 Provider: \`${esc(provider)}\`\n` +
        `🔖 Reference: \`${esc(ref)}\`\n` +
        (result.payerName ? `👤 Sender / ላኪ: *${payer}*\n` : '') +
        (result.receivingAccount ? `📥 Receiver / ተቀባይ: \`${receiver}\`\n` : '') +
        `💰 Actual paid: *${esc(amount)}*\n` +
        (expected ? `💵 Expected: *${esc(expected)}*\n` : '') +
        (result.shortfall != null ? `⚠️ Shortfall / የጎደለ: *${esc(fmtAmount(result.shortfall))}*\n` : '') +
        `\n_⚠ Mismatch recorded by CheckFlow ET_`
      );

    case 'INVALID_RECEIPT': {
      if (result.awashResult === 'UNVERIFIABLE' || result.code === 'UNVERIFIABLE') {
        return (
          `❔ *UNVERIFIABLE / ደረሰኙን ማንበብ አልተቻለም*\n\n` +
          `🏦 Provider: \`${esc(provider)}\`\n` +
          `📋 ${message || 'The receipt page could not be parsed right now\\.'}\n\n` +
          `ይህን የአዋሽ ደረሰኝ ገጽ ማንበብ አልተቻለም።\n` +
          `_ℹ️ No verification credit was deducted\\._`
        );
      }

      if (provider.toUpperCase() === 'AWASH' && result.awashResult === 'MISMATCH') {
        const cleanAmt = fmtCleanAmount(result.settledAmount ?? result.amount ?? 0);
        const rawTxDate = result.transactionDate || result.createdAt;
        const txDate = rawTxDate ? new Date(rawTxDate) : new Date();
        const validTxDate = isNaN(txDate.getTime()) ? new Date() : txDate;
        const gregStr = formatGregorian(validTxDate);
        return (
          `❌ *MISMATCH / የደረሰኝ አለመዛመድ*\n\n` +
          `🏦 \`AWASH \\(beta\\)\`\n` +
          `💰 *ETB ${cleanAmt}*\n` +
          `🔖 \`${esc(ref)}\`\n` +
          `👤 Sender / ላኪ: *${payer}*\n` +
          `📥 Receiver / ተቀባይ: \`${receiver}\`\n` +
          `📅 ${esc(gregStr)}\n\n` +
          `📋 ${message}\n` +
          `ደረሰኙ የጊዜ ገደብ ወይም የመረጃ መስፈርቱን አላሟላም።`
        );
      }

      const isNotRegistered =
        result.code === 'ACCOUNT_NOT_REGISTERED' ||
        result.code === 'WRONG_RECEIVER' ||
        /not registered|account not registered|wrong receiver|receiver account mismatch|receiver mismatch|not to your registered/i.test(result.message || '');

      if (isNotRegistered) {
        return formatAccountNotRegistered(result);
      }

      if (result.code === 'RECEIPT_TOO_OLD' || result.code === 'RECEIPT_EXPIRED') {
        return (
          `⏱️ *${esc('Receipt Expired / ጊዜው አልፏል')}*\n\n` +
          `${message || esc('This receipt is older than the allowed limit.')}\n` +
          `🏦 Provider: \`${esc(provider)}\``
        );
      }

      return (
        `❌ *${esc("Couldn't read the receipt — ደረሰኙን ማንበብ አልቻልንም")}*\n\n` +
        `${esc("We couldn't read the payment details from this receipt. Upload a clearer photo showing the amount, date, and transaction ID — or forward the SMS text.")}\n\n` +
        `${esc("የክፍያ ዝርዝሩን ከዚህ ደረሰኝ ማንበብ አልቻልንም። መጠኑ፣ ቀኑ እና የግብይት ቁጥሩ የሚታዩበት ግልጽ ፎቶ ይላኩ — ወይም የSMS ጽሑፉን ያስተላልፉ።")}`
      );
    }

    case 'FAILED_UPSTREAM':
      return (
        `🔌 *UPSTREAM ERROR*\n\n` +
        `Could not reach the bank's verification API\\. Please retry in a moment\\.\n` +
        (message ? `\nDetails: _${message}_` : '')
      );

    case 'QUOTA_EXCEEDED':
      if (result.balance) {
        return formatQuotaExceededTelegram(result.balance, 'both');
      }
      return (
        `⛔ *Verification Limit Reached / የማረጋገጫ ገደብ አልቋል*\n\n` +
        `${message || 'You have 0 verifications left\\. Use /buy to view plans & top\\-up packs\\.'}`
      );

    case 'NEEDS_INPUT':
    case 'NEEDS_SUFFIX':
      return (
        `ℹ️ *MORE INFORMATION NEEDED*\n\n` +
        (message ? message : 'Additional input is required to complete verification\\.')
      );

    default:
      // Fallback — show HTTP status + raw message if any
      if (httpStatus >= 500) {
        return `🆘 *SERVER ERROR* \\(${httpStatus}\\)\n\n` + (message || 'An internal error occurred\\. Please try again or contact support\\.');
      }
      if (message) return `ℹ️ ${message}`;
      return `❓ *Unexpected result* \\(status: ${esc(status)}, HTTP ${httpStatus}\\)`;
  }
}

/** One-liner status summary for logging / inline notifications */
export function formatStatusLine(result: any): string {
  const status = result?.status ?? 'UNKNOWN';
  const ref    = result?.txnReference ?? result?.reference ?? '?';
  const amt    = result?.amount != null ? ` ${fmtAmount(result.amount)}` : '';
  return `[${status}] ${ref}${amt}`;
}
