import { Bot, Context, InlineKeyboard } from 'grammy';
import {
  BillingCycleMonths,
  getPlanDefinition,
  getPlanPriceEtb,
  getPlansConfig,
  getPlatformBillingAccounts,
  getTopupPackDefinition,
  getTopupPacksConfig,
} from '../config/plans';
import {
  adminApprovePayment,
  adminListPayments,
  adminRefundPayment,
  adminRejectPayment,
  createPurchaseIntent,
  submitPaymentAndApply,
} from '../services/billing.service';
import { formatBuyCatalogTelegram, Lang } from './billingMessages';
import logger from '../utils/logger';

export interface BillingUserCtx {
  userId: string;
  organizationId: string;
  isAdmin?: boolean;
  preferredLanguage?: string;
}

interface PendingProofSession {
  organizationId: string;
  userId: string;
  purchaseIntentId: string;
  kind: 'SUBSCRIPTION' | 'TOPUP_PACK';
  targetCode: string;
  billingCycleMonths: BillingCycleMonths;
  requiredAmountEtb: number;
  provider?: 'CBE' | 'TELEBIRR';
  lang: Lang;
  expiresAt: number;
}

const pendingProofByChat = new Map<number, PendingProofSession>();

export function clearBillingProofSession(chatId: number): void {
  pendingProofByChat.delete(chatId);
}

export function hasBillingProofSession(chatId: number): boolean {
  const s = pendingProofByChat.get(chatId);
  if (!s) return false;
  if (Date.now() > s.expiresAt) {
    pendingProofByChat.delete(chatId);
    return false;
  }
  return true;
}

