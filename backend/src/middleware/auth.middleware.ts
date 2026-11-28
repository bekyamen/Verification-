import { Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { AuthenticatedRequest, JwtPayload } from '../types';
import prisma from '../utils/prisma';
import bcrypt from 'bcryptjs';

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret';

export const requireAuth = async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
  // Support API Key auth (for server-to-server and Admin dashboard)
  const apiKey = (req.headers['x-api-key'] || req.headers['X-API-KEY']) as string | undefined;
  const configuredApiKey = process.env.CHECK_API_KEY || 'chk_U6MoM2de6anzFROlKKToRPJvfk85MxY6FwX3DtOC';

  if (apiKey && apiKey === configuredApiKey) {
    try {
      const owner = await prisma.user.findFirst({
        where: { role: { in: ['OWNER', 'MANAGER'] }, isActive: true },
        select: { id: true, role: true, organizationId: true, branchId: true },
        orderBy: { createdAt: 'asc' },
      });

      req.user = {
        userId: owner?.id || 'admin_dashboard',
        role: 'OWNER',
        organizationId: owner?.organizationId || '',
        branchId: owner?.branchId || null,
        isApiKeyAuth: true,
      } as any;
      next();
      return;
    } catch {
      req.user = {
        userId: 'admin_dashboard',
        role: 'OWNER',
        organizationId: '',
        branchId: null,
        isApiKeyAuth: true,
      } as any;
      next();
      return;
    }
  }

  let token: string | undefined;

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.split(' ')[1];
  } else if (req.cookies && req.cookies.token) {
    token = req.cookies.token;
  }

  if (!token) {
    res.status(401).json({ error: 'Please sign in to continue.' });
    return;
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET) as JwtPayload;
    if (!payload?.userId) {
      res.status(401).json({ error: 'Session expired or invalid. Please sign in again.' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
      select: {
        id: true,
        isActive: true,
        role: true,
        organizationId: true,
        branchId: true,
      },
    });

    if (!user || !user.isActive) {
      res.status(401).json({ error: 'Account disabled' });
      return;
    }

    req.user = {
      userId: user.id,
      role: user.role,
      organizationId: user.organizationId,
      branchId: user.branchId,
    };
    next();
  } catch (error) {
    res.status(401).json({ error: 'Session expired or invalid. Please sign in again.' });
  }
};

/**
 * Ensures caller is an Admin (OWNER or MANAGER).
 * Cashiers are rejected with a clear, friendly error.
 */
export const requireAdmin = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (!req.user) {
    res.status(401).json({ error: 'Please sign in to continue.' });
    return;
  }

  if (req.user.role !== 'MANAGER' && req.user.role !== 'OWNER') {
    res.status(403).json({ error: 'This section is for business admins only.' });
    return;
  }

  next();
};

export const requireManager = requireAdmin;

/**
 * Legacy counter tablet PIN check (kept for backward compatibility).
 */
export const requireCashierPIN = async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const pin = req.headers['x-cashier-pin'] as string;
  const branchId = req.headers['x-branch-id'] as string;

  if (!pin || !branchId) {
    res.status(400).json({ error: 'Missing cashier PIN or branch ID' });
    return;
  }

  try {
    const users = await prisma.user.findMany({
      where: {
        branchId,
        role: { in: ['CASHIER', 'MANAGER', 'OWNER'] },
        pinCode: { not: null },
        isActive: true,
      }
    });

    let matchedUser = null;
    for (const user of users) {
      if (user.pinCode && await bcrypt.compare(pin, user.pinCode)) {
        matchedUser = user;
        break;
      }
    }

    if (!matchedUser) {
      res.status(401).json({ error: 'Invalid PIN' });
      return;
    }

    req.cashierId = matchedUser.id;
    if (!req.user) {
      req.user = {
        userId: matchedUser.id,
        role: matchedUser.role,
        branchId: matchedUser.branchId,
        organizationId: matchedUser.organizationId
      };
    }

    next();
  } catch (error) {
    res.status(500).json({ error: 'Authentication error' });
  }
};
