import { esc, formatGregorian } from './formatter';
import { QuotaBalanceSummary } from '../services/quota.service';
import { getPublicCatalog } from '../config/plans';

export type Lang = 'en' | 'am' | 'both';

function fmtDateOnly(isoStr: string): string {
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr;
  return formatGregorian(d);
}

/**
 * Formats user-facing plan & pack summary lines.
 * STRICT RULE: Never display per-verification price; show only "price + number of verifications".
 */
export function buildPlansAndPacksLines(): { plain: string[]; md: string[] } {
  const catalog = getPublicCatalog();
  const plain: string[] = [];
  const md: string[] = [];

  plain.push('Plans (monthly verifications):');
  md.push('*Plans \\(Monthly Verifications\\)*');

  for (const plan of catalog.plans) {
    if (plan.code === 'FREE') {
      plain.push(`- Free: ${plan.monthlyVerifications} verifications/month (0 ETB)`);
      md.push(`• *Free*: ${plan.monthlyVerifications} verifications/month \\(0 ETB\\)`);
      continue;
    }
    const optsPlain = plan.options
      .map((o) => `${o.priceEtb.toLocaleString('en-US')} ETB/${o.billingCycleMonths === 1 ? '1m' : o.billingCycleMonths === 3 ? '3m' : '12m'}`)
      .join(' · ');
    const optsMd = plan.options
      .map((o) => `${esc(o.priceEtb.toLocaleString('en-US'))} ETB/${o.billingCycleMonths === 1 ? '1m' : o.billingCycleMonths === 3 ? '3m' : '12m'}`)
      .join(' · ');
    plain.push(`- ${plan.name} (${plan.code}): ${plan.monthlyVerifications.toLocaleString('en-US')} verifications/mo — ${optsPlain}`);
    md.push(`• *${esc(plan.name)}* \\(\`${plan.code}\`\\): ${esc(plan.monthlyVerifications.toLocaleString('en-US'))} verifications/mo — ${optsMd}`);
  }

  plain.push('');
  plain.push(`Top-up Packs (valid ${catalog.expiryMonths} months):`);
  md.push('');
  md.push(`*Top\\-up Packs \\(valid ${catalog.expiryMonths} months\\)*`);

  for (const pack of catalog.packs) {
    plain.push(`- ${pack.priceEtb.toLocaleString('en-US')} ETB = ${pack.verifications.toLocaleString('en-US')} verifications (${pack.code})`);
    md.push(`• *${esc(pack.priceEtb.toLocaleString('en-US'))} ETB* \\= *${esc(pack.verifications.toLocaleString('en-US'))} verifications* \\(\`${pack.code}\`\\)`);
  }

  return { plain, md };
}

/**
 * Plain-text bilingual (EN + AM) message returned in HTTP 402 QUOTA_EXCEEDED responses.
 */
export function buildQuotaExceededApiMessage(balance: QuotaBalanceSummary): string {
  const resetStr = fmtDateOnly(balance.monthlyResetAt);
  const { plain } = buildPlansAndPacksLines();

  return [
    `Verification limit reached (0 verifications left). Your monthly quota resets on ${resetStr}.`,
    `የማረጋገጫ ገደብዎ አልቋል (0 ማረጋገጫዎች ቀርተዋል)። ወርሃዊ ገደብዎ በ ${resetStr} ይታደሳል።`,
    '',
    ...plain,
  ].join('\n');
}

/**
 * Telegram MarkdownV2 bilingual (EN + AM) blocked message when quota is exhausted.
 */
export function formatQuotaExceededTelegram(balance: QuotaBalanceSummary, lang: Lang = 'both'): string {
  const resetStr = fmtDateOnly(balance.monthlyResetAt);
  const { md } = buildPlansAndPacksLines();

  const headerEn =
    `⛔ *Verification Limit Reached*\n` +
    `You have *0 verifications left* on the *${esc(balance.planName)}* plan\\.\n` +
    `📅 Next monthly reset: *${esc(resetStr)}*`;

  const headerAm =
    `⛔ *የማረጋገጫ ገደብ አልቋል*\n` +
    `በ*${esc(balance.planNameAm)}* ዕቅድ ላይ *0 ማረጋገጫዎች* ቀርተዋል\\.\n` +
    `📅 የሚቀጥለው ወርሃዊ ዳግም ማስጀመሪያ: *${esc(resetStr)}*`;

  const header =
    lang === 'en' ? headerEn : lang === 'am' ? headerAm : `${headerEn}\n\n${headerAm}`;

  return `${header}\n\n${md.join('\n')}\n\nUse /buy or open the Mini App to upgrade or buy a top\\-up pack\\.`;
}

