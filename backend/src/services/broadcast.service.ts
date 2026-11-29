import { Api } from 'grammy';
import prisma from '../utils/prisma';
import logger from '../utils/logger';
import {
  saveBroadcastRecord,
  getBroadcastRecord,
  listBroadcastRecords,
  deleteBroadcastRecord,
  StoredBroadcast,
  StoredBroadcastRecipient,
} from './broadcast.store';

export interface BroadcastRecipient {
  userId: string;
  fullName: string;
  role: string;
  chatId: string;
  messageId?: number;
  success: boolean;
  error?: string;
  editedAt?: string;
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
  broadcast?: StoredBroadcast;
}

export interface EditBroadcastOptions {
  message: string;
  senderName?: string;
  senderRole?: string;
  orgName?: string;
  customApi?: Api; // For dependency injection / testing
}

export interface EditBroadcastResult {
  success: boolean;
  broadcastId: string;
  totalRecipients: number;
  updatedCount: number;
  failedCount: number;
  recipients: BroadcastRecipient[];
  formattedMessage: string;
  broadcast: StoredBroadcast;
}

export interface DeleteBroadcastOptions {
  customApi?: Api; // For dependency injection / testing
}

export interface DeleteBroadcastResult {
  success: boolean;
  broadcastId: string;
  totalRecipients: number;
  deletedCount: number;
  failedCount: number;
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
  senderName?: string;
  senderRole?: string;
  orgName?: string;
  date?: Date;
}): string {
  const now = opts.date || new Date();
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
    orgLine +
    `📅 <b>Date:</b> ${timeStr}`
  );
}

/**
 * Formats edited broadcast announcement message for Telegram
 */
export function formatEditedBroadcastMessage(opts: {
  message: string;
  orgName?: string;
  originalCreatedAt?: string;
  editedAt?: Date;
}): string {
  const editTime = opts.editedAt || new Date();
  const editTimeStr = editTime.toLocaleDateString('en-US', {
    timeZone: 'Africa/Addis_Ababa',
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });

  let originalDateStr = '';
  if (opts.originalCreatedAt) {
    try {
      const orig = new Date(opts.originalCreatedAt);
      originalDateStr = orig.toLocaleDateString('en-US', {
        timeZone: 'Africa/Addis_Ababa',
        weekday: 'short',
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      });
    } catch {
      originalDateStr = '';
    }
  }

  const orgLine = opts.orgName ? `🏢 <b>Business:</b> ${escapeHtml(opts.orgName)}\n` : '';
  const dateLine = originalDateStr ? `📅 <b>Original:</b> ${originalDateStr}\n` : '';

  return (
    `📢 <b>OWNER BROADCAST ANNOUNCEMENT</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `${escapeHtml(opts.message.trim())}\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    orgLine +
    dateLine +
    `✏️ <b>Edited:</b> ${editTimeStr}`
  );
}

/**
 * Sends a broadcast message from an OWNER to registered staff (admins & cashiers) via Telegram.
 */