function escapeHtml(text: string | null | undefined): string {
  if (!text) return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildCatalogKeyboard(): InlineKeyboard {
  const plans = getPlansConfig();
  const packs = getTopupPacksConfig();
  const kb = new InlineKeyboard()
    .text(`Lite (${plans.LITE.pricesEtb[1]} ETB)`, 'buy_pick:SUBSCRIPTION:LITE:1')
    .text(`Basic 1m (${plans.BASIC.pricesEtb[1]} ETB)`, 'buy_pick:SUBSCRIPTION:BASIC:1')
    .row()
    .text(`Basic 3m (${plans.BASIC.pricesEtb[3]} ETB)`, 'buy_pick:SUBSCRIPTION:BASIC:3')
    .text(`Basic 12m (${plans.BASIC.pricesEtb[12]} ETB)`, 'buy_pick:SUBSCRIPTION:BASIC:12')
    .row()
    .text(`Business 1m (${plans.BUSINESS.pricesEtb[1]} ETB)`, 'buy_pick:SUBSCRIPTION:BUSINESS:1')
    .text(`Business 3m (${plans.BUSINESS.pricesEtb[3]} ETB)`, 'buy_pick:SUBSCRIPTION:BUSINESS:3')
    .row()
    .text(`Business 12m (${plans.BUSINESS.pricesEtb[12]} ETB)`, 'buy_pick:SUBSCRIPTION:BUSINESS:12')
    .row()
    .text(`Pack ${packs.PACK_250.priceEtb} ETB (${packs.PACK_250.verifications})`, 'buy_pick:TOPUP_PACK:PACK_250:1')
    .text(`Pack ${packs.PACK_500.priceEtb} ETB (${packs.PACK_500.verifications})`, 'buy_pick:TOPUP_PACK:PACK_500:1')
    .row()
    .text(`Pack ${packs.PACK_1000.priceEtb} ETB (${packs.PACK_1000.verifications})`, 'buy_pick:TOPUP_PACK:PACK_1000:1');
  return kb;
}

function formatPaymentOutcomeHtml(res: any, targetCode: string): string {
  const noticeLine = res.fallbackNotice ? `\n<i>ℹ️ ${escapeHtml(res.fallbackNotice)}</i>` : '';

  if (res.ok) {
    const b = res.balance;
    const overpayLine =
      res.overpaymentEtb && res.overpaymentEtb > 0
        ? `\n<i>ℹ️ Overpayment of ${res.overpaymentEtb} ETB was logged for admin review.</i>`
        : '';
    return (
      `✅ <b>Payment Verified &amp; Activated!</b>\n` +
      `Package: <b>${escapeHtml(targetCode)}</b>\n` +
      `Plan: <b>${escapeHtml(b?.planCode || targetCode)}</b>\n` +
      `Remaining verifications: <b>${b?.totalRemaining ?? 0}</b>` +
      `${noticeLine}${overpayLine}`
    );
  }

  if (res.pending || res.code === 'PAYMENT_PENDING') {
    return (
      `⏳ <b>Payment Saved as Pending</b>\n` +
      `${escapeHtml(res.message)}\n` +
      `We will retry automatically and notify you once confirmed.` +
      `${noticeLine}`
    );
  }

  if (res.code === 'UNDERPAID') {
    return (
      `⚠️ <b>Partial Payment Verified (${res.paidEtb ?? 0} / ${res.requiredAmountEtb ?? 0} ETB)</b>\n` +
      `Shortfall remaining: <b>${res.shortfallEtb ?? 0} ETB</b>\n` +
      `Please pay the remaining <b>${res.shortfallEtb ?? 0} ETB</b> to the same receiving account and send your second confirmation SMS or reference here (or contact an admin for review).` +
      `${noticeLine}`
    );
  }

  return `❌ <b>Payment Could Not Be Verified</b>\n${escapeHtml(res.message || res.error || 'Unknown error')}${noticeLine}`;
}

/**
 * Registers interactive /buy, /pay, payment-proof listener, and /admin_* payment review commands.
 */
export function registerBillingWizard(
  bot: Bot,
  deps: {
    resolveUserContext: (fromId: number | undefined) => Promise<BillingUserCtx | null>;
    isBotPlatformAdmin: (fromId: number | undefined) => boolean;
  }
): void {
  // /buy — show catalog with interactive inline selection buttons
  bot.command(['buy', 'topup', 'plans'], async (ctx) => {
    try {
      const userCtx = await deps.resolveUserContext(ctx.from?.id);
      const lang = (userCtx?.preferredLanguage as Lang) || 'both';
      const catalogText = formatBuyCatalogTelegram(lang);
      await ctx.reply(catalogText, {
        parse_mode: 'MarkdownV2',
        reply_markup: buildCatalogKeyboard(),
      });
    } catch (err: any) {
      logger.error(`[telegram] /buy error: ${err.message}`);
    }
  });

  // Inline selection step 1: create PurchaseIntent and display receiving accounts
  bot.callbackQuery(/^buy_pick:(SUBSCRIPTION|TOPUP_PACK):([A-Z0-9_]+):(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    const userCtx = await deps.resolveUserContext(ctx.from?.id);
    if (!userCtx) {
      await ctx.reply('⚠️ Please link/register your account first using /start.');
      return;
    }
    if (userCtx.isAdmin === false) {
      await ctx.reply('🔒 Only business admins can purchase plans or top-up packs.');
      return;
    }

    const kind = ctx.match[1] as 'SUBSCRIPTION' | 'TOPUP_PACK';
    const targetCode = ctx.match[2];
    const cycle = parseInt(ctx.match[3], 10) as BillingCycleMonths;
    const lang = (userCtx.preferredLanguage as Lang) || 'both';

    const intentRes = await createPurchaseIntent({
      organizationId: userCtx.organizationId,
      userId: userCtx.userId,
      kind,
      targetCode,
      billingCycleMonths: cycle,
    });

    if (!intentRes.ok) {
      await ctx.reply(`❌ ${intentRes.message}`);
      return;
    }

    const intent = intentRes.intent;
    const accounts = intentRes.accounts;
    const cbeAcc = accounts.find((a) => a.provider === 'CBE');
    const tbAcc = accounts.find((a) => a.provider === 'TELEBIRR');
    const pkgLabel =
      kind === 'SUBSCRIPTION'
        ? `${getPlanDefinition(targetCode)?.name || targetCode} (${cycle} month${cycle > 1 ? 's' : ''})`
        : `${getTopupPackDefinition(targetCode)?.name || targetCode} (${getTopupPackDefinition(targetCode)?.verifications || 0} verifications)`;

    if (ctx.chat?.id) {
      pendingProofByChat.set(ctx.chat.id, {
        organizationId: userCtx.organizationId,
        userId: userCtx.userId,
        purchaseIntentId: intent.id,
        kind,
        targetCode,
        billingCycleMonths: cycle,
        requiredAmountEtb: intent.requiredAmountEtb,
        lang,
        expiresAt: Date.now() + 60 * 60 * 1000,
      });
    }

    const msgLines = [
      `🧾 <b>${escapeHtml(pkgLabel)} — ${intent.requiredAmountEtb.toLocaleString('en-US')} ETB</b>`,
      '',
      `<b>Pay to one of these accounts only</b>`,
      '',
      cbeAcc
        ? [
            `🏦 <b>Commercial Bank of Ethiopia (CBE)</b>`,
            `Account number: <code>${escapeHtml(cbeAcc.accountNumber)}</code>`,
            `Account name: ${escapeHtml(cbeAcc.accountHolderName)}`,
          ].join('\n')
        : '',
      cbeAcc && tbAcc ? '' : '',
      tbAcc
        ? [
            `📱 <b>Telebirr</b>`,
            `Phone number: <code>${escapeHtml(tbAcc.accountNumber)}</code>`,
            `Account name: ${escapeHtml(tbAcc.accountHolderName)}`,
          ].join('\n')
        : '',
      '',
      `<b>How to pay</b>`,
      `• Send the exact amount of your plan or top-up pack to one of the accounts above.`,
      `• Return here and choose CBE or Telebirr below, whichever you paid with.`,
      `• Enter the reference number or paste the confirmation SMS, and we will verify your payment automatically. Payments sent to any other account cannot be verified.`,
      lang !== 'en'
        ? `\n<i>ክፍያውን ከላይ ወደተጠቀሱት ሂሳቦች ብቻ ከላኩ በኋላ የከፈሉበትን መንገድ (CBE ወይም Telebirr) ይምረጡ።</i>`
        : '',
    ]
      .filter((l) => l !== '')
      .join('\n');

    const kb = new InlineKeyboard()
      .text('🏦 CBE', `buy_prov:${intent.id}:CBE`)
      .text('📱 Telebirr', `buy_prov:${intent.id}:TELEBIRR`)
      .row()
      .text('❌ Cancel', `buy_cancel:${intent.id}`);

    await ctx.reply(msgLines, { parse_mode: 'HTML', reply_markup: kb });
  });

  // Inline selection step 2: choose provider and prompt for SMS / txn reference
  bot.callbackQuery(/^buy_prov:([a-f0-9-]+):(CBE|TELEBIRR)$/i, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    const chatId = ctx.chat?.id;
    const intentId = ctx.match[1];
    const provider = ctx.match[2].toUpperCase() as 'CBE' | 'TELEBIRR';
    const userCtx = await deps.resolveUserContext(ctx.from?.id);
    if (!userCtx || !chatId) {
      await ctx.reply('⚠️ Please link/register your account first using /start.');
      return;
    }

    const existing = pendingProofByChat.get(chatId);
    pendingProofByChat.set(chatId, {
      organizationId: userCtx.organizationId,
      userId: userCtx.userId,
      purchaseIntentId: intentId,
      kind: existing?.kind || 'TOPUP_PACK',
      targetCode: existing?.targetCode || 'PACK_250',
      billingCycleMonths: existing?.billingCycleMonths || 1,
      requiredAmountEtb: existing?.requiredAmountEtb || 0,
      provider,
      lang: (userCtx.preferredLanguage as Lang) || 'both',
      expiresAt: Date.now() + 60 * 60 * 1000,
    });

    await ctx.reply(
      `📥 <b>Send ${provider} Payment Proof</b>\n` +
        `Please paste the <b>confirmation SMS text</b> OR type the <b>transaction reference number</b>.\n` +
        `<i>እባክዎ የማረጋገጫ SMS ወይም የግብይት መለያ ቁጥሩን (Reference) ይላኩ።</i>\n` +
        `Use /cancel to abort.`,
      { parse_mode: 'HTML' }
    );
  });

  bot.callbackQuery(/^buy_cancel:/, async (ctx) => {
    await ctx.answerCallbackQuery('Cancelled').catch(() => {});
    if (ctx.chat?.id) clearBillingProofSession(ctx.chat.id);
    await ctx.reply('Purchase flow cancelled.');
  });

  // /pay command supporting both bare reference and pasted confirmation SMS
  // Syntax 1: /pay <CBE|TELEBIRR> <CODE> [1|3|12] <REF_OR_SMS...>
  // Syntax 2 (legacy): /pay <CBE|TELEBIRR> <TXN_REF> <CODE> [1|3|12]
  // Syntax 3 (with active session): /pay <CBE|TELEBIRR> <REF_OR_SMS...>
  bot.command('pay', async (ctx) => {
    const userCtx = await deps.resolveUserContext(ctx.from?.id);
    if (!userCtx) {
      await ctx.reply('⚠️ Please link your account first with /start.');
      return;
    }
    if (userCtx.isAdmin === false) {
      await ctx.reply('🔒 Only business admins can purchase plans or top-up packs.');
      return;
    }

    const rawMatch = (ctx.match || '').trim();
    const tokens = rawMatch.split(/\s+/).filter(Boolean);
    if (tokens.length < 2) {
      await ctx.reply(
        `❌ <b>Usage:</b>\n` +
          `<code>/pay CBE PACK_250 FT26300XXXXX</code>\n` +
          `<code>/pay TELEBIRR BASIC 3 [paste confirmation SMS]</code>\n` +
          `Or run /buy to start a guided checkout.`,
        { parse_mode: 'HTML' }
      );
      return;
    }

    const provider = tokens[0].toUpperCase();
    if (provider !== 'CBE' && provider !== 'TELEBIRR') {
      await ctx.reply('❌ Please select a provider first (<b>CBE</b> or <b>TELEBIRR</b>).', { parse_mode: 'HTML' });
      return;
    }

    const isKnownCode = (c: string) =>
      Boolean(getTopupPackDefinition(c) || (getPlanDefinition(c) && c !== 'FREE'));

    let targetCode: string | undefined;
    let cycle: BillingCycleMonths = 1;
    let proofText = '';
    let purchaseIntentId: string | undefined;

    const tok1Upper = tokens[1].toUpperCase();
    const tok2Upper = tokens[2]?.toUpperCase();

    if (isKnownCode(tok1Upper)) {
      // Syntax 1: /pay CBE PACK_250 [1|3|12] <rest of SMS/ref>
      targetCode = tok1Upper;
      let proofStartTokenIdx = 2;
      if (tokens[2] && ['1', '3', '12'].includes(tokens[2]) && getPlanDefinition(targetCode)) {
        cycle = parseInt(tokens[2], 10) as BillingCycleMonths;
        proofStartTokenIdx = 3;
      }
      proofText = tokens.slice(proofStartTokenIdx).join(' ');
    } else if (tok2Upper && isKnownCode(tok2Upper)) {
      // Syntax 2 (legacy): /pay CBE FT26... PACK_250 [1|3|12]
      proofText = tokens[1];
      targetCode = tok2Upper;
      if (tokens[3] && ['1', '3', '12'].includes(tokens[3])) {
        cycle = parseInt(tokens[3], 10) as BillingCycleMonths;
      }
    } else if (ctx.chat?.id && pendingProofByChat.has(ctx.chat.id)) {
      // Syntax 3: /pay <PROVIDER> <REF_OR_SMS...> using active session
      const sess = pendingProofByChat.get(ctx.chat.id)!;
      purchaseIntentId = sess.purchaseIntentId;
      targetCode = sess.targetCode;
      cycle = sess.billingCycleMonths;
      proofText = tokens.slice(1).join(' ');
    }

    if (!proofText.trim() || (!targetCode && !purchaseIntentId)) {
      await ctx.reply(
        '❌ Unknown plan/pack code or missing proof. Use /buy to select a package and follow the prompts.'
      );
      return;
    }

    const isPack = targetCode ? Boolean(getTopupPackDefinition(targetCode)) : false;
    await ctx.reply('⏳ Verifying your payment automatically...');

    const res = await submitPaymentAndApply({
      organizationId: userCtx.organizationId,
      userId: userCtx.userId,
      kind: isPack ? 'TOPUP_PACK' : 'SUBSCRIPTION',
      targetCode,
      billingCycleMonths: cycle,
      provider: provider as 'CBE' | 'TELEBIRR',
      proofText,
      purchaseIntentId,
    });

    if (res.ok && ctx.chat?.id) {
      clearBillingProofSession(ctx.chat.id);
    }
    await ctx.reply(formatPaymentOutcomeHtml(res, targetCode || 'Package'), { parse_mode: 'HTML' });
  });

  // Admin payment management commands
  bot.command('admin_payments', async (ctx) => {
    if (!deps.isBotPlatformAdmin(ctx.from?.id)) return;
    const filter = ctx.match?.trim().toUpperCase() || undefined;
    const list = await adminListPayments({ status: filter, limit: 10 });
    if (list.length === 0) {
      await ctx.reply(`No ${filter || ''} payments found.`.trim());
      return;
    }
    const lines = list.map((p) =>
      [
        `• <code>${p.id}</code> — <b>${p.status}</b> (${p.provider})`,
        `  Org: ${escapeHtml(p.organizationName || p.organizationId)} (${escapeHtml(p.organizationPhoneMasked || '-')})`,
        `  Pkg: ${escapeHtml(p.targetCode)} | Paid: ${p.amountEtb}/${p.requiredAmountEtb} ETB | Ref: <code>${escapeHtml(p.txnReference)}</code>`,
        p.rejectionReason ? `  Note: ${escapeHtml(p.rejectionReason)}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    );
    await ctx.reply(`💳 <b>Billing Payments</b>\n\n${lines.join('\n\n')}`, { parse_mode: 'HTML' });
  });

  bot.command('admin_approve', async (ctx) => {
    if (!deps.isBotPlatformAdmin(ctx.from?.id)) return;
    const args = (ctx.match || '').trim().split(/\s+/).filter(Boolean);
    if (!args[0]) {
      await ctx.reply('Usage: /admin_approve <paymentId> [note]');
      return;
    }
    const res = await adminApprovePayment({
      paymentId: args[0],
      actorTelegramId: ctx.from?.id ? BigInt(ctx.from.id) : undefined,
      note: args.slice(1).join(' ') || undefined,
    });
    if (!res.ok) {
      await ctx.reply(`❌ ${res.message}`);
      return;
    }
    await ctx.reply(
      `✅ Approved <code>${res.payment.txnReference}</code>. New total remaining: <b>${res.balance.totalRemaining}</b>.`,
      { parse_mode: 'HTML' }
    );
  });

  bot.command('admin_reject', async (ctx) => {
    if (!deps.isBotPlatformAdmin(ctx.from?.id)) return;
    const args = (ctx.match || '').trim().split(/\s+/).filter(Boolean);
    if (!args[0]) {
      await ctx.reply('Usage: /admin_reject <paymentId> [reason]');
      return;
    }
    const res = await adminRejectPayment({
      paymentId: args[0],
      actorTelegramId: ctx.from?.id ? BigInt(ctx.from.id) : undefined,
      reason: args.slice(1).join(' ') || 'Rejected via Telegram admin',
    });
    if (!res.ok) {
      await ctx.reply(`❌ ${res.message}`);
      return;
    }
    await ctx.reply(`❌ Rejected <code>${res.payment.txnReference}</code>.`, { parse_mode: 'HTML' });
  });

  bot.command('admin_refund', async (ctx) => {
    if (!deps.isBotPlatformAdmin(ctx.from?.id)) return;
    const args = (ctx.match || '').trim().split(/\s+/).filter(Boolean);
    if (!args[0]) {
      await ctx.reply('Usage: /admin_refund <paymentId> [reason]');
      return;
    }
    const res = await adminRefundPayment({
      paymentId: args[0],
      actorTelegramId: ctx.from?.id ? BigInt(ctx.from.id) : undefined,
      reason: args.slice(1).join(' ') || 'Refunded via Telegram admin',
    });
    if (!res.ok) {
      await ctx.reply(`❌ ${res.message}`);
      return;
    }
    await ctx.reply(
      `↩️ Refunded <code>${res.payment.txnReference}</code>. Updated remaining: <b>${res.balance.totalRemaining}</b>.`,
      { parse_mode: 'HTML' }
    );
  });
}

/**
 * Intercepts plain text messages when the chat has an active billing payment proof session.
 * Returns true if handled so bot.on('message:text') will NOT forward it to receipt scanning.
 */
export async function handlePendingBillingProofText(ctx: Context): Promise<boolean> {
  const chatId = ctx.chat?.id;
  const text = ctx.message?.text?.trim();
  if (!chatId || !text || text.startsWith('/')) return false;

  const session = pendingProofByChat.get(chatId);
  if (!session) return false;
  if (Date.now() > session.expiresAt) {
    pendingProofByChat.delete(chatId);
    return false;
  }
  if (!session.provider) {
    const kb = new InlineKeyboard()
      .text('🏦 CBE', `buy_prov:${session.purchaseIntentId || 'intent'}:CBE`)
      .text('📱 Telebirr', `buy_prov:${session.purchaseIntentId || 'intent'}:TELEBIRR`)
      .row()
      .text('❌ Cancel', `buy_cancel:${session.purchaseIntentId || 'intent'}`);
    await ctx.reply('⚠️ Please select a provider first (CBE or Telebirr).', { reply_markup: kb });
    return true;
  }

  await ctx.reply('⏳ Verifying your payment automatically...');
  const res = await submitPaymentAndApply({
    organizationId: session.organizationId,
    userId: session.userId,
    kind: session.kind,
    targetCode: session.targetCode,
    billingCycleMonths: session.billingCycleMonths,
    provider: session.provider,
    proofText: text,
    purchaseIntentId: session.purchaseIntentId,
  });

  if (res.ok) {
    pendingProofByChat.delete(chatId);
  }
  // Note: for UNDERPAID or PAYMENT_PENDING we keep or update session cleanly; for UNDERPAID user can reply with 2nd ref immediately!
  await ctx.reply(formatPaymentOutcomeHtml(res, session.targetCode), { parse_mode: 'HTML' });
  return true;
}
