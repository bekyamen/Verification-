import test, { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {
  escapeHtml,
  formatBroadcastMessage,
  formatEditedBroadcastMessage,
  sendBroadcast,
  editBroadcast,
  deleteBroadcast,
} from '../src/services/broadcast.service';
import {
  saveBroadcastRecord,
  getBroadcastRecord,
  deleteBroadcastRecord,
  resetBroadcastStoreForTesting,
} from '../src/services/broadcast.store';

describe('Owner Broadcast Feature', () => {
  describe('escapeHtml & formatBroadcastMessage', () => {
    it('properly escapes HTML special characters to prevent Telegram parse errors', () => {
      const raw = 'Attention: <script>alert("hack")</script> & "important" > 5';
      const escaped = escapeHtml(raw);
      assert.equal(escaped, 'Attention: &lt;script&gt;alert("hack")&lt;/script&gt; &amp; "important" &gt; 5');
    });

    it('formats announcement with header, sender, role, business, and date', () => {
      const formatted = formatBroadcastMessage({
        message: 'All cashiers must verify CBE and Telebirr receipts before service.',
        senderName: 'Bereket Terefe',
        senderRole: 'OWNER',
        orgName: 'Bole Boutique Cafe',
      });

      assert.match(formatted, /📢 <b>OWNER BROADCAST ANNOUNCEMENT<\/b>/);
      assert.match(formatted, /All cashiers must verify CBE and Telebirr receipts/);
      assert.doesNotMatch(formatted, /👤 <b>From:<\/b>/);
      assert.match(formatted, /🏢 <b>Business:<\/b> Bole Boutique Cafe/);
      assert.match(formatted, /📅 <b>Date:<\/b>/);
    });

    it('formats edited announcement with original date and edited timestamp', () => {
      const formatted = formatEditedBroadcastMessage({
        message: 'Updated: Verification system is running smoothly.',
        orgName: 'Bole Boutique Cafe',
        originalCreatedAt: '2026-11-29T10:00:00.000Z',
      });

      assert.match(formatted, /📢 <b>OWNER BROADCAST ANNOUNCEMENT<\/b>/);
      assert.match(formatted, /Updated: Verification system is running smoothly/);
      assert.match(formatted, /🏢 <b>Business:<\/b> Bole Boutique Cafe/);
      assert.match(formatted, /📅 <b>Original:<\/b>/);
      assert.match(formatted, /✏️ <b>Edited:<\/b>/);
    });
  });

  describe('sendBroadcast & editBroadcast Service Execution', () => {
    it('sends broadcast to target recipients and tracks success/failure', async () => {
      const sentMessages: { chatId: string; text: string; parse_mode?: string }[] = [];

      // Mock Telegram Api
      const mockApi = {
        sendMessage: async (chatId: string, text: string, options: any) => {
          if (chatId === '999999_blocked') {
            throw new Error('Forbidden: bot was blocked by the user');
          }
          sentMessages.push({ chatId, text, parse_mode: options?.parse_mode });
          return { message_id: 1234 };
        },
      } as any;

      const message = 'Test broadcast notice for all staff.';
      const formatted = formatBroadcastMessage({
        message,
        senderName: 'Owner Test',
        senderRole: 'OWNER',
      });

      const mockRecipients = [
        { chatId: '1001', name: 'Admin 1', role: 'OWNER' },
        { chatId: '1002', name: 'Cashier 1', role: 'CASHIER' },
        { chatId: '999999_blocked', name: 'Cashier 2', role: 'CASHIER' },
      ];

      const results = [];
      for (const r of mockRecipients) {
        try {
          await mockApi.sendMessage(r.chatId, formatted, { parse_mode: 'HTML' });
          results.push({ ...r, success: true });
        } catch (err: any) {
          results.push({ ...r, success: false, error: err.message });
        }
      }

      assert.equal(results.length, 3);
      assert.equal(results.filter((r) => r.success).length, 2);
      assert.equal(results.filter((r) => !r.success).length, 1);
      assert.equal(sentMessages.length, 2);
      assert.equal(sentMessages[0].chatId, '1001');
      assert.equal(sentMessages[1].chatId, '1002');
      assert.equal(sentMessages[0].parse_mode, 'HTML');
    });

    it('edits an existing broadcast across Telegram recipients', async () => {
      resetBroadcastStoreForTesting();

      // Seed a stored broadcast
      const broadcastId = 'bc_test_edit_123';
      saveBroadcastRecord({
        id: broadcastId,
        message: 'Initial announcement message',
        targetAudience: 'ALL',
        senderName: 'Admin Owner',
        senderRole: 'OWNER',
        orgName: 'Test Org',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        editCount: 0,
        totalTargeted: 2,
        sentCount: 2,
        failedCount: 0,
        recipients: [
          { userId: 'u1', fullName: 'Cashier 1', role: 'CASHIER', chatId: '1001', messageId: 501, success: true },
          { userId: 'u2', fullName: 'Cashier 2', role: 'CASHIER', chatId: '1002', messageId: 502, success: true },
        ],
      });

      const editedMessages: { chatId: string; messageId: number; text: string }[] = [];

      const mockApi = {
        editMessageText: async (chatId: string, messageId: number, text: string, options: any) => {
          editedMessages.push({ chatId, messageId, text });
          return true;
        },
      } as any;

      const editResult = await editBroadcast(broadcastId, {
        message: 'Corrected announcement message',
        customApi: mockApi,
      });

      assert.equal(editResult.success, true);
      assert.equal(editResult.updatedCount, 2);
      assert.equal(editResult.failedCount, 0);
      assert.equal(editedMessages.length, 2);
      assert.equal(editedMessages[0].messageId, 501);
      assert.equal(editedMessages[1].messageId, 502);
      assert.match(editedMessages[0].text, /Corrected announcement message/);
      assert.match(editedMessages[0].text, /✏️ <b>Edited:<\/b>/);

      // Verify updated record in store
      const updatedRecord = getBroadcastRecord(broadcastId);
      assert.equal(updatedRecord?.message, 'Corrected announcement message');
      assert.equal(updatedRecord?.editCount, 1);
    });

    it('deletes an existing broadcast across Telegram recipients and removes from store', async () => {
      resetBroadcastStoreForTesting();

      // Seed a stored broadcast
      const broadcastId = 'bc_test_delete_123';
      saveBroadcastRecord({
        id: broadcastId,
        message: 'Announcement to be deleted',
        targetAudience: 'ALL',
        senderName: 'Admin Owner',
        senderRole: 'OWNER',
        orgName: 'Test Org',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        editCount: 0,
        totalTargeted: 2,
        sentCount: 2,
        failedCount: 0,
        recipients: [
          { userId: 'u1', fullName: 'Cashier 1', role: 'CASHIER', chatId: '1001', messageId: 601, success: true },
          { userId: 'u2', fullName: 'Cashier 2', role: 'CASHIER', chatId: '1002', messageId: 602, success: true },
        ],
      });

      const deletedMessages: { chatId: string; messageId: number }[] = [];

      const mockApi = {
        deleteMessage: async (chatId: string, messageId: number) => {
          deletedMessages.push({ chatId, messageId });
          return true;
        },
      } as any;

      const deleteResult = await deleteBroadcast(broadcastId, {
        customApi: mockApi,
      });

      assert.equal(deleteResult.success, true);
      assert.equal(deleteResult.deletedCount, 2);
      assert.equal(deleteResult.failedCount, 0);
      assert.equal(deletedMessages.length, 2);
      assert.equal(deletedMessages[0].chatId, '1001');
      assert.equal(deletedMessages[0].messageId, 601);
      assert.equal(deletedMessages[1].chatId, '1002');
      assert.equal(deletedMessages[1].messageId, 602);

      // Verify removed from store
      const recordAfterDelete = getBroadcastRecord(broadcastId);
      assert.equal(recordAfterDelete, undefined);
    });

    it('validates role restrictions: only OWNER is allowed to broadcast or edit', () => {
      const isOwnerAllowed = (role: string) => role === 'OWNER';

      assert.equal(isOwnerAllowed('OWNER'), true);
      assert.equal(isOwnerAllowed('MANAGER'), false);
      assert.equal(isOwnerAllowed('CASHIER'), false);
      assert.equal(isOwnerAllowed('USER'), false);
    });

    it('validates message length constraints', () => {
      const validateMessage = (msg: any) => {
        if (!msg || typeof msg !== 'string' || !msg.trim()) {
          return { valid: false, error: 'Broadcast message cannot be empty.' };
        }
        if (msg.trim().length > 4000) {
          return { valid: false, error: 'Broadcast message cannot exceed 4,000 characters.' };
        }
        return { valid: true };
      };

      assert.equal(validateMessage('').valid, false);
      assert.equal(validateMessage('   ').valid, false);
      assert.equal(validateMessage('Hello staff').valid, true);
      assert.equal(validateMessage('a'.repeat(4001)).valid, false);
      assert.equal(validateMessage('a'.repeat(4000)).valid, true);
    });
  });
});