export async function sendBroadcast(opts: BroadcastOptions): Promise<BroadcastResult> {
  const { senderId, senderName, senderRole, message, orgName, organizationId, targetAudience = 'ALL' } = opts;

  const now = new Date();
  const formattedMessage = formatBroadcastMessage({
    message,
    senderName,
    senderRole,
    orgName,
    date: now,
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
      const sentMsg = await api.sendMessage(recipient.chatId, formattedMessage, {
        parse_mode: 'HTML',
      });
      logger.info(`[broadcast] ✅ Broadcast message sent to ${recipient.fullName} (${recipient.role}) at chat ${recipient.chatId}`);
      results.push({
        ...recipient,
        messageId: sentMsg?.message_id,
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

  // Persist broadcast record in store
  const broadcastRecord: StoredBroadcast = {
    id: `bc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    message: message.trim(),
    targetAudience,
    senderId,
    senderName,
    senderRole,
    orgName,
    organizationId,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    editCount: 0,
    totalTargeted: recipientList.length,
    sentCount,
    failedCount,
    recipients: results.map((r) => ({
      userId: r.userId,
      fullName: r.fullName,
      role: r.role,
      chatId: r.chatId,
      messageId: r.messageId,
      success: r.success,
      error: r.error,
    })),
  };

  saveBroadcastRecord(broadcastRecord);

  return {
    success: sentCount > 0,
    totalTargeted: recipientList.length,
    sentCount,
    failedCount,
    recipients: results,
    formattedMessage,
    broadcast: broadcastRecord,
  };
}

/**
 * Edits an existing broadcast message in-place on Telegram across all recipients.
 */
export async function editBroadcast(
  broadcastId: string,
  opts: EditBroadcastOptions
): Promise<EditBroadcastResult> {
  const broadcast = getBroadcastRecord(broadcastId);
  if (!broadcast) {
    throw new Error('Broadcast announcement not found.');
  }

  const { message, orgName, customApi } = opts;
  const now = new Date();

  const formattedMessage = formatEditedBroadcastMessage({
    message,
    orgName: orgName || broadcast.orgName,
    originalCreatedAt: broadcast.createdAt,
    editedAt: now,
  });

  // Initialize Telegram API
  let api = customApi;
  if (!api) {
    const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
    if (!token) {
      throw new Error('TELEGRAM_BOT_TOKEN is not configured on server.');
    }
    api = new Api(token);
  }

  let updatedCount = 0;
  let failedCount = 0;
  const updatedRecipients: BroadcastRecipient[] = [];

  for (const recipient of broadcast.recipients) {
    if (!recipient.chatId || !recipient.messageId) {
      failedCount++;
      updatedRecipients.push({
        ...recipient,
        error: 'No Telegram message ID recorded to edit',
      });
      continue;
    }

    try {
      await api.editMessageText(recipient.chatId, recipient.messageId, formattedMessage, {
        parse_mode: 'HTML',
      });
      logger.info(`[broadcast-edit] ✅ Broadcast edited in chat ${recipient.chatId} (msg: ${recipient.messageId}) for ${recipient.fullName}`);
      updatedCount++;
      recipient.editedAt = now.toISOString();
      recipient.error = undefined;
      updatedRecipients.push({
        ...recipient,
        success: true,
      });
    } catch (err: any) {
      // If text is not modified, Telegram returns error 'message is not modified', which is fine
      if (err.message && err.message.includes('message is not modified')) {
        updatedCount++;
        recipient.editedAt = now.toISOString();
        updatedRecipients.push({
          ...recipient,
          success: true,
        });
      } else {
        logger.warn(`[broadcast-edit] ❌ Failed to edit message in chat ${recipient.chatId}: ${err.message}`);
        failedCount++;
        recipient.error = err.message;
        updatedRecipients.push({
          ...recipient,
          success: false,
          error: err.message,
        });
      }
    }
  }

  // Update stored broadcast record
  broadcast.message = message.trim();
  broadcast.updatedAt = now.toISOString();
  broadcast.editCount = (broadcast.editCount || 0) + 1;
  broadcast.recipients = updatedRecipients.map((r) => ({
    userId: r.userId,
    fullName: r.fullName,
    role: r.role,
    chatId: r.chatId,
    messageId: r.messageId,
    success: r.success,
    error: r.error,
    editedAt: r.editedAt,
  }));

  saveBroadcastRecord(broadcast);

  return {
    success: updatedCount > 0,
    broadcastId: broadcast.id,
    totalRecipients: broadcast.recipients.length,
    updatedCount,
    failedCount,
    recipients: updatedRecipients,
    formattedMessage,
    broadcast,
  };
}

/**
 * Returns recent broadcasts for admin dashboard.
 */
export function getBroadcastsList(organizationId?: string): StoredBroadcast[] {
  return listBroadcastRecords(organizationId);
}

/**
 * Returns a single broadcast record by ID.
 */
export function getBroadcastById(id: string): StoredBroadcast | undefined {
  return getBroadcastRecord(id);
}

/**
 * Deletes a broadcast announcement from Telegram bot across all recipient chats,
 * and removes the broadcast record from storage.
 */
export async function deleteBroadcast(
  broadcastId: string,
  opts?: DeleteBroadcastOptions
): Promise<DeleteBroadcastResult> {
  const broadcast = getBroadcastRecord(broadcastId);
  if (!broadcast) {
    throw new Error('Broadcast announcement not found.');
  }

  // Initialize Telegram API
  let api = opts?.customApi;
  if (!api) {
    const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
    if (!token) {
      throw new Error('TELEGRAM_BOT_TOKEN is not configured on server.');
    }
    api = new Api(token);
  }

  let deletedCount = 0;
  let failedCount = 0;

  for (const recipient of broadcast.recipients) {
    if (!recipient.chatId || !recipient.messageId) {
      failedCount++;
      continue;
    }

    try {
      await api.deleteMessage(recipient.chatId, recipient.messageId);
      logger.info(`[broadcast-delete] ✅ Broadcast deleted from chat ${recipient.chatId} (msg: ${recipient.messageId}) for ${recipient.fullName}`);
      deletedCount++;
    } catch (err: any) {
      // If the message was already deleted or not found, that's fine
      const msg = err.message || '';
      if (
        msg.includes('message to delete not found') ||
        msg.includes("message can't be deleted") ||
        msg.includes('message not found')
      ) {
        logger.info(`[broadcast-delete] ℹ️ Message already deleted or not found in chat ${recipient.chatId}: ${msg}`);
        deletedCount++;
      } else {
        logger.warn(`[broadcast-delete] ❌ Failed to delete message in chat ${recipient.chatId}: ${msg}`);
        failedCount++;
      }
    }
  }

  // Remove the broadcast record from persistent storage
  deleteBroadcastRecord(broadcastId);

  return {
    success: true,
    broadcastId,
    totalRecipients: broadcast.recipients.length,
    deletedCount,
    failedCount,
  };
}
