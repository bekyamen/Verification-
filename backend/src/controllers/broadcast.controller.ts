import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import prisma from '../utils/prisma';
import logger from '../utils/logger';
import {
  sendBroadcast,
  editBroadcast,
  deleteBroadcast,
  getBroadcastsList,
  getBroadcastById,
} from '../services/broadcast.service';
import { normalizePhone } from './auth.controller';
import { JwtPayload } from '../types';

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret';

/**
 * Helper to authenticate sender as OWNER (via Bearer token or phone/PIN in request)
 */
async function authenticateOwner(req: Request): Promise<{ id: string; fullName: string; role: string; organizationId: string } | null> {
  const authHeader = req.headers.authorization;
  let token: string | undefined;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.split(' ')[1];
  } else if (req.cookies && req.cookies.token) {
    token = req.cookies.token;
  }

  if (token) {
    try {
      const payload = jwt.verify(token, JWT_SECRET) as JwtPayload;
      if (payload?.userId) {
        const user = await prisma.user.findUnique({
          where: { id: payload.userId },
          select: { id: true, fullName: true, role: true, organizationId: true },
        });
        if (user) {
          return user;
        }
      }
    } catch {
      // Token invalid, fall back to phone/PIN if provided
    }
  }

  const phone = req.body?.phone || req.query?.phone;
  const pinCode = req.body?.pinCode || req.query?.pinCode || req.query?.pin;
  const password = req.body?.password || req.query?.password;
  if (phone && (pinCode || password)) {
    const normalized = normalizePhone(String(phone));
    const user = await prisma.user.findUnique({
      where: { phone: normalized },
      select: { id: true, fullName: true, role: true, organizationId: true, passwordHash: true },
    });
    if (user && user.passwordHash) {
      const pinToTest = pinCode || password;
      const isMatch = await bcrypt.compare(pinToTest, user.passwordHash);
      if (isMatch) {
        return {
          id: user.id,
          fullName: user.fullName,
          role: user.role,
          organizationId: user.organizationId,
        };
      }
    }
  }

  return null;
}

/**
 * POST /api/admin/broadcast
 * Broadcasts an announcement from an OWNER to registered staff (admins & cashiers) on Telegram.
 */
export const broadcastAnnouncement = async (req: Request, res: Response): Promise<void> => {
  try {
    const { message, targetAudience } = req.body;

    if (!message || typeof message !== 'string' || !message.trim()) {
      res.status(400).json({ error: 'Broadcast message cannot be empty.' });
      return;
    }

    if (message.trim().length > 4000) {
      res.status(400).json({ error: 'Broadcast message cannot exceed 4,000 characters.' });
      return;
    }

    const sender = await authenticateOwner(req);
    if (!sender) {
      res.status(401).json({
        error: 'Authentication required. Please sign in as Owner or provide Owner phone and PIN.',
      });
      return;
    }

    // Strictly enforce: Only an OWNER can broadcast
    if (sender.role !== 'OWNER') {
      res.status(403).json({
        error: 'Forbidden: Only an OWNER can broadcast announcements to staff members.',
      });
      return;
    }

    // Fetch organization name for branding
    let orgName: string | undefined;
    if (sender.organizationId) {
      const org = await prisma.organization.findUnique({
        where: { id: sender.organizationId },
        select: { name: true },
      });
      orgName = org?.name;
    }

    // Dispatch broadcast
    const result = await sendBroadcast({
      senderId: sender.id,
      senderName: sender.fullName,
      senderRole: sender.role,
      organizationId: sender.organizationId,
      message: message.trim(),
      targetAudience: targetAudience || 'ALL',
      orgName,
    });

    res.status(200).json(result);
  } catch (error: any) {
    logger.error(`[broadcast] Error in broadcastAnnouncement: ${error.message}`);
    res.status(500).json({ error: error.message || 'Internal server error during broadcast.' });
  }
};

/**
 * PUT /api/admin/broadcasts/:id
 * Edits an existing broadcast message in Telegram for all recipients.
 */
export const editBroadcastAnnouncement = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const { message } = req.body;

    if (!id || typeof id !== 'string') {
      res.status(400).json({ error: 'Broadcast ID is required.' });
      return;
    }

    if (!message || typeof message !== 'string' || !message.trim()) {
      res.status(400).json({ error: 'Broadcast message cannot be empty.' });
      return;
    }

    if (message.trim().length > 4000) {
      res.status(400).json({ error: 'Broadcast message cannot exceed 4,000 characters.' });
      return;
    }

    const sender = await authenticateOwner(req);
    if (!sender) {
      res.status(401).json({
        error: 'Authentication required. Please sign in as Owner or provide Owner phone and PIN.',
      });
      return;
    }

    // Strictly enforce: Only an OWNER can edit broadcast
    if (sender.role !== 'OWNER') {
      res.status(403).json({
        error: 'Forbidden: Only an OWNER can edit broadcast announcements.',
      });
      return;
    }

    const existing = getBroadcastById(id);
    if (!existing) {
      res.status(404).json({ error: 'Broadcast announcement not found.' });
      return;
    }

    // Fetch organization name for branding
    let orgName = existing.orgName;
    if (sender.organizationId) {
      const org = await prisma.organization.findUnique({
        where: { id: sender.organizationId },
        select: { name: true },
      });
      if (org?.name) orgName = org.name;
    }

    const result = await editBroadcast(id, {
      message: message.trim(),
      senderName: sender.fullName,
      senderRole: sender.role,
      orgName,
    });

    res.status(200).json(result);
  } catch (error: any) {
    logger.error(`[broadcast] Error in editBroadcastAnnouncement: ${error.message}`);
    res.status(500).json({ error: error.message || 'Internal server error while editing broadcast.' });
  }
};

/**
 * GET /api/admin/broadcasts
 * Returns recent broadcasts for admin dashboard.
 */
export const getBroadcasts = async (req: Request, res: Response): Promise<void> => {
  try {
    const broadcasts = getBroadcastsList();
    res.status(200).json({
      success: true,
      total: broadcasts.length,
      broadcasts,
    });
  } catch (error: any) {
    logger.error(`[broadcast] Error in getBroadcasts: ${error.message}`);
    res.status(500).json({ error: error.message || 'Internal server error fetching broadcasts.' });
  }
};

/**
 * DELETE /api/admin/broadcasts/:id
 * Deletes a broadcast announcement from Telegram bot across all recipient chats and removes it from store.
 */
export const deleteBroadcastAnnouncement = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;

    if (!id || typeof id !== 'string') {
      res.status(400).json({ error: 'Broadcast ID is required.' });
      return;
    }

    const sender = await authenticateOwner(req);
    if (!sender) {
      res.status(401).json({
        error: 'Authentication required. Please sign in as Owner or provide Owner phone and PIN.',
      });
      return;
    }

    // Strictly enforce: Only an OWNER can delete broadcast
    if (sender.role !== 'OWNER') {
      res.status(403).json({
        error: 'Forbidden: Only an OWNER can delete broadcast announcements.',
      });
      return;
    }

    const existing = getBroadcastById(id);
    if (!existing) {
      res.status(404).json({ error: 'Broadcast announcement not found.' });
      return;
    }

    const result = await deleteBroadcast(id);
    res.status(200).json(result);
  } catch (error: any) {
    logger.error(`[broadcast] Error in deleteBroadcastAnnouncement: ${error.message}`);
    res.status(500).json({ error: error.message || 'Internal server error while deleting broadcast.' });
  }
};
