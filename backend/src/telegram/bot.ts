/**
 * bot.ts — Paycheck Telegram Bot
 *
 * Integrates receipt verification directly into Telegram for all business owners & cashiers.
 *
 * Multi-Tenant Architecture:
 *   - Zero fixed branch or cashier IDs in .env.
 *   - Each Telegram user is dynamically matched to their own business and branch.
 *   - Verified receipts are matched against the receiving accounts of that user's business.
 *   - Unregistered users are greeted with a friendly message and a button to open the Mini App.
 *
 * Supported inputs:
 *   📸 Photo           → OCR + QR decode → bank verification
 *   📄 Document        → PDF or uncompressed image → bank verification
 *   🔗 Text URL        → CBE / Telebirr receipt URL → bank verification
 *   ✉️  Text reference  → Raw text / FT reference → bank verification
 *   /manual            → Manual provider + reference + optional amount entry
 *   /accounts          → (Admin only) List registered receiving accounts
 *   /addaccount        → (Admin only) Add a receiving account via wizard
 *   /start, /help      → Usage instructions
 *   /status            → Dynamic bot status & statistics
 */

import { Bot, Context, GrammyError, InlineKeyboard, webhookCallback } from 'grammy';
import crypto from 'crypto';
import type express from 'express';
import axios from 'axios';
import https from 'https';
import { getRegisteredUser, TelegramUserContext } from './auth';
import { normalizePhone } from '../controllers/auth.controller';
import { formatVerificationResult, formatStatusLine } from './formatter';
import { runImageVerification } from '../services/imageVerify.service';
import { processVerification } from '../services/verification.service';
import { dissectPayload } from '../services/linkDissector';
import { parseRawText } from '../services/receiptParser.service';
import { parseBoaReferenceAndSuffix, validateBoaReceiptUrl } from '../services/verifyAbyssinia';
import { accountsCache } from '../utils/verifyCache';
import prisma from '../utils/prisma';
import logger from '../utils/logger';
import { getOrganizationBalance } from '../services/quota.service';
import {
  adminLookupOrganization,
  adminGrantFreeVerifications,
  adminChangePlan,
  adminAdjustBalance,
  adminGetUsageStats,
} from '../services/billing.service';
import { BillingCycleMonths } from '../config/plans';
import {
  formatPlanStatusTelegram,
  Lang,
} from './billingMessages';
import {
  clearBillingProofSession,
  handlePendingBillingProofText,
  registerBillingWizard,
} from './billingWizard';

function isBotPlatformAdmin(fromId?: number): boolean {
  if (!fromId) return false;
  const allow = (process.env.ADMIN_TELEGRAM_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return allow.includes(String(fromId));
}

// ── Configuration ────────────────────────────────────────────────────────────

const getBotToken   = () => process.env.TELEGRAM_BOT_TOKEN ?? '';
const getMiniAppUrl = () => process.env.MINIAPP_URL        ?? '';

const BOT_TOKEN = () => getBotToken();

// Cached bot username
let _botUsername: string | null = null;
async function getBotUsername(bot: Bot): Promise<string> {
  if (_botUsername) return _botUsername;
  try {
    const me = await bot.api.getMe();
    _botUsername = me.username ?? '';
    logger.info(`[telegram] Bot username: @${_botUsername}`);
  } catch {
    _botUsername = '';
  }
  return _botUsername;
}

/** Return the Mini App URL configured in .env */
async function getMiniAppOpenUrl(_bot: Bot): Promise<string> {
  return getMiniAppUrl();
}

/** MarkdownV2 character escaping helper */
function escMd(text: string | null | undefined): string {
  if (!text) return '';
  return String(text).replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
}

function extractProviderFromCaption(caption?: string | null): string | undefined {
  if (!caption) return undefined;
  const upper = caption.toUpperCase();
  if (/\bCBE[\s_-]*BIRR\b|CBEBIRR/.test(upper)) return 'CBE_BIRR';
  if (/\bTELEBIRR\b/.test(upper)) return 'TELEBIRR';
  if (/\bAWASH\b/.test(upper)) return 'AWASH';
  if (/\bDASHEN\b/.test(upper)) return 'DASHEN';
  if (/\bBOA\b|ABYSSINIA/.test(upper)) return 'BOA';
  if (/\bCBE\b/.test(upper)) return 'CBE';
  return undefined;
}

const SUPPORTED_PROVIDERS = [
  'CBE', 'TELEBIRR', 'DASHEN', 'AWASH', 'BOA',
  'ZEMEN', 'CBE_BIRR', 'MPESA', 'SIINQEE',
] as const;

type Provider = typeof SUPPORTED_PROVIDERS[number];

// ── Per-user context lookup ─────────────────────────────────────────────────

interface CachedUserContext {
  context: TelegramUserContext | null;
  expiresAt: number;
}

const USER_CONTEXT_TTL_MS = 5 * 60 * 1000; // 5 minutes
const userContextCache = new Map<string, CachedUserContext>();

/** Invalidate cached Telegram user context on login, linking, or role update */
export function clearUserContextCache(telegramId?: number | bigint | string): void {
  if (telegramId !== undefined && telegramId !== null) {
    userContextCache.delete(telegramId.toString());
  } else {
    userContextCache.clear();
  }
}

async function resolveUserContext(fromId: number | undefined): Promise<TelegramUserContext | null> {
  if (!fromId) return null;
  const key = fromId.toString();
  const cached = userContextCache.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.context;
  }

  const context = await getRegisteredUser(fromId);
  userContextCache.set(key, {
    context,
    // If not found, cache for shorter time (30s) so newly linked users are discovered quickly
    expiresAt: Date.now() + (context ? USER_CONTEXT_TTL_MS : 30 * 1000),
  });
  return context;
}

/** Send friendly onboarding prompt with a Mini App button */
async function sendRegisterPrompt(ctx: Context, bot: Bot): Promise<void> {
  const miniAppUrl = await getMiniAppOpenUrl(bot);
  const message =
    `👋 *Welcome to Paycheck\\!*\n\n` +
    `Your Telegram account is not connected to a business yet\\.\n\n` +
    `Tap the button below to *register your business* or *sign in* with your existing account\\. Once signed in, you can verify receipts instantly right here in Telegram\\!`;

  if (miniAppUrl) {
    const keyboard = new InlineKeyboard().webApp('📲 Open Paycheck App', miniAppUrl);
    await ctx.reply(message, { parse_mode: 'MarkdownV2', reply_markup: keyboard });
  } else {
    await ctx.reply(
      `👋 *Welcome to Paycheck\\!*\n\n` +
      `Your Telegram account is not connected to a business yet\\.\n\n` +
      `Please open the Paycheck Mini App to register your business or sign in with your cashier credentials\\.`,
      { parse_mode: 'MarkdownV2' }
    );
  }
}

// ── Account registration wizard ───────────────────────────────────────────────

type BankProvider = 'CBE' | 'TELEBIRR' | 'BOA' | 'AWASH';

type WizardStep = 'provider' | 'accountNumber' | 'holderName';

interface WizardState {
  step: WizardStep;
  provider?: BankProvider;
  accountNumber?: string;
  expiresAt: number;
}

const WIZARD_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const wizardSessions = new Map<number, WizardState>();

interface ManualVerifySession {
  step: 'provider' | 'reference';
  provider?: Provider;
  expiresAt: number;
}
const manualSessions = new Map<number, ManualVerifySession>();

function startWizard(chatId: number): void {
  manualSessions.delete(chatId);
  wizardSessions.set(chatId, { step: 'provider', expiresAt: Date.now() + WIZARD_TIMEOUT_MS });
}

function startManualWizard(chatId: number): void {
  wizardSessions.delete(chatId);
  manualSessions.set(chatId, { step: 'provider', expiresAt: Date.now() + WIZARD_TIMEOUT_MS });
}

