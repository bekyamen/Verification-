import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import prisma from '../utils/prisma';
import { JwtPayload } from '../types';
import { BillingCycleMonths } from '../config/plans';
import {
  adminLookupOrganization,
  adminGrantFreeVerifications,
  adminChangePlan,
  adminAdjustBalance,
  adminGetUsageStats,
  adminListPayments,
  adminApprovePayment,
  adminRejectPayment,
  adminRefundPayment,
  runPendingPaymentsRetryJob,
} from '../services/billing.service';
import { maskPhone } from '../services/paymentProofParser';
import { runMonthlyResetJob, runPackExpiryJob } from '../services/quota.service';
import { normalizePhone } from './auth.controller';

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret';

/**
 * Authorizes platform admin requests via either:
 * 1) X-Admin-Key header matching process.env.ADMIN_API_KEY
 * 2) Authenticated OWNER JWT whose phone or telegramId is in ADMIN_PHONES / ADMIN_TELEGRAM_IDS
 *    (or any OWNER in development mode if ADMIN_API_KEY/allowlists are unset).
 */
export async function requirePlatformAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  const configuredKey = (process.env.ADMIN_API_KEY || '').trim();
  const headerKey = String(req.headers['x-admin-key'] || '').trim();

  if (configuredKey && headerKey && headerKey === configuredKey) {
    (req as any).platformAdmin = { actorRole: 'SUPER_ADMIN', actorUserId: null };
    next();
    return;
  }

  const authHeader = req.headers.authorization;
  const rawToken =
    authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : req.cookies?.token;

  if (rawToken) {
    try {
      const payload = jwt.verify(rawToken, JWT_SECRET) as JwtPayload;
      if (payload?.userId) {
        const user = await prisma.user.findUnique({
          where: { id: payload.userId },
          select: { id: true, role: true, phone: true, telegramId: true },
        });
        if (user && user.role === 'OWNER') {
          const allowedPhones = (process.env.ADMIN_PHONES || '')
            .split(',')
            .map((p) => normalizePhone(p.trim()))
            .filter(Boolean);
          const allowedTgIds = (process.env.ADMIN_TELEGRAM_IDS || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);

          const hasAllowlist = allowedPhones.length > 0 || allowedTgIds.length > 0;
          const phoneMatch = allowedPhones.includes(normalizePhone(user.phone));
          const tgMatch = user.telegramId ? allowedTgIds.includes(user.telegramId.toString()) : false;

          if (phoneMatch || tgMatch || (!hasAllowlist && !configuredKey)) {
            (req as any).platformAdmin = {
              actorRole: 'SUPER_ADMIN',
              actorUserId: user.id,
              actorTelegramId: user.telegramId ?? null,
            };
            next();
            return;
          }
        }
      }
    } catch {
      // fall through to 401/403
    }
  }

  res.status(403).json({ error: 'Platform admin authorization required.' });
}

const grantSchema = z.object({
  organizationId: z.string().min(1),
  credits: z.number().int().positive().max(100000),
  reason: z.string().trim().max(250).optional(),
});

const adminPlanSchema = z.object({
  organizationId: z.string().min(1),
  planCode: z.enum(['FREE', 'LITE', 'BASIC', 'BUSINESS']),
  billingCycleMonths: z.union([z.literal(1), z.literal(3), z.literal(12)]).optional(),
});

const adjustSchema = z.object({
  organizationId: z.string().min(1),
  delta: z.number().int().refine((n) => n !== 0, 'Delta cannot be 0'),
  reason: z.string().trim().max(250).optional(),
});

export const getAdminBillingStats = async (_req: Request, res: Response): Promise<void> => {
  try {
    const stats = await adminGetUsageStats();
    res.status(200).json(stats);
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to load usage stats', details: err.message });
  }
};

export const getAdminBillingUsers = async (req: Request, res: Response): Promise<void> => {
  try {
    const q = String(req.query.q || '').trim();
    if (q) {
      const found = await adminLookupOrganization(q);
      if (!found) {
        res.status(404).json({ error: 'User or organization not found.' });
        return;
      }
      res.status(200).json({
        match: {
          ...found,
          organization: {
            ...found.organization,
            phone: maskPhone(found.organization.phone),
            users: found.organization.users.map((u: any) => ({
              ...u,
              phone: maskPhone(u.phone),
              telegramId: u.telegramId ? u.telegramId.toString() : null,
            })),
          },
        },
      });
      return;
    }

    const orgs = await prisma.organization.findMany({
      orderBy: { createdAt: 'desc' },
      take: 30,
      include: {
        subscription: true,
        users: {
          where: { role: { not: 'CASHIER' } },
          take: 1,
          select: { id: true, fullName: true, phone: true, telegramId: true, isFlaggedAbuse: true },
        },
      },
    });

    const items = orgs.map((o) => ({
      organizationId: o.id,
      organizationName: o.name,
      phone: maskPhone(o.phone),
      owner: o.users[0]
        ? {
            ...o.users[0],
            phone: maskPhone(o.users[0].phone),
            telegramId: o.users[0].telegramId ? o.users[0].telegramId.toString() : null,
          }
        : null,
      planCode: o.subscription?.planCode ?? 'FREE',
      monthlyAllowance: o.subscription?.monthlyAllowance ?? 15,
      usedInPeriod: o.subscription?.usedInPeriod ?? 0,
      monthlyResetAt: o.subscription?.monthlyResetAt ?? null,
    }));

    res.status(200).json({ organizations: items });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to list billing users', details: err.message });
  }
};

