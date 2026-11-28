import { Response } from 'express';
import { AuthenticatedRequest } from '../types';
import prisma from '../utils/prisma';
import { clearUserContextCache } from '../telegram/bot';
import logger from '../utils/logger';

/**
 * DELETE /api/users/:id
 * Soft deletes a user (MANAGER or CASHIER).
 *
 * Rules:
 * 1. Allowed for OWNER (can delete MANAGERS and CASHIERS).
 *    Managers can only delete CASHIERS.
 *    Other roles rejected with 403.
 * 2. Nobody can delete themselves (403).
 * 3. Nobody can delete the last OWNER (403).
 * 4. User from another organization or not found (or already deleted) -> 404.
 * 5. Soft delete: sets isActive = false, deletedAt = now, clears telegramId & telegramUserId.
 *    Keeps all verification records intact for reporting.
 * 6. Invalidate Telegram bot in-memory cache for this user.
 */
export const deleteUser = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const targetId = req.params.id as string;
    const caller = req.user;
    const isApiKey = Boolean((caller as any)?.isApiKeyAuth);

    // Check caller authentication
    if (!caller || !caller.userId || (!caller.organizationId && !isApiKey)) {
      res.status(401).json({ error: 'Please sign in to continue.' });
      return;
    }

    // Rule 1 & 2: Role check: Only OWNER or MANAGER can delete
    if (caller.role !== 'OWNER' && caller.role !== 'MANAGER') {
      res.status(403).json({ error: 'Insufficient role. Only owners and managers can delete accounts.' });
      return;
    }

    // Rule 2: Nobody can delete themselves
    if (!isApiKey && caller.userId === targetId) {
      res.status(403).json({ error: 'Nobody can delete themselves.' });
      return;
    }

    // Find target user
    const targetUser = await prisma.user.findUnique({
      where: { id: targetId },
      select: {
        id: true,
        fullName: true,
        role: true,
        organizationId: true,
        telegramId: true,
        telegramUserId: true,
        isActive: true,
      },
    });

    // Rule 5: 404 for user in another organization or not found / already deleted
    if (!targetUser || !targetUser.isActive) {
      res.status(404).json({ error: 'User not found in your organization.' });
      return;
    }

    if (isApiKey && !caller.organizationId) {
      caller.organizationId = targetUser.organizationId;
    }

    if (!isApiKey && targetUser.organizationId !== caller.organizationId) {
      res.status(404).json({ error: 'User not found in your organization.' });
      return;
    }

    // Rule 2: Managers can only delete CASHIERS
    if (caller.role === 'MANAGER' && targetUser.role !== 'CASHIER') {
      res.status(403).json({ error: 'Managers can only delete CASHIERS.' });
      return;
    }

    // Rule 2: Nobody can delete the last OWNER
    if (targetUser.role === 'OWNER') {
      const activeOwnersCount = await prisma.user.count({
        where: {
          organizationId: targetUser.organizationId,
          role: 'OWNER',
          isActive: true,
        },
      });

      if (activeOwnersCount <= 1) {
        res.status(403).json({ error: 'Nobody can delete the last OWNER.' });
        return;
      }

      // If caller is not OWNER
      if (caller.role !== 'OWNER') {
        res.status(403).json({ error: 'Only owners can delete other administrators.' });
        return;
      }
    }

    // Rule 3: Soft delete: set isActive = false, deletedAt = new Date(), clear telegramId
    await prisma.user.update({
      where: { id: targetUser.id },
      data: {
        isActive: false,
        deletedAt: new Date(),
        telegramId: null,
        telegramUserId: null,
      },
    });

    // Rule 4: Clear Telegram bot in-memory cache for this user
    if (targetUser.telegramId) {
      clearUserContextCache(targetUser.telegramId);
    }
    if (targetUser.telegramUserId) {
      clearUserContextCache(targetUser.telegramUserId);
    }
    clearUserContextCache(); // Clear general cache

    logger.info(`[users] User ${targetUser.fullName} (${targetUser.id}, role: ${targetUser.role}) was soft-deleted by ${caller.userId}`);

    res.status(200).json({
      success: true,
      message: `User ${targetUser.fullName} has been deleted and access has been revoked immediately.`,
      deletedUser: {
        id: targetUser.id,
        fullName: targetUser.fullName,
        role: targetUser.role,
        isActive: false,
      },
    });
  } catch (err: any) {
    logger.error(`[users] deleteUser error: ${err.message}`);
    res.status(500).json({ error: 'Failed to delete user', details: err.message });
  }
};