function getManualWizard(chatId: number): ManualVerifySession | null {
  const session = manualSessions.get(chatId);
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    manualSessions.delete(chatId);
    return null;
  }
  session.expiresAt = Date.now() + WIZARD_TIMEOUT_MS;
  return session;
}

function clearManualWizard(chatId: number): void {
  manualSessions.delete(chatId);
}

function buildAddAccountProviderKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('🏦 CBE', 'addacc_prov:CBE')
    .text('📱 Telebirr', 'addacc_prov:TELEBIRR')
    .row()
    .text('🏦 Awash Bank (Beta)', 'addacc_prov:AWASH')
    .text('🏦 BOA', 'addacc_prov:BOA')
    .row()
    .text('❌ Cancel', 'addacc_cancel');
}

function buildManualProviderKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('🏦 CBE', 'manual_prov:CBE')
    .text('📱 Telebirr', 'manual_prov:TELEBIRR')
    .row()
    .text('🏦 Awash Bank (Beta)', 'manual_prov:AWASH')
    .text('🏦 BOA', 'manual_prov:BOA')
    .row()
    .text('❌ Cancel', 'manual_cancel');
}

function buildManualPromptText(provider: Provider): string {
  if (provider === 'AWASH') {
    return `✏️ Paste the *AWASH* receipt link \\(https://awashpay\\.awashbank\\.com:8225/\\.\\.\\.\\) optionally followed by expected amount \\(or /cancel\\):`;
  }
  if (provider === 'BOA') {
    return `✏️ Enter the *BOA* reference \\+ last 5 sender digits \\(e\\.g\\. \`FT262597FRJ612345\` or \`FT262597FRJ6 12345\`\\) or BOA slip URL, optionally followed by expected amount \\(or /cancel\\):`;
  }
  const example = provider === 'CBE' ? 'FT26300XXXXX 1500' : 'DA83XXXXXX 500';
  return `✏️ Enter the *${escMd(provider)}* transaction reference optionally followed by expected amount \\(e\\.g\\. \`${example}\`, or /cancel\\):`;
}

function parseManualInput(provider: Provider, rawTokens: string[], fullText: string): {
  txnReference: string;
  receiptUrl?: string;
  tokenHash?: string;
  senderAccount?: string;
  amount?: number;
} {
  if (provider === 'AWASH') {
    const rawRefArg = rawTokens[0];
    const dissected = dissectPayload(fullText);
    const amountVal = rawTokens[1] ? parseFloat(rawTokens[1]) : undefined;
    return {
      txnReference: dissected.txnReference || rawRefArg,
      receiptUrl: dissected.receiptUrl || rawRefArg,
      tokenHash: dissected.tokenHash,
      amount: amountVal !== undefined && !isNaN(amountVal) && amountVal > 0 ? amountVal : undefined,
    };
  }
  if (provider === 'BOA') {
    const parsedBoa = parseBoaReferenceAndSuffix({ rawText: fullText, txnReference: rawTokens[0] });
    let senderAccount = parsedBoa.suffix ?? undefined;
    let amountTokenIdx = 1;
    // Allow "/manual BOA FT262597FRJ6 12345 [amount]" when suffix is passed as a 2nd token
    if (!senderAccount && rawTokens[1] && /^\d{5}$/.test(rawTokens[1]) && (rawTokens[2] || !fullText.includes('http'))) {
      if (rawTokens.length >= 3 || rawTokens[1].length === 5) {
        senderAccount = rawTokens[1];
        amountTokenIdx = 2;
      }
    }
    const urlMatch = fullText.match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/i);
    const urlCheck = urlMatch ? validateBoaReceiptUrl(urlMatch[0]) : null;
    const receiptUrl = urlCheck && urlCheck.ok ? urlCheck.url : undefined;
    const amountVal = rawTokens[amountTokenIdx] ? parseFloat(rawTokens[amountTokenIdx]) : undefined;
    return {
      txnReference: parsedBoa.reference || rawTokens[0].toUpperCase(),
      receiptUrl,
      senderAccount,
      amount: amountVal !== undefined && !isNaN(amountVal) && amountVal > 0 ? amountVal : undefined,
    };
  }
  const amountVal = rawTokens[1] ? parseFloat(rawTokens[1]) : undefined;
  return {
    txnReference: rawTokens[0].toUpperCase(),
    amount: amountVal !== undefined && !isNaN(amountVal) && amountVal > 0 ? amountVal : undefined,
  };
}

function getWizard(chatId: number): WizardState | null {
  const session = wizardSessions.get(chatId);
  if (!session) return null;
  if (Date.now() > session.expiresAt) {
    wizardSessions.delete(chatId);
    return null;
  }
  session.expiresAt = Date.now() + WIZARD_TIMEOUT_MS;
  return session;
}

function clearWizard(chatId: number): void {
  wizardSessions.delete(chatId);
}

// ── Startup validation ───────────────────────────────────────────────────────

export function validateBotConfig(): string[] {
  const errors: string[] = [];
  if (!BOT_TOKEN()) {
    errors.push('TELEGRAM_BOT_TOKEN is not set in .env');
  }
  return errors;
}

// ── Helper: download Telegram file to a Buffer ───────────────────────────────

const DOWNLOAD_MAX_ATTEMPTS = 3;
const DOWNLOAD_RETRY_DELAY_MS = 1_500;

// Persistent keep-alive agent for Telegram API file downloads
const telegramDownloadAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 30,
  keepAliveMsecs: 60_000,
});

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Select the optimal photo size (~1000px - 1400px).
 * Screenshots taken on modern smartphones can be 4K (2-5MB). Downloading bloated files
 * adds 2-3 seconds of unnecessary latency. An image with ~1280px dimension is typically
 * ~100-250KB, downloads in <100ms, and provides full fidelity for QR code and OCR parsing.
 */
function selectOptimalPhoto(photos: Array<{ file_id: string; width: number; height: number }>): { file_id: string; width: number; height: number } {
  if (!photos || photos.length === 0) throw new Error('No photos in message');
  if (photos.length === 1) return photos[0];

  // Try to find the sweet spot: max dimension between 900px and 1600px
  const ideal = photos.find((p) => {
    const maxDim = Math.max(p.width, p.height);
    return maxDim >= 900 && maxDim <= 1600;
  });
  if (ideal) return ideal;

  // Otherwise find first photo with max dimension >= 800px
  const medium = photos.find((p) => Math.max(p.width, p.height) >= 800);
  if (medium) return medium;

  // Fallback: largest available
  return photos[photos.length - 1];
}

async function downloadTelegramFile(
  bot: Bot,
  fileId: string
): Promise<{ buffer: Buffer; mime: string }> {
  const fileInfo = await bot.api.getFile(fileId);
  if (!fileInfo.file_path) throw new Error('Telegram did not return a file_path');

  const url = `https://api.telegram.org/file/bot${BOT_TOKEN()}/${fileInfo.file_path}`;
  const ext = fileInfo.file_path.split('.').pop()?.toLowerCase() ?? '';
  const mime =
    ext === 'pdf'  ? 'application/pdf'  :
    ext === 'png'  ? 'image/png'        :
    ext === 'webp' ? 'image/webp'       :
    'image/jpeg';

  let lastErr: Error = new Error('Unknown download error');

  for (let attempt = 1; attempt <= DOWNLOAD_MAX_ATTEMPTS; attempt++) {
    try {
      const resp = await axios.get<ArrayBuffer>(url, {
        responseType: 'arraybuffer',
        timeout: 20_000,
        httpsAgent: telegramDownloadAgent,
      });
      const buffer = Buffer.from(resp.data);
      return { buffer, mime };
    } catch (err: any) {
      lastErr = err;
      logger.warn(`[telegram] File download attempt ${attempt}/${DOWNLOAD_MAX_ATTEMPTS} failed (${err.code ?? err.message})`);
      if (attempt === DOWNLOAD_MAX_ATTEMPTS) break;
      await sleep(DOWNLOAD_RETRY_DELAY_MS);
    }
  }

  throw lastErr;
}