/**
 * Telegram MarkdownV2 balance & plan status message (shows verifications left ONLY, never birr balance).
 */
export function formatPlanStatusTelegram(balance: QuotaBalanceSummary, lang: Lang = 'both'): string {
  const resetStr = fmtDateOnly(balance.monthlyResetAt);
  const pendingLine = balance.pendingPlanCode
    ? `\n⏳ Scheduled next period: *${esc(balance.pendingPlanCode)}*`
    : '';

  const enBlock =
    `📊 *Your Plan & Usage*\n` +
    `• Current Plan: *${esc(balance.planName)}*\n` +
    `• Monthly verifications left: *${balance.planRemaining}*\n` +
    `• Top\\-up verifications left: *${balance.topupRemaining}*\n` +
    `• Total verifications left: *${balance.totalRemaining}*\n` +
    `• Monthly reset: *${esc(resetStr)}*${pendingLine}`;

  const amBlock =
    `📊 *የእርስዎ ዕቅድ እና ቀሪ ማረጋገጫ*\n` +
    `• ዕቅድ: *${esc(balance.planNameAm)}*\n` +
    `• ወርሃዊ ቀሪ ማረጋገጫ: *${balance.planRemaining}*\n` +
    `• የቶፕ\\-አፕ ቀሪ ማረጋገጫ: *${balance.topupRemaining}*\n` +
    `• ጠቅላላ ቀሪ ማረጋገጫ: *${balance.totalRemaining}*\n` +
    `• ወርሃዊ እድሳት: *${esc(resetStr)}*`;

  if (lang === 'en') return `${enBlock}\n\nUse /buy to view plans & top\\-up packs\\.`;
  if (lang === 'am') return `${amBlock}\n\nዕቅዶችን ለማየት /buy ይጠቀሙ\\.`;
  return `${enBlock}\n\n${amBlock}\n\nUse /buy to upgrade or buy a top\\-up pack\\.`;
}

export function formatBuyCatalogTelegram(lang: Lang = 'both'): string {
  const catalog = getPublicCatalog();
  const { md } = buildPlansAndPacksLines();

  const payAccLines =
    catalog.paymentAccounts.length > 0
      ? catalog.paymentAccounts
          .map((a) =>
            a.provider === 'CBE'
              ? `🏦 *Commercial Bank of Ethiopia \\(CBE\\)*\nAccount number: \`${esc(a.accountNumber)}\`\nAccount name: ${esc(a.accountHolderName)}`
              : `📱 *Telebirr*\nPhone number: \`${esc(a.accountNumber)}\`\nAccount name: ${esc(a.accountHolderName)}`
          )
          .join('\n\n')
      : '• _Contact support or use the Mini App Plans tab to pay_';

  const title =
    lang === 'am'
      ? `💎 *ዕቅዶች እና ቶፕ\\-አፕ ፓኬጆች*`
      : lang === 'en'
      ? `💎 *Plans & Top\\-Up Packs*`
      : `💎 *Plans & Top\\-Up Packs / ዕቅዶች እና ቶፕ\\-አፕ ፓኬጆች*`;

  return (
    `${title}\n\n` +
    `${md.join('\n')}\n\n` +
    `*Pay to one of these accounts only:*\n\n` +
    `${payAccLines}\n\n` +
    `*How to pay:*\n` +
    `• Send the exact amount of your plan or top\\-up pack to one of the accounts above\\.\n` +
    `• Pick a package below or use \`/pay CBE <CODE> <REF_OR_SMS>\` \\/ \`/pay TELEBIRR <CODE> <REF_OR_SMS>\`\\.\n` +
    `• Your plan or top\\-up is activated automatically once verified\\. Payments sent to any other account cannot be verified\\.`
  );
}
