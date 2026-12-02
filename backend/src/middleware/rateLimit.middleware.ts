/**
 * rateLimit.middleware.ts
 *
 * In-memory rate limiter for POST /api/auth/login.
 * Tracks failed PIN attempts per phone number.
 * After MAX_ATTEMPTS failures the account is locked for LOCKOUT_MS.
 *
 * This also checks the DB-level lockedUntil field written by the login
 * controller so that a server restart doesn't reset the lockout.
 */

import { Request, Response, NextFunction } from 'express';
import prisma from '../utils/prisma';
import logger from '../utils/logger';

const MAX_ATTEMPTS  = 5;
const LOCKOUT_MS    = 15 * 60 * 1000; // 15 minutes

interface Bucket {
  attempts:   number;
  lockedUntil: number | null; // epoch ms
}

const buckets = new Map<string, Bucket>();

/** Called by the login controller after a successful PIN check. */
export function resetLoginAttempts(phone: string): void {
  buckets.delete(phone);
}

/** Called by the login controller after a failed PIN check. */
export async function recordFailedAttempt(phone: string): Promise<void> {
  const bucket = buckets.get(phone) ?? { attempts: 0, lockedUntil: null };
  bucket.attempts += 1;

  if (bucket.attempts >= MAX_ATTEMPTS) {
    bucket.lockedUntil = Date.now() + LOCKOUT_MS;
    // Persist to DB so restarts keep the lockout
    const normalizedPhone = normalizePhone(phone);
    await prisma.user.updateMany({
      where: { phone: normalizedPhone },
      data: {
        loginAttempts: bucket.attempts,
        lockedUntil:  new Date(bucket.lockedUntil),
      },
    });
    logger.warn(`[rateLimit] Account locked for phone ${phone} until ${new Date(bucket.lockedUntil).toISOString()}`);
  }

  buckets.set(phone, bucket);
}

function normalizePhone(phone: string): string {
  if (phone.startsWith('09') || phone.startsWith('07')) return '+251' + phone.substring(1);
  if (!phone.startsWith('+')) return '+' + phone;
  return phone;
}

/**
 * Express middleware — must be mounted BEFORE the login controller.
 * Reads phone from req.body.phone.
 */
export const loginRateLimit = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const phone = (req.body?.phone ?? '') as string;
  if (!phone) { next(); return; } // body validation error will be caught downstream

  const normalized = normalizePhone(phone);

  // 1. Check in-memory bucket first (fast path)
  const bucket = buckets.get(phone) ?? buckets.get(normalized);
  if (bucket?.lockedUntil && Date.now() < bucket.lockedUntil) {
    const remaining = Math.ceil((bucket.lockedUntil - Date.now()) / 60_000);
    res.status(429).json({
      error: `Too many failed attempts. Account locked for ${remaining} more minute(s).`,
    });
    return;
  }

  // 2. Fallback: check DB (covers the case after a server restart)
  try {
    const user = await prisma.user.findUnique({ where: { phone: normalized }, select: { lockedUntil: true } });
    if (user?.lockedUntil && user.lockedUntil > new Date()) {
      const remaining = Math.ceil((user.lockedUntil.getTime() - Date.now()) / 60_000);
      res.status(429).json({
        error: `Too many failed attempts. Account locked for ${remaining} more minute(s).`,
      });
      return;
    }
  } catch { /* non-critical — proceed */ }

  next();
};

/**
 * Generic in-memory sliding-window rate limiter for verification & billing endpoints.
 */
export function createRateLimiter(opts: { windowMs: number; max: number; keyPrefix: string }) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const userId = (req as any).user?.userId;
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = `${opts.keyPrefix}:${userId || ip}`;

    const entry = hits.get(key);
    if (!entry || now >= entry.resetAt) {
      hits.set(key, { count: 1, resetAt: now + opts.windowMs });
      next();
      return;
    }

    entry.count += 1;
    if (entry.count > opts.max) {
      const retrySecs = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retrySecs));
      res.status(429).json({
        error: `Too many requests. Please wait ${retrySecs} second(s) and try again.`,
      });
      return;
    }

    next();
  };
}

export const billingRateLimit = createRateLimiter({
  windowMs: 60_000,
  max: 20,
  keyPrefix: 'billing',
});

const verifyUserLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 60,
  keyPrefix: 'verify_user',
});

export function createOrgRateLimiter(opts: { windowMs: number; max: number; keyPrefix: string }) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const orgId = (req as any).user?.organizationId;
    if (!orgId) {
      next();
      return;
    }
    const key = `${opts.keyPrefix}:${orgId}`;
    const entry = hits.get(key);
    if (!entry || now >= entry.resetAt) {
      hits.set(key, { count: 1, resetAt: now + opts.windowMs });
      next();
      return;
    }

    entry.count += 1;
    if (entry.count > opts.max) {
      const retrySecs = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retrySecs));
      res.status(429).json({
        error: `Business verification rate limit exceeded. Please wait ${retrySecs} second(s) and try again.`,
      });
      return;
    }

    next();
  };
}

const verifyOrgLimiter = createOrgRateLimiter({
  windowMs: 60_000,
  max: 180,
  keyPrefix: 'verify_org',
});

export const verifyRateLimit = (req: Request, res: Response, next: NextFunction): void => {
  verifyUserLimiter(req, res, () => {
    verifyOrgLimiter(req, res, next);
  });
};