async function sendTyping(ctx: Context): Promise<void> {
  try {
    await ctx.api.sendChatAction(ctx.chat!.id, 'typing');
  } catch { /* non-critical */ }
}

async function verifyText(
  text: string,
  branchId: string | null,
  cashierId: string,
  expectedAmount?: number,
  organizationId?: string,
  telegramUserId?: bigint
): Promise<{ status: number; result: any }> {
  const normalized = dissectPayload(text);
  const { amount: rawAmount } = parseRawText(text);

  return processVerification({
    branchId,
    cashierId,
    organizationId,
    telegramUserId,
    provider:         normalized.provider as any,
    txnReference:     normalized.txnReference ?? '',
    receiptUrl:       normalized.receiptUrl,
    tokenHash:        normalized.tokenHash,
    amount:           rawAmount ?? normalized.amount ?? undefined,
    expectedAmount,
    payerPhone:       normalized.payerPhone,
    payerName:        normalized.payerName,
    receivingAccount: normalized.receivingAccount,
    senderAccount:    normalized.senderAccount,
    printedDate:      normalized.printedDate,
    rawText:          normalized.provider === 'AWASH' ? undefined : text,
  });
}

// ── Bot creation ─────────────────────────────────────────────────────────────

export function createBot(): Bot {
  if (!BOT_TOKEN()) {
    throw new Error('Cannot create Telegram bot: TELEGRAM_BOT_TOKEN is missing from .env');
  }

  const bot = new Bot(BOT_TOKEN());

  // ── /start ─────────────────────────────────────────────────────────────────
  bot.command('start', async (ctx) => {
    const fromId = ctx.from?.id;
    const userCtx = await resolveUserContext(fromId);
    const miniAppUrl = await getMiniAppOpenUrl(bot);
    const keyboard = miniAppUrl ? new InlineKeyboard().webApp('📲 Open Paycheck App', miniAppUrl) : undefined;

    if (userCtx) {
      const firstName = userCtx.fullName.split(' ')[0];
      const roleLabel = userCtx.isAdmin ? '👑 Business Admin' : '👤 Staff Cashier';
      const branchDisplay = userCtx.branchName || 'Not assigned';
      await ctx.reply(
        `👋 *Welcome back to Paycheck, ${escMd(firstName)}\\!*\n\n` +
        `🏢 *Account:* ${escMd(userCtx.organizationName)}\n` +
        `📍 *Branch:* ${escMd(branchDisplay)}\n` +
        `👔 *Role:* ${roleLabel}\n\n` +
        `*⚡ Instant Receipt Verification*\n` +
        `Send any payment proof right here to verify:\n` +
        `📸 *Photo / Screenshot* — Receipt image\n` +
        `📄 *PDF Document* — Bank PDF receipt\n` +
        `💬 *SMS / Link* — Payment SMS or receipt URL\n` +
        `⌨️ *Manual Check* — Type /manual\n\n` +
        `_ደረሰኝ ለማረጋገጥ ፎቶ፣ PDF ወይም የክፍያ SMS / ሊንክ እዚህ ይላኩ።_\n\n` +
        (userCtx.isAdmin
          ? `*🛠 Admin Tools*\n` +
            `📋 /accounts — Receiving bank accounts\n` +
            `➕ /addaccount — Add a receiving account\n` +
            `📊 /plan — Check balance & quota\n` +
            `_Open the Paycheck App below for Transaction Reports & Cashier Breakdown\\._\n\n`
          : `*💎 Plan & Language*\n` +
            `📊 /plan — Remaining verifications\n` +
            `🌐 /lang — Change reply language\n\n`) +
        `_Need help? Type /help anytime\\._`,
        { parse_mode: 'MarkdownV2', reply_markup: keyboard }
      );
    } else {
      await sendRegisterPrompt(ctx, bot);
    }
  });

  // ── /help ──────────────────────────────────────────────────────────────────
  bot.command('help', async (ctx) => {
    const fromId = ctx.from?.id;
    const userCtx = await resolveUserContext(fromId);
    const miniAppUrl = await getMiniAppOpenUrl(bot);
    const keyboard = miniAppUrl ? new InlineKeyboard().webApp('📲 Open Paycheck App', miniAppUrl) : undefined;

    await ctx.reply(
      `📘 *Paycheck Bot — Quick Guide*\n` +
      `_Fast Ethiopian payment verification in Telegram\\._\n\n` +
      `*⚡ How to Verify*\n` +
      `Send a *receipt photo*, *PDF*, *bank SMS*, or *receipt link* directly in this chat\\.\n\n` +
      `*📌 General Commands*\n` +
      `• /start — Welcome & active account summary\n` +
      `• /manual — Guided manual receipt check\n` +
      `• /status — System & connection status\n` +
      `• /help — Show this guide\n\n` +
      `*💎 Plans & Preferences*\n` +
      `• /plan — Verifications left & reset date\n` +
      `• /buy — Upgrade plan or buy top\\-up packs\n` +
      `• /pay — Submit plan payment reference\n` +
      `• /lang — Switch language \\(en / am / both\\)\n\n` +
      (userCtx?.isAdmin
        ? `*🛠 Admin Management*\n` +
          `• /accounts — List receiving accounts\n` +
          `• /addaccount — Register a bank account\n` +
          `• /cancel — Cancel an active wizard\n\n`
        : '') +
      `*⌨️ Manual Entry Format*\n` +
      `\`/manual PROVIDER TXN_REF [AMOUNT]\`\n\n` +
      `*Examples:*\n` +
      `• \`/manual CBE FT26300XXXXXX\`\n` +
      `• \`/manual CBE FT26300XXXXXX 1500\`\n` +
      `• \`/manual TELEBIRR DKC72WKDPF 500\`\n` +
      `• \`/manual AWASH 260811134936338 1000\`\n\n` +
      `*🏦 Supported Providers*\n` +
      `CBE · Telebirr · Awash Bank · BOA · Dashen · CBE Birr · Zemen · M\\-Pesa · Siinqee\n\n` +
      (userCtx?.isAdmin
        ? `💡 _Tip: Tap_ *Open Paycheck App* _below to view Transaction Reports, Per\\-Cashier Breakdown, Cashiers, and Branches\\._`
        : `💡 _Tip: Tap_ *Open Paycheck App* _below for camera scanning and verification history\\._`),
      { parse_mode: 'MarkdownV2', reply_markup: keyboard }
    );
  });

  // ── /status ────────────────────────────────────────────────────────────────
  bot.command('status', async (ctx) => {
    const fromId = ctx.from?.id;
    const userCtx = await resolveUserContext(fromId);

    const totalOrgs = await prisma.organization.count().catch(() => 0);
    const totalUsers = await prisma.user.count().catch(() => 0);
    const totalAccounts = await prisma.bankSettlementAccount.count({ where: { isActive: true } }).catch(() => 0);

    let msg =
      `✅ *Paycheck Bot Status*\n\n` +
      `🤖 *Bot:* @${escMd(_botUsername || 'Paycheck')}\n` +
      `🌐 *Architecture:* Multi\\-tenant \\(Automatic business matching\\)\n` +
      `🏢 *Connected Businesses:* ${totalOrgs}\n` +
      `👥 *Registered Users:* ${totalUsers}\n` +
      `🏦 *Active Receiving Accounts:* ${totalAccounts}\n\n`;

    if (userCtx) {
      msg +=
        `👤 *Your Active Session:*\n` +
        `• Name: ${escMd(userCtx.fullName)}\n` +
        `• Business: ${escMd(userCtx.organizationName)}\n` +
        `• Branch: ${escMd(userCtx.branchName || 'Not set')}\n` +
        `• Role: ${userCtx.isAdmin ? '👑 Business Admin' : '👤 Cashier'}\n`;
    } else {
      msg += `⚠️ _Your Telegram account is not yet connected to a business\\. Tap below to register or log in\\._`;
    }

    const miniAppUrl = await getMiniAppOpenUrl(bot);
    const keyboard = (!userCtx && miniAppUrl) ? new InlineKeyboard().webApp('📲 Open Paycheck App', miniAppUrl) : undefined;

    await ctx.reply(msg, { parse_mode: 'MarkdownV2', reply_markup: keyboard });
  });

  // ── /accounts — list registered receiving accounts (Admin only) ─────────────
  bot.command('accounts', async (ctx) => {
    try {
      const fromId = ctx.from?.id;
      const userCtx = await resolveUserContext(fromId);

      if (!userCtx) {
        await sendRegisterPrompt(ctx, bot);
        return;
      }

      if (!userCtx.isAdmin) {
        await ctx.reply(
          `🔒 *Admins Only*\n\n` +
          `Viewing receiving accounts is for business admins only\\. You can verify customer payments by sending receipt photos or PDFs\\.`,
          { parse_mode: 'MarkdownV2' }
        );
        return;
      }

      const accounts = await prisma.bankSettlementAccount.findMany({
        where: { organizationId: userCtx.organizationId },
        orderBy: { bankName: 'asc' },
      });

      if (accounts.length === 0) {
        await ctx.reply(
          `📋 *No receiving accounts registered yet for ${escMd(userCtx.organizationName)}\\.*\n\n` +
          `Use /addaccount to register your first CBE, Telebirr, or Awash \\(beta\\) account\\.`,
          { parse_mode: 'MarkdownV2' }
        );
        return;
      }

      const grouped = accounts.reduce<Record<string, typeof accounts>>((acc, a) => {
        if (!acc[a.bankName]) acc[a.bankName] = [];
        acc[a.bankName].push(a);
        return acc;
      }, {});

      let msg = `📋 *Receiving Accounts for ${escMd(userCtx.organizationName)}*\n\n`;
      for (const [bank, list] of Object.entries(grouped)) {
        const bankLabel = bank === 'TELEBIRR' ? '📱 TELEBIRR' : `🏦 ${bank}`;
        msg += `*${bankLabel}*\n`;
        for (const a of list) {
          const status = a.isActive ? '✅' : '❌ \\(inactive\\)';
          msg += `  • \`${a.accountNumber}\` — ${escMd(a.accountHolderName)} ${status}\n`;
        }
        msg += '\n';
      }
      msg += `Use /addaccount to add another account\\.`;

      await ctx.reply(msg, { parse_mode: 'MarkdownV2' });
    } catch (err: any) {
      logger.error(`[telegram] /accounts error: ${err.message}`);
      await ctx.reply('🆘 Failed to fetch accounts\\. Please try again\\.', { parse_mode: 'MarkdownV2' });
    }
  });

  // ── /addaccount — start account registration wizard (Admin only) ────────────
  bot.command('addaccount', async (ctx) => {
    const fromId = ctx.from?.id;
    const chatId = ctx.chat!.id;
    const userCtx = await resolveUserContext(fromId);

    if (!userCtx) {
      await sendRegisterPrompt(ctx, bot);
      return;
    }

    if (!userCtx.isAdmin) {
      await ctx.reply(
        `🔒 *Admins Only*\n\n` +
        `Adding receiving accounts is for business admins only\\.`,
        { parse_mode: 'MarkdownV2' }
      );
      return;
    }

    startWizard(chatId);
    await ctx.reply(
      `🏦 *Register a Receiving Account*\n\n` +
      `Business: *${escMd(userCtx.organizationName)}*\n\n` +
      `Please select a provider:`,
      { parse_mode: 'MarkdownV2', reply_markup: buildAddAccountProviderKeyboard() }
    );
  });

  bot.callbackQuery(/^addacc_prov:(CBE|TELEBIRR|AWASH|BOA)$/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    const chatId = ctx.chat?.id;
    const fromId = ctx.from?.id;
    if (!chatId || !fromId) return;

    const userCtx = await resolveUserContext(fromId);
    if (!userCtx || !userCtx.isAdmin) {
      await ctx.reply('🔒 Only registered business admins can save receiving accounts\\.', { parse_mode: 'MarkdownV2' });
      return;
    }

    const chosen = ctx.match[1] as BankProvider;
    wizardSessions.set(chatId, {
      step: 'accountNumber',
      provider: chosen,
      expiresAt: Date.now() + WIZARD_TIMEOUT_MS,
    });
    await ctx.reply(
      `✏️ Enter the *${escMd(chosen)}* account number or phone \\(or /cancel\\):`,
      { parse_mode: 'MarkdownV2' }
    );
  });

  bot.callbackQuery('addacc_cancel', async (ctx) => {
    await ctx.answerCallbackQuery('Cancelled').catch(() => {});
    if (ctx.chat?.id) clearWizard(ctx.chat.id);
    await ctx.reply('❌ Account registration cancelled\\.', { parse_mode: 'MarkdownV2' });
  });

  // ── /cancel — abort active wizard ──────────────────────────────────────────
  bot.command('cancel', async (ctx) => {
    const chatId = ctx.chat!.id;
    const hadWizard = wizardSessions.has(chatId);
    if (hadWizard) clearWizard(chatId);
    clearManualWizard(chatId);
    clearBillingProofSession(chatId);
    await ctx.reply('❌ Cancelled\\.', { parse_mode: 'MarkdownV2' });
  });

  // Register interactive /buy, /pay, payment-proof callbacks & /admin_* payment commands
  registerBillingWizard(bot, {
    resolveUserContext: async (fromId) => {
      const ctxUser = await resolveUserContext(fromId);
      if (!ctxUser) return null;
      const uRow = await prisma.user.findUnique({
        where: { id: ctxUser.userId },
        select: { preferredLanguage: true },
      });
      return {
        userId: ctxUser.userId,
        organizationId: ctxUser.organizationId,
        isAdmin: ctxUser.isAdmin,
        preferredLanguage: uRow?.preferredLanguage || 'both',
      };
    },
    isBotPlatformAdmin,
  });

  // ── /manual [PROVIDER TXN_REF [AMOUNT]] ────────────────────────────────────
  bot.command('manual', async (ctx) => {
    const rawMatch = ctx.match?.trim() ?? '';
    const args = rawMatch ? rawMatch.split(/\s+/) : [];
    const chatId = ctx.chat!.id;

    if (args.length === 0) {
      const userCtx = await resolveUserContext(ctx.from?.id);
      if (!userCtx) {
        await sendRegisterPrompt(ctx, bot);
        return;
      }
      startManualWizard(chatId);
      await ctx.reply('🏦 *Manual Verification*\n\nPlease select a provider:', {
        parse_mode: 'MarkdownV2',
        reply_markup: buildManualProviderKeyboard(),
      });
      return;
    }

    const providerArg = args[0].toUpperCase();
    if (!SUPPORTED_PROVIDERS.includes(providerArg as Provider)) {
      startManualWizard(chatId);
      await ctx.reply(
        `⚠️ *Please select a provider*\n\n\`${escMd(providerArg)}\` is not a selected provider\\. Choose one below or pass \`/manual CBE FT... [AMOUNT]\`:`,
        { parse_mode: 'MarkdownV2', reply_markup: buildManualProviderKeyboard() }
      );
      return;
    }

    if (args.length < 2) {
      manualSessions.set(chatId, {
        step: 'reference',
        provider: providerArg as Provider,
        expiresAt: Date.now() + WIZARD_TIMEOUT_MS,
      });
      await ctx.reply(buildManualPromptText(providerArg as Provider), { parse_mode: 'MarkdownV2' });
      return;
    }

    const manualParsed = parseManualInput(providerArg as Provider, args.slice(1), args.slice(1).join(' '));
    const txnRef = manualParsed.txnReference;
    const amount = manualParsed.amount;

    const fromId  = ctx.from?.id;
    const userCtx = await resolveUserContext(fromId);

    if (!userCtx) {
      await sendRegisterPrompt(ctx, bot);
      return;
    }

    await sendTyping(ctx);
    await ctx.reply('⏳ Verifying manual entry\\.\\.\\.', { parse_mode: 'MarkdownV2' });

    try {
      logger.info(`[telegram] manual verify user=${userCtx.fullName} org=${userCtx.organizationName} provider=${providerArg}`);

      const outcome = await processVerification({
        branchId:      userCtx.branchId,
        cashierId:     userCtx.userId,
        organizationId: userCtx.organizationId,
        telegramUserId: userCtx.telegramId,
        provider:      providerArg as any,
        txnReference:  txnRef,
        receiptUrl:    manualParsed.receiptUrl,
        tokenHash:     manualParsed.tokenHash,
        senderAccount: manualParsed.senderAccount,
        amount:        amount,
        expectedAmount: amount,
        rawText:       providerArg === 'AWASH' || providerArg === 'BOA' ? args.slice(1).join(' ') : 'TELEGRAM_MANUAL_ENTRY',
      });

      logger.info(`[telegram] manual result: ${formatStatusLine(outcome.result)}`);
      const text = formatVerificationResult({ httpStatus: outcome.status, result: outcome.result });
      await ctx.reply(text, { parse_mode: 'MarkdownV2' });

    } catch (err: any) {
      logger.error(`[telegram] manual error: ${err.message}`);
      await ctx.reply('🆘 An internal error occurred\\. Please try again\\.', { parse_mode: 'MarkdownV2' });
    }
  });

  bot.callbackQuery(/^manual_prov:(CBE|TELEBIRR|AWASH|BOA)$/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    const chatId = ctx.chat?.id;
    const fromId = ctx.from?.id;
    if (!chatId || !fromId) return;

    const userCtx = await resolveUserContext(fromId);
    if (!userCtx) {
      await sendRegisterPrompt(ctx, bot);
      return;
    }

    const chosen = ctx.match[1] as Provider;
    manualSessions.set(chatId, {
      step: 'reference',
      provider: chosen,
      expiresAt: Date.now() + WIZARD_TIMEOUT_MS,
    });
    await ctx.reply(buildManualPromptText(chosen), { parse_mode: 'MarkdownV2' });
  });

  bot.callbackQuery('manual_cancel', async (ctx) => {
    await ctx.answerCallbackQuery('Cancelled').catch(() => {});
    if (ctx.chat?.id) clearManualWizard(ctx.chat.id);
    await ctx.reply('❌ Manual verification cancelled\\.', { parse_mode: 'MarkdownV2' });
  });

  // ── Contact handler: quietly record and delete Telegram shared contacts ─────
  bot.on('message:contact', async (ctx) => {
    try {
      const contact = ctx.message.contact;
      const fromId = ctx.from?.id;

      if (contact && fromId) {
        const telegramUserId = BigInt(fromId);
        const rawPhone = contact.phone_number;
        const normalized = normalizePhone(rawPhone);

        // Save contact to telegram_contacts table quietly for login/registration
        await prisma.telegramContact.upsert({
          where: { telegramUserId },
          update: {
            phoneNumber: normalized,
            firstName: contact.first_name || null,
            lastName: contact.last_name || null,
          },
          create: {
            telegramUserId,
            phoneNumber: normalized,
            firstName: contact.first_name || null,
            lastName: contact.last_name || null,
          },
        }).catch((err: any) => {
          logger.warn(`[telegram] could not upsert contact from message: ${err.message}`);
        });

        logger.info(`[telegram] Contact shared by user ${fromId} (${normalized}). Silently ignoring and deleting message.`);
      }

      // Automatically delete the contact message so it does not clutter the user's chat
      await ctx.deleteMessage().catch(() => {});
    } catch (err: any) {
      logger.warn(`[telegram] Error handling contact message: ${err.message}`);
    }
    // Absolutely do NOT reply or send any message to the chat
  });

  // ── Photo handler: receipt screenshot ──────────────────────────────────────
  bot.on('message:photo', async (ctx) => {
    const fromId  = ctx.from?.id;
    const userCtx = await resolveUserContext(fromId);

    if (!userCtx) {
      await sendRegisterPrompt(ctx, bot);
      return;
    }

    const photos = ctx.message.photo;
    const targetPhoto = selectOptimalPhoto(photos);
    logger.info(`[telegram] photo verify user=${userCtx.fullName} (${userCtx.organizationName}) dim=${targetPhoto.width}x${targetPhoto.height} fileId=${targetPhoto.file_id}`);

    // Fire typing and status prompt in parallel with download (do not block!)
    sendTyping(ctx).catch(() => {});
    const statusMsgPromise = ctx.reply('⏳ Verifying receipt photo\\.\\.\\.', { parse_mode: 'MarkdownV2' }).catch(() => null);

    let replyText: string;
    try {
      const captionProvider = extractProviderFromCaption(ctx.message.caption);
      const providerHint = !captionProvider ? userCtx.singleProvider : undefined;
      const { buffer, mime } = await downloadTelegramFile(bot, targetPhoto.file_id);
      const outcome = await runImageVerification({
        buffer,
        mimetype:  mime,
        branchId:  userCtx.branchId,
        cashierId: userCtx.userId,
        organizationId: userCtx.organizationId,
        telegramUserId: userCtx.telegramId,
        provider: captionProvider,
        providerHint,
      });
      logger.info(`[telegram] photo result: ${formatStatusLine(outcome.result)}`);
      replyText = formatVerificationResult({ httpStatus: outcome.status, result: outcome.result });
    } catch (err: any) {
      logger.error(`[telegram] photo error: ${err.message}`);
      replyText = '🆘 Failed to process this image\\. Please send the receipt  again as a document\\.';
    }

    // Deliver reply by transforming the status message in-place for instant feedback
    const statusMsg = await statusMsgPromise;
    if (statusMsg) {
      try {
        await ctx.api.editMessageText(ctx.chat!.id, statusMsg.message_id, replyText, { parse_mode: 'MarkdownV2' });
        return;
      } catch {
        // Fall back to new reply if edit fails
      }
    }
    try {
      await ctx.reply(replyText, { parse_mode: 'MarkdownV2' });
    } catch (sendErr: any) {
      logger.error(`[telegram] photo reply failed: ${sendErr.message}`);
    }
  });

  // ── Document handler: PDF receipts or uncompressed images ──────────────────
  bot.on('message:document', async (ctx) => {
    const doc      = ctx.message.document;
    const mimeType = doc.mime_type ?? '';
    const isImage  = mimeType.startsWith('image/');
    const isPdf    = mimeType === 'application/pdf';

    if (!isImage && !isPdf) {
      try {
        await ctx.reply(
          '⚠️ Unsupported file type\\. Please send a *JPEG/PNG image* or a *PDF* receipt\\.',
          { parse_mode: 'MarkdownV2' }
        );
      } catch { /* non-critical */ }
      return;
    }

    const fromId  = ctx.from?.id;
    const userCtx = await resolveUserContext(fromId);

    if (!userCtx) {
      await sendRegisterPrompt(ctx, bot);
      return;
    }

    sendTyping(ctx).catch(() => {});
    const statusMsgPromise = ctx.reply(`⏳ Verifying ${isPdf ? 'PDF' : 'image'} document\\.\\.\\.`, { parse_mode: 'MarkdownV2' }).catch(() => null);

    logger.info(`[telegram] document verify user=${userCtx.fullName} (${userCtx.organizationName}) mime=${mimeType} fileId=${doc.file_id}`);

    let replyText: string;
    try {
      const captionProvider = extractProviderFromCaption(ctx.message.caption);
      const providerHint = !captionProvider ? userCtx.singleProvider : undefined;
      const { buffer, mime } = await downloadTelegramFile(bot, doc.file_id);
      const outcome = await runImageVerification({
        buffer,
        mimetype:  isPdf ? 'application/pdf' : mime,
        branchId:  userCtx.branchId,
        cashierId: userCtx.userId,
        organizationId: userCtx.organizationId,
        telegramUserId: userCtx.telegramId,
        provider: captionProvider,
        providerHint,
      });
      logger.info(`[telegram] document result: ${formatStatusLine(outcome.result)}`);
      replyText = formatVerificationResult({ httpStatus: outcome.status, result: outcome.result });
    } catch (err: any) {
      logger.error(`[telegram] document error: ${err.message}`);
      replyText = '🆘 Failed to process this document\\. Please try again\\.';
    }

    const statusMsg = await statusMsgPromise;
    if (statusMsg) {
      try {
        await ctx.api.editMessageText(ctx.chat!.id, statusMsg.message_id, replyText, { parse_mode: 'MarkdownV2' });
        return;
      } catch {
        // Fall back to new reply if edit fails
      }
    }
    try {
      await ctx.reply(replyText, { parse_mode: 'MarkdownV2' });
    } catch (sendErr: any) {
      logger.error(`[telegram] document reply failed: ${sendErr.message}`);
    }
  });

  // ── Text handler: URL, raw transaction reference, or wizard input ────────────
  bot.on('message:text', async (ctx) => {
    const text   = ctx.message.text.trim();
    const chatId = ctx.chat!.id;
    const fromId = ctx.from?.id;

    if (text.startsWith('/')) return;

    // Intercept confirmation SMS / txn reference when user is in billing checkout flow
    if (await handlePendingBillingProofText(ctx)) return;

    // Ignore contact cards, shared phone numbers, or "[ Contact ]" messages sent into chat
    if (
      /^\[\s*Contact\s*\]/i.test(text) ||
      /^(?:\+251|0)?[97]\d{8}$/.test(text.replace(/[\s\-()]/g, ''))
    ) {
      logger.info(`[telegram] Silently ignoring contact text message from fromId=${fromId}`);
      await ctx.deleteMessage().catch(() => {});
      return;
    }

    // ── Wizard intercept (account registration) ────────────────────────────────
    const session = getWizard(chatId);
    if (session) {
      const userCtx = await resolveUserContext(fromId);

      if (session.step === 'provider') {
        await ctx.reply(
          `⚠️ *Please select a provider* from the menu below \\(or send /cancel\\):`,
          { parse_mode: 'MarkdownV2', reply_markup: buildAddAccountProviderKeyboard() }
        );
        return;
      }

      if (session.step === 'accountNumber') {
        if (text.length < 5) {
          await ctx.reply('❌ Account number seems too short\\. Please enter a valid account number\\.', { parse_mode: 'MarkdownV2' });
          return;
        }
        session.accountNumber = text;
        session.step = 'holderName';
        await ctx.reply(
          `✏️ Enter the *account holder name* \\(as registered at bank\\):`,
          { parse_mode: 'MarkdownV2' }
        );
        return;
      }

      if (session.step === 'holderName') {
        const holderName = text;
        const { provider, accountNumber } = session;
        clearWizard(chatId);

        if (!userCtx || !userCtx.isAdmin) {
          await ctx.reply('🔒 Only registered business admins can save receiving accounts\\.', { parse_mode: 'MarkdownV2' });
          return;
        }

        try {
          const existing = await prisma.bankSettlementAccount.findFirst({
            where: {
              organizationId: userCtx.organizationId,
              bankName: provider! as any,
              accountNumber: accountNumber!
            }
          });

          if (existing) {
            await ctx.reply(
              `⚠️ Account \`${accountNumber}\` is already registered for *${provider}* in *${escMd(userCtx.organizationName)}*\\.`,
              { parse_mode: 'MarkdownV2' }
            );
            return;
          }

          await prisma.bankSettlementAccount.create({
            data: {
              organizationId: userCtx.organizationId,
              bankName: provider! as any,
              accountNumber: accountNumber!,
              accountHolderName: holderName,
              isActive: true,
            }
          });

          if (userCtx.branchId) {
            accountsCache.delete(`branch:${userCtx.branchId}`);
          }
          accountsCache.delete(`org:${userCtx.organizationId}`);
          clearUserContextCache(fromId);
          logger.info(`[telegram] registered account provider=${provider} account=${accountNumber} org=${userCtx.organizationId}`);

          await ctx.reply(
            `✅ *Account registered successfully\\!*\n\n` +
            `🏢 Business: *${escMd(userCtx.organizationName)}*\n` +
            `🏦 Provider: *${provider}*\n` +
            `🔢 Account: \`${accountNumber}\`\n` +
            `👤 Holder: ${escMd(holderName)}\n\n` +
            `Customer receipts sent to this account will now be verified\\.`,
            { parse_mode: 'MarkdownV2' }
          );
        } catch (err: any) {
          logger.error(`[telegram] wizard DB error: ${err.message}`);
          await ctx.reply('🆘 Failed to save account\\. Please try again\\.', { parse_mode: 'MarkdownV2' });
        }
        return;
      }
    }

    // ── Manual verification wizard intercept ──────────────────────────────────
    const manualSession = getManualWizard(chatId);
    if (manualSession) {
      if (manualSession.step === 'provider' || !manualSession.provider) {
        await ctx.reply(
          `⚠️ *Please select a provider* from the menu below \\(or send /cancel\\):`,
          { parse_mode: 'MarkdownV2', reply_markup: buildManualProviderKeyboard() }
        );
        return;
      }

      const userCtx = await resolveUserContext(fromId);
      if (!userCtx) {
        clearManualWizard(chatId);
        await sendRegisterPrompt(ctx, bot);
        return;
      }

      const parts = text.trim().split(/\s+/);
      const prov = manualSession.provider;
      const manualParsed = parseManualInput(prov, parts, text);
      clearManualWizard(chatId);

      await sendTyping(ctx);
      await ctx.reply('⏳ Verifying manual entry\\.\\.\\.', { parse_mode: 'MarkdownV2' });
      try {
        const outcome = await processVerification({
          branchId: userCtx.branchId,
          cashierId: userCtx.userId,
          organizationId: userCtx.organizationId,
          telegramUserId: userCtx.telegramId,
          provider: prov as any,
          txnReference: manualParsed.txnReference,
          receiptUrl: manualParsed.receiptUrl,
          tokenHash: manualParsed.tokenHash,
          senderAccount: manualParsed.senderAccount,
          amount: manualParsed.amount,
          expectedAmount: manualParsed.amount,
          rawText: prov === 'AWASH' || prov === 'BOA' ? text : 'TELEGRAM_MANUAL_ENTRY',
        });
        logger.info(`[telegram] guided manual result: ${formatStatusLine(outcome.result)}`);
        await ctx.reply(formatVerificationResult({ httpStatus: outcome.status, result: outcome.result }), {
          parse_mode: 'MarkdownV2',
        });
      } catch (err: any) {
        logger.error(`[telegram] guided manual error: ${err.message}`);
        await ctx.reply('🆘 An internal error occurred\\. Please try again\\.', { parse_mode: 'MarkdownV2' });
      }
      return;
    }

    // ── Normal verification path ───────────────────────────────────────────────
    const userCtx = await resolveUserContext(fromId);

    if (!userCtx) {
      await sendRegisterPrompt(ctx, bot);
      return;
    }

    await sendTyping(ctx);

    const isUrl = /^https?:\/\//i.test(text);
    try {
      await ctx.reply(
        `⏳ Verifying ${isUrl ? 'URL' : 'text reference'}\\.\\.\\.`,
        { parse_mode: 'MarkdownV2' }
      );
    } catch { /* non-critical */ }

    logger.info(`[telegram] text verify user=${userCtx.fullName} (${userCtx.organizationName}) isUrl=${isUrl}`);

    let replyText: string;
    try {
      const outcome = await verifyText(
        text,
        userCtx.branchId,
        userCtx.userId,
        undefined,
        userCtx.organizationId,
        userCtx.telegramId
      );
      logger.info(`[telegram] text result: ${formatStatusLine(outcome.result)}`);
      replyText = formatVerificationResult({ httpStatus: outcome.status, result: outcome.result });
    } catch (err: any) {
      logger.error(`[telegram] text error: ${err.message}`);
      replyText = '🆘 Failed to process this text\\. Please check the reference and try again\\.';
    }

    try {
      await ctx.reply(replyText, { parse_mode: 'MarkdownV2' });
    } catch (sendErr: any) {
      logger.error(`[telegram] text reply failed: ${sendErr.message}`);
    }
  });

  // ── Plans, Balance & Top-Up Commands ──────────────────────────────────────
  bot.command(['plan', 'balance', 'usage'], async (ctx) => {
    const userCtx = await resolveUserContext(ctx.from?.id);
    if (!userCtx) {
      await sendRegisterPrompt(ctx, bot);
      return;
    }
    try {
      const [balance, userRow] = await Promise.all([
        getOrganizationBalance(userCtx.organizationId),
        prisma.user.findUnique({ where: { id: userCtx.userId }, select: { preferredLanguage: true } }),
      ]);
      const lang = (userRow?.preferredLanguage as Lang) || 'both';
      await ctx.reply(formatPlanStatusTelegram(balance, lang), { parse_mode: 'MarkdownV2' });
    } catch (err: any) {
      logger.error(`[telegram] /plan error: ${err.message}`);
      await ctx.reply('🆘 Failed to fetch plan balance\\. Please try again\\.', { parse_mode: 'MarkdownV2' });
    }
  });

  bot.command('lang', async (ctx) => {
    const userCtx = await resolveUserContext(ctx.from?.id);
    if (!userCtx) {
      await sendRegisterPrompt(ctx, bot);
      return;
    }
    const arg = (ctx.match?.trim().toLowerCase() || '');
    if (!['en', 'am', 'both'].includes(arg)) {
      await ctx.reply('Usage: `/lang en` \\| `/lang am` \\| `/lang both`', { parse_mode: 'MarkdownV2' });
      return;
    }
    await prisma.user.update({
      where: { id: userCtx.userId },
      data: { preferredLanguage: arg },
    });
    const label = arg === 'am' ? 'አማርኛ \\(AM\\)' : arg === 'en' ? 'English \\(EN\\)' : 'EN \\+ AM';
    await ctx.reply(`✅ Language updated to ${label}`, { parse_mode: 'MarkdownV2' });
  });

  // ── Platform Admin Bot Commands ──────────────────────────────────────────
  bot.command('admin_user', async (ctx) => {
    if (!isBotPlatformAdmin(ctx.from?.id)) {
      await ctx.reply('🔒 Unauthorized\\.', { parse_mode: 'MarkdownV2' });
      return;
    }
    const q = ctx.match?.trim() || '';
    if (!q) {
      await ctx.reply('Usage: `/admin_user <phone|orgId|telegramId>`', { parse_mode: 'MarkdownV2' });
      return;
    }
    const found = await adminLookupOrganization(q);
    if (!found) {
      await ctx.reply('❌ User or organization not found\\.', { parse_mode: 'MarkdownV2' });
      return;
    }
    const b = found.balance;
    const owner = found.organization.users[0];
    await ctx.reply(
      `👤 *${escMd(found.organization.name)}*\n` +
      `• Org ID: \`${escMd(found.organization.id)}\`\n` +
      `• Owner: ${escMd(owner?.fullName || 'N/A')} \\(${escMd(found.organization.phone)}\\)\n` +
      `• Abuse Flag: ${owner?.isFlaggedAbuse ? '🚩 YES' : 'No'}\n` +
      `• Plan: *${escMd(b.planCode)}* \\(${b.totalRemaining} verifications left\\)`,
      { parse_mode: 'MarkdownV2' }
    );
  });

  bot.command('admin_grant', async (ctx) => {
    if (!isBotPlatformAdmin(ctx.from?.id)) {
      await ctx.reply('🔒 Unauthorized\\.', { parse_mode: 'MarkdownV2' });
      return;
    }
    const args = ctx.match?.trim().split(/\s+/) ?? [];
    if (args.length < 2) {
      await ctx.reply('Usage: `/admin_grant <phone|orgId> <credits> [reason]`', { parse_mode: 'MarkdownV2' });
      return;
    }
    const found = await adminLookupOrganization(args[0]);
    if (!found) {
      await ctx.reply('❌ Organization not found\\.', { parse_mode: 'MarkdownV2' });
      return;
    }
    const credits = parseInt(args[1], 10);
    const reason = args.slice(2).join(' ') || 'Bot admin grant';
    try {
      const bal = await adminGrantFreeVerifications({
        actorTelegramId: BigInt(ctx.from!.id),
        organizationId: found.organization.id,
        credits,
        reason,
      });
      await ctx.reply(`✅ Granted *${credits}* verifications\\. Total left: *${bal.totalRemaining}*`, { parse_mode: 'MarkdownV2' });
    } catch (err: any) {
      await ctx.reply(`❌ ${escMd(err.message)}`, { parse_mode: 'MarkdownV2' });
    }
  });

  bot.command('admin_plan', async (ctx) => {
    if (!isBotPlatformAdmin(ctx.from?.id)) {
      await ctx.reply('🔒 Unauthorized\\.', { parse_mode: 'MarkdownV2' });
      return;
    }
    const args = ctx.match?.trim().split(/\s+/) ?? [];
    if (args.length < 2) {
      await ctx.reply('Usage: `/admin_plan <phone|orgId> <FREE|BASIC|BUSINESS> [1|3|12]`', { parse_mode: 'MarkdownV2' });
      return;
    }
    const found = await adminLookupOrganization(args[0]);
    if (!found) {
      await ctx.reply('❌ Organization not found\\.', { parse_mode: 'MarkdownV2' });
      return;
    }
    const cycle = args[2] ? parseInt(args[2], 10) : 1;
    try {
      const bal = await adminChangePlan({
        actorTelegramId: BigInt(ctx.from!.id),
        organizationId: found.organization.id,
        planCode: args[1].toUpperCase(),
        billingCycleMonths: ([1, 3, 12].includes(cycle) ? cycle : 1) as BillingCycleMonths,
      });
      await ctx.reply(`✅ Plan changed to *${escMd(bal.planCode)}*\\. Total left: *${bal.totalRemaining}*`, { parse_mode: 'MarkdownV2' });
    } catch (err: any) {
      await ctx.reply(`❌ ${escMd(err.message)}`, { parse_mode: 'MarkdownV2' });
    }
  });

  bot.command('admin_adjust', async (ctx) => {
    if (!isBotPlatformAdmin(ctx.from?.id)) {
      await ctx.reply('🔒 Unauthorized\\.', { parse_mode: 'MarkdownV2' });
      return;
    }
    const args = ctx.match?.trim().split(/\s+/) ?? [];
    if (args.length < 2) {
      await ctx.reply('Usage: `/admin_adjust <phone|orgId> <delta> [reason]`', { parse_mode: 'MarkdownV2' });
      return;
    }
    const found = await adminLookupOrganization(args[0]);
    if (!found) {
      await ctx.reply('❌ Organization not found\\.', { parse_mode: 'MarkdownV2' });
      return;
    }
    const delta = parseInt(args[1], 10);
    const reason = args.slice(2).join(' ') || 'Bot admin adjustment';
    try {
      const bal = await adminAdjustBalance({
        actorTelegramId: BigInt(ctx.from!.id),
        organizationId: found.organization.id,
        delta,
        reason,
      });
      await ctx.reply(`✅ Adjusted balance by *${delta}*\\. Total left: *${bal.totalRemaining}*`, { parse_mode: 'MarkdownV2' });
    } catch (err: any) {
      await ctx.reply(`❌ ${escMd(err.message)}`, { parse_mode: 'MarkdownV2' });
    }
  });

  bot.command('admin_stats', async (ctx) => {
    if (!isBotPlatformAdmin(ctx.from?.id)) {
      await ctx.reply('🔒 Unauthorized\\.', { parse_mode: 'MarkdownV2' });
      return;
    }
    const stats = await adminGetUsageStats();
    const today = new Date().toISOString().slice(0, 10);
    const todayCount = stats.verificationsPerDay.find((d) => d.date === today)?.count ?? 0;
    await ctx.reply(
      `📈 *Platform Usage Stats*\n\n` +
      `• Organizations: *${stats.totalOrganizations}* \\(Active 30d: *${stats.activeOrganizations30d}*\\)\n` +
      `• Users: *${stats.totalUsers}*\n` +
      `• Paid Subscriptions: *${stats.activePaidSubscriptions}*\n` +
      `• Conversion Rate: *${escMd(String(stats.conversionRatePct))}%*\n` +
      `• Verifications Today: *${todayCount}*\n` +
      `• Total Revenue: *${escMd(stats.totalRevenueEtb.toLocaleString('en-US'))} ETB*\n` +
      `• Flagged Abuse Users: *${stats.flaggedAbuseUsers.length}*`,
      { parse_mode: 'MarkdownV2' }
    );
  });

  // ── Error handler ──────────────────────────────────────────────────────────
  bot.catch((err) => {
    logger.error(`[telegram] Unhandled bot error: ${err.message ?? err}`);
  });

  return bot;
}

