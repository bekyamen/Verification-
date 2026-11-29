import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import prisma from '../utils/prisma';
import logger from '../utils/logger';
import { sendBroadcast } from '../services/broadcast.service';
import { normalizePhone } from './auth.controller';
import { JwtPayload } from '../types';

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret';

/**
 * POST /api/admin/broadcast
 * Broadcasts an announcement from an OWNER to registered staff (admins & cashiers) on Telegram.
 */
export const broadcastAnnouncement = async (req: Request, res: Response): Promise<void> => {
  try {
    const { message, targetAudience, phone, pinCode, password } = req.body;

    if (!message || typeof message !== 'string' || !message.trim()) {
      res.status(400).json({ error: 'Broadcast message cannot be empty.' });
      return;
    }

    if (message.trim().length > 4000) {
      res.status(400).json({ error: 'Broadcast message cannot exceed 4,000 characters.' });
      return;
    }

    // 1. Authenticate sender: must be an OWNER
    let sender: { id: string; fullName: string; role: string; organizationId: string } | null = null;

    // Check Bearer token first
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
            sender = user;
          }
        }
      } catch {
        // Token invalid, will fall back to phone/PIN if provided
      }
    }

    // If no token or token invalid, check phone & pinCode / password credentials
    if (!sender && phone && (pinCode || password)) {
      const normalized = normalizePhone(phone);
      const user = await prisma.user.findUnique({
        where: { phone: normalized },
        select: { id: true, fullName: true, role: true, organizationId: true, passwordHash: true },
      });
      if (user && user.passwordHash) {
        const pinToTest = pinCode || password;
        const isMatch = await bcrypt.compare(pinToTest, user.passwordHash);
        if (isMatch) {
          sender = {
            id: user.id,
            fullName: user.fullName,
            role: user.role,
            organizationId: user.organizationId,
          };
        }
      }
    }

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

    // 2. Fetch organization name for message header/footer
    let orgName: string | undefined;
    if (sender.organizationId) {
      const org = await prisma.organization.findUnique({
        where: { id: sender.organizationId },
        select: { name: true },
      });
      orgName = org?.name;
    }

    // 3. Dispatch broadcast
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