export const postAdminGrantCredits = async (req: Request, res: Response): Promise<void> => {
  try {
    const parsed = grantSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' });
      return;
    }
    const actor = (req as any).platformAdmin || {};
    const balance = await adminGrantFreeVerifications({
      actorUserId: actor.actorUserId ?? null,
      actorTelegramId: actor.actorTelegramId ?? null,
      organizationId: parsed.data.organizationId,
      credits: parsed.data.credits,
      reason: parsed.data.reason,
    });
    res.status(200).json({ message: 'Free verifications granted.', balance });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
};

export const postAdminChangePlan = async (req: Request, res: Response): Promise<void> => {
  try {
    const parsed = adminPlanSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' });
      return;
    }
    const actor = (req as any).platformAdmin || {};
    const balance = await adminChangePlan({
      actorUserId: actor.actorUserId ?? null,
      actorTelegramId: actor.actorTelegramId ?? null,
      organizationId: parsed.data.organizationId,
      planCode: parsed.data.planCode,
      billingCycleMonths: (parsed.data.billingCycleMonths ?? 1) as BillingCycleMonths,
    });
    res.status(200).json({ message: 'Plan updated.', balance });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
};

export const postAdminAdjustBalance = async (req: Request, res: Response): Promise<void> => {
  try {
    const parsed = adjustSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' });
      return;
    }
    const actor = (req as any).platformAdmin || {};
    const balance = await adminAdjustBalance({
      actorUserId: actor.actorUserId ?? null,
      actorTelegramId: actor.actorTelegramId ?? null,
      organizationId: parsed.data.organizationId,
      delta: parsed.data.delta,
      reason: parsed.data.reason,
    });
    res.status(200).json({ message: 'Balance adjusted.', balance });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
};

export const postAdminRunJobs = async (_req: Request, res: Response): Promise<void> => {
  try {
    const [resetRes, expiryRes, retryRes] = await Promise.all([
      runMonthlyResetJob(),
      runPackExpiryJob(),
      runPendingPaymentsRetryJob(),
    ]);
    res.status(200).json({ reset: resetRes, expiry: expiryRes, paymentRetries: retryRes });
  } catch (err: any) {
    res.status(500).json({ error: 'Job execution failed', details: err.message });
  }
};

export const getAdminBillingPayments = async (req: Request, res: Response): Promise<void> => {
  try {
    const status = req.query.status ? String(req.query.status) : undefined;
    const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 50;
    const payments = await adminListPayments({ status, limit });
    res.status(200).json({ payments });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to load billing payments', details: err.message });
  }
};

export const postAdminApprovePayment = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id || '').trim();
    const note = req.body?.note ? String(req.body.note).trim() : undefined;
    const actor = (req as any).adminActor as JwtPayload | undefined;
    const result = await adminApprovePayment({
      paymentId: id,
      actorUserId: actor?.userId,
      note,
    });
    if (!result.ok) {
      res.status(result.statusCode).json({ error: result.message });
      return;
    }
    res.status(200).json({ message: 'Payment approved and package activated.', balance: result.balance });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to approve payment', details: err.message });
  }
};

export const postAdminRejectPayment = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id || '').trim();
    const reason = String(req.body?.reason || '').trim() || 'Rejected by platform admin';
    const actor = (req as any).adminActor as JwtPayload | undefined;
    const result = await adminRejectPayment({
      paymentId: id,
      actorUserId: actor?.userId,
      reason,
    });
    if (!result.ok) {
      res.status(result.statusCode).json({ error: result.message });
      return;
    }
    res.status(200).json({ message: 'Payment rejected.' });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to reject payment', details: err.message });
  }
};

export const postAdminRefundPayment = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id || '').trim();
    const reason = String(req.body?.reason || '').trim() || 'Refunded by platform admin';
    const actor = (req as any).adminActor as JwtPayload | undefined;
    const result = await adminRefundPayment({
      paymentId: id,
      actorUserId: actor?.userId,
      reason,
    });
    if (!result.ok) {
      res.status(result.statusCode).json({ error: result.message });
      return;
    }
    res.status(200).json({ message: 'Payment refunded and balance adjusted.', balance: result.balance });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to refund payment', details: err.message });
  }
};