export const TELEGRAM_WEBHOOK_PATH = '/api/telegram/webhook';

const getWebhookBaseUrl = () =>
  (process.env.TELEGRAM_WEBHOOK_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');

function shouldUseWebhook(): boolean {
  const mode = (process.env.TELEGRAM_MODE ?? '').trim().toLowerCase();
  if (mode === 'polling' || process.env.TELEGRAM_POLLING === 'true') {
    return false;
  }
  const baseUrl = getWebhookBaseUrl();
  return baseUrl.startsWith('https://');
}

function getWebhookSecretToken(): string {
  const explicit = (process.env.TELEGRAM_WEBHOOK_SECRET ?? '').trim();
  if (explicit) return explicit;
  return crypto
    .createHmac('sha256', BOT_TOKEN())
    .update('checkflow-tg-webhook-v1')
    .digest('hex');
}

let activeBot: Bot | null = null;
let webhookRequestHandler: ((req: express.Request, res: express.Response) => Promise<void> | void) | null = null;
let retryTimer: NodeJS.Timeout | null = null;
let isShuttingDown = false;

function getOrCreateBot(): Bot {
  if (!activeBot) {
    activeBot = createBot();
  }
  return activeBot;
}

function clearRetryTimer(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function scheduleBotRetry(nextAttempt: number, delayMs: number): void {
  clearRetryTimer();
  if (isShuttingDown) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void runBotLoop(nextAttempt);
  }, delayMs);
  retryTimer.unref?.();
}

