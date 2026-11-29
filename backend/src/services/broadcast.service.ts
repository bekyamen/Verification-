import { Api } from 'grammy';
import prisma from '../utils/prisma';
import logger from '../utils/logger';

export interface BroadcastRecipient {
  userId: string;
  fullName: string;
  role: string;
  chatId: string;
  success: boolean;
  error?: string;
}

export interface BroadcastOptions {
  senderId?: string;
  senderName: string;
  senderRole: string;
  organizationId?: string;
  message: string;
  targetAudience?: 'ALL' | 'ADMINS' | 'CASHIER';
  orgName?: string;
  customApi?: Api; // For dependency injection / testing
}

export interface BroadcastResult {
  success: boolean;
  totalTargeted: number;
  sentCount: number;
  failedCount: number;
  recipients: BroadcastRecipient[];
  formattedMessage: string;
}

/**
 * Escapes HTML characters for Telegram parse_mode: 'HTML'
 */
export function escapeHtml(text: string): string {
  if (!text) return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Formats broadcast announcement message for Telegram
 */
export function formatBroadcastMessage(opts: {
  message: string;
  senderName: string;
  senderRole: string;
  orgName?: string;
}): string {
  const now = new Date();
  const timeStr = now.toLocaleDateString('en-US', {
    timeZone: 'Africa/Addis_Ababa',
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });

  const orgLine = opts.orgName ? `🏢 <b>Business:</b> ${escapeHtml(opts.orgName)}\n` : '';

  return (
    `📢 <b>OWNER BROADCAST ANNOUNCEMENT</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `${escapeHtml(opts.message.trim())}\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `👤 <b>From:</b> ${escapeHtml(opts.senderName)} (${escapeHtml(opts.senderRole)})\n` +
    orgLine +
    `📅 <b>Date:</b> ${timeStr}`
  );
}

/**
 * Sends a broadcast message from an OWNER to registered staff (admins & cashiers) via Telegram.
 */
export async function sendBroadcast(opts: BroadcastOptions): Promise<BroadcastResult> {
  const { senderName, senderRole, message, orgName, targetAudience = 'ALL' } = opts;

  const formattedMessage = formatBroadcastMessage({
    message,
    senderName,
    senderRole,
    orgName,
  });

  // Determine target roles
  let targetRoles: string[] = ['OWNER', 'MANAGER', 'CASHIER'];
  if (targetAudience === 'ADMINS') {
    targetRoles = ['OWNER', 'MANAGER'];
  } else if (targetAudience === 'CASHIER') {
    targetRoles = ['CASHIER'];
  }

  // Find all registered users with matching roles and linked Telegram identity
  const users = await prisma.user.findMany({
    where: {
      ...(opts.organizationId ? { organizationId: opts.organizationId } : {}),
      role: { in: targetRoles as any },
      OR: [
        { telegramId: { not: null } },
        { telegramUserId: { not: null } },
      ],
    },
    select: {
      id: true,
      fullName: true,
      role: true,
      telegramId: true,
      telegramUserId: true,
    },
  });

  // Map unique recipients by chat ID
  const recipientsMap = new Map<string, { userId: string; fullName: string; role: string; chatId: string }>();

  for (const u of users) {
    const cid = u.telegramId?.toString() || u.telegramUserId?.toString();
    if (cid && !recipientsMap.has(cid)) {
      recipientsMap.set(cid, {
        userId: u.id,
        fullName: u.fullName,
        role: u.role,
        chatId: cid,
      });
    }
  }

  // Include allowed admin chat IDs from environment if broadcasting to Admins/All
  if (targetAudience !== 'CASHIER' && process.env.TELEGRAM_ALLOWED_CHAT_IDS) {
    const envChatIds = process.env.TELEGRAM_ALLOWED_CHAT_IDS.split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    for (const cid of envChatIds) {
      if (!recipientsMap.has(cid)) {
        recipientsMap.set(cid, {
          userId: `env_${cid}`,
          fullName: 'Admin (Configured Chat)',
          role: 'OWNER',
          chatId: cid,
        });
      }
    }
  }

  const recipientList = Array.from(recipientsMap.values());

  if (recipientList.length === 0) {
    return {
      success: false,
      totalTargeted: 0,
      sentCount: 0,
      failedCount: 0,
      recipients: [],
      formattedMessage,
    };
  }

  // Initialize Telegram API
  let api = opts.customApi;
  if (!api) {
    const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
    if (!token) {
      logger.warn('[broadcast] TELEGRAM_BOT_TOKEN is not configured.');
      return {
        success: false,
        totalTargeted: recipientList.length,
        sentCount: 0,
        failedCount: recipientList.length,
        recipients: recipientList.map((r) => ({
          ...r,
          success: false,
          error: 'TELEGRAM_BOT_TOKEN is not configured on server',
        })),
        formattedMessage,
      };
    }
    api = new Api(token);
  }

  const results: BroadcastRecipient[] = [];

  for (const recipient of recipientList) {
    try {
      await api.sendMessage(recipient.chatId, formattedMessage, {
        parse_mode: 'HTML',
      });
      logger.info(`[broadcast] ✅ Broadcast message sent to ${recipient.fullName} (${recipient.role}) at chat ${recipient.chatId}`);
      results.push({
        ...recipient,
        success: true,
      });
    } catch (err: any) {
      logger.warn(`[broadcast] ❌ Failed to send broadcast to ${recipient.fullName} (${recipient.chatId}): ${err.message}`);
      results.push({
        ...recipient,
        success: false,
        error: err.message,
      });
    }
  }

  const sentCount = results.filter((r) => r.success).length;
  const failedCount = results.filter((r) => !r.success).length;

  return {
    success: sentCount > 0,
    totalTargeted: recipientList.length,
    sentCount,
    failedCount,
    recipients: results,
    formattedMessage,
  };
}