/**
 * Express middleware handling incoming Telegram webhook POSTs when webhook mode is enabled
 * (e.g. on Render where RENDER_EXTERNAL_URL is set).
 */
export function getTelegramWebhookMiddleware(): express.RequestHandler {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!shouldUseWebhook()) {
      res.status(404).json({ ok: false, error: 'Telegram webhook mode is not active' });
      return;
    }
    if (validateBotConfig().length > 0) {
      res.status(503).json({ ok: false, error: 'Telegram bot is not configured' });
      return;
    }

    if (!webhookRequestHandler) {
      const bot = getOrCreateBot();
      webhookRequestHandler = webhookCallback(bot, 'express', {
        onTimeout: 'return',
        timeoutMilliseconds: 25_000,
        secretToken: getWebhookSecretToken(),
      });
    }

    Promise.resolve(webhookRequestHandler(req, res)).catch(next);
  };
}

async function runBotLoop(attempt = 1): Promise<void> {
  if (isShuttingDown) return;

  if (shouldUseWebhook()) {
    const webhookUrl = `${getWebhookBaseUrl()}${TELEGRAM_WEBHOOK_PATH}`;
    try {
      const bot = getOrCreateBot();
      await bot.init();
      if (bot.botInfo?.username) {
        _botUsername = bot.botInfo.username;
        logger.info(`[telegram] Bot username: @${_botUsername}`);
      }

      await bot.api.setWebhook(webhookUrl, {
        secret_token: getWebhookSecretToken(),
        drop_pending_updates: false,
      });

      logger.info(`[telegram] ✅ Bot @${_botUsername ?? 'bot'} webhook active → ${webhookUrl} (Multi-tenant mode)`);
      return;
    } catch (err: any) {
      if (isShuttingDown) return;
      const retryAfterSec = typeof err?.parameters?.retry_after === 'number' ? err.parameters.retry_after : 0;
      const delayMs = Math.max(retryAfterSec * 1000, Math.min(30_000, 5_000 * attempt));
      logger.error(`[telegram] ❌ Webhook setup error: ${err?.message ?? err}`);
      logger.info(`[telegram] Retrying webhook registration in ${Math.round(delayMs / 1000)}s...`);
      scheduleBotRetry(attempt + 1, delayMs);
      return;
    }
  }

  // Long-polling mode (local development or explicit TELEGRAM_MODE=polling)
  let bot: Bot | null = null;
  let currentAttempt = attempt;
  try {
    bot = createBot();
    activeBot = bot;
    webhookRequestHandler = null;

    logger.info('[telegram] Clearing any existing webhook...');
    await bot.api.deleteWebhook({ drop_pending_updates: false });
    if (isShuttingDown) return;

    logger.info('[telegram] Webhook cleared — starting long-poll...');
    await getBotUsername(bot);
    if (isShuttingDown) return;

    await bot.start({
      drop_pending_updates: false,
      onStart: (info) => {
        currentAttempt = 1;
        logger.info(`[telegram] ✅ Bot @${info.username} is online and polling (Multi-tenant mode)`);
      },
    });
  } catch (err: any) {
    if (isShuttingDown) return;

    const isConflict =
      (err instanceof GrammyError && err.error_code === 409) ||
      String(err?.message ?? '').includes('409');

    const retryAfterSec = typeof err?.parameters?.retry_after === 'number' ? err.parameters.retry_after : 0;
    const baseDelayMs = isConflict
      ? Math.min(30_000, 10_000 * currentAttempt)
      : Math.min(30_000, 5_000 * currentAttempt);
    const delayMs = Math.max(retryAfterSec * 1000, baseDelayMs);

    if (isConflict) {
      logger.warn(
        `[telegram] ⚠️ 409 Conflict on getUpdates (another bot instance is polling with this token). HTTP API remains online; retrying in ${Math.round(delayMs / 1000)}s...`
      );
    } else {
      logger.error(`[telegram] ❌ Fatal startup error: ${err?.message ?? err}`);
      logger.info(`[telegram] Retrying bot startup in ${Math.round(delayMs / 1000)}s...`);
    }

    if (bot?.isRunning()) {
      await bot.stop().catch(() => {});
    }
    if (activeBot === bot) {
      activeBot = null;
    }

    scheduleBotRetry(currentAttempt + 1, delayMs);
  }
}

/** Gracefully stop polling (preserves webhook across rolling deploys) */
export async function stopBot(): Promise<void> {
  isShuttingDown = true;
  clearRetryTimer();

  const bot = activeBot;
  if (bot && bot.isRunning()) {
    logger.info('[telegram] Stopping polling bot cleanly...');
    try {
      await bot.stop();
    } catch (err: any) {
      logger.warn(`[telegram] Error stopping bot: ${err?.message ?? err}`);
    }
  }
}

/** Start the bot (webhook mode on HTTPS hosts like Render, long-polling locally) */
export function startBot(): void {
  const configErrors = validateBotConfig();
  if (configErrors.length > 0) {
    logger.error('[telegram] Bot NOT started due to configuration errors:');
    configErrors.forEach((e) => logger.error(`  • ${e}`));
    return;
  }

  isShuttingDown = false;
  clearRetryTimer();

  logger.info('[telegram] Initialising bot...');
  logger.info('[telegram] Architecture: Multi-tenant (Dynamic user matching enabled)');
  logger.info(`[telegram] Mode: ${shouldUseWebhook() ? 'Webhook' : 'Long-polling'}`);

  void runBotLoop(1);
}
