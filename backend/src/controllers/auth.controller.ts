import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { registerSchema, loginSchema, cashierLoginSchema } from '../validators/auth.validator';
import prisma from '../utils/prisma';
import { Role } from '@prisma/client';
import { AuthenticatedRequest, JwtPayload } from '../types';
import { recordFailedAttempt, resetLoginAttempts } from '../middleware/rateLimit.middleware';
import { verifyInitData } from './miniapp.controller';
import logger from '../utils/logger';
import { clearUserContextCache } from '../telegram/bot';
import { ensureSubscriptionInTx } from '../services/quota.service';

const JWT_SECRET = process.env.JWT_SECRET || 'fallback_secret';
const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
};

// Normalize Ethiopian phone numbers to standard E.164 (+251...)
export const normalizePhone = (phone: string): string => {
  if (!phone) return '';
  const cleaned = phone.trim().replace(/[\s\-()]/g, '');
  if (cleaned.startsWith('09') || cleaned.startsWith('07')) {
    return '+251' + cleaned.substring(1);
  }
  if (cleaned.startsWith('251') && !cleaned.startsWith('+')) {
    return '+' + cleaned;
  }
  if ((cleaned.startsWith('9') || cleaned.startsWith('7')) && cleaned.length === 9) {
    return '+251' + cleaned;
  }
  if (!cleaned.startsWith('+')) {
    return '+' + cleaned;
  }
  return cleaned;
};

/**
 * POST /api/auth/register
 * Passwordless new-user registration for Business or Personal accounts.
 * Authenticated via Telegram initData and bot-verified contact.
 */
export const register = async (req: Request, res: Response): Promise<void> => {
  try {
    const validatedData = registerSchema.parse(req.body);

    // 1. Cryptographically validate initData using HMAC-SHA256 and BOT_TOKEN
    let parsed: any;
    if (process.env.NODE_ENV === 'development' && validatedData.initData === 'dev_bypass') {
      parsed = { user: { id: 999999999, first_name: 'Dev User' } };
    } else {
      try {
        parsed = verifyInitData(validatedData.initData);
      } catch (err: any) {
        logger.warn(`[register] Cryptographic validation failed: ${err.message}`);
        res.status(401).json({ error: 'Invalid or expired Telegram session: ' + err.message });
        return;
      }
    }

    if (!parsed.user?.id) {
      res.status(400).json({ error: 'No Telegram user found in signed session' });
      return;
    }

    const telegramUserId = BigInt(parsed.user.id);

    // 2. Extract and normalize phone number
    const rawPhone = validatedData.phone || req.body.contact?.phone_number;
    if (!rawPhone) {
      res.status(400).json({ error: 'Phone number is required' });
      return;
    }

    const normalizedPhone = normalizePhone(rawPhone);

    // Record verified contact in telegram_contacts table
    await prisma.telegramContact.upsert({
      where: { telegramUserId },
      update: {
        phoneNumber: normalizedPhone,
        firstName: req.body.contact?.first_name || parsed.user.first_name || null,
        lastName: req.body.contact?.last_name || parsed.user.last_name || null,
      },
      create: {
        telegramUserId,
        phoneNumber: normalizedPhone,
        firstName: req.body.contact?.first_name || parsed.user.first_name || null,
        lastName: req.body.contact?.last_name || parsed.user.last_name || null,
      },
    }).catch(() => {});

    // 3. Prevent duplicate non-cashier accounts by phone number OR Telegram identity.
    // Cashiers are created by admins and must never block new admin registrations.
    const withoutPlus = normalizedPhone.replace(/^\+/, '');
    const localFormat = normalizedPhone.startsWith('+251') ? '0' + normalizedPhone.slice(4) : null;
    const phoneCandidates = [normalizedPhone, withoutPlus];
    if (localFormat) phoneCandidates.push(localFormat);

    const duplicateUser = await prisma.user.findFirst({
      where: {
        role: { not: 'CASHIER' },
        OR: [
          { phone: { in: phoneCandidates } },
          { telegramId: telegramUserId },
          { telegramUserId },
        ],
      },
    });

    if (duplicateUser) {
      const phoneMatched = phoneCandidates.includes(duplicateUser.phone);
      res.status(409).json({
        error: phoneMatched
          ? 'This phone number is already registered. Please sign in.'
          : 'Account already exists. Please sign in.',
      });
      return;
    }

    // 5. Role mapping and setup: all self-registered users get the admin (OWNER) role.
    // Cashiers are only created by an admin and log in with their admin-created password.
    const isBusiness = validatedData.accountType === 'business';
    const role: Role = 'OWNER';
    const businessName = isBusiness ? validatedData.businessName!.trim() : null;
    const branchCount = isBusiness
      ? validatedData.branchCount!
      : (validatedData.branchCount ?? null);

    const orgName = isBusiness ? businessName! : `Personal - ${validatedData.fullName}`;

    let newUser: any;
    let createdOrg: any;

    await prisma.$transaction(async (tx) => {
      // Detach any stale Telegram identity from cashier rows so it cannot cause a unique conflict
      await tx.user.updateMany({
        where: {
          role: 'CASHIER',
          OR: [
            { telegramId: telegramUserId },
            { telegramUserId },
          ],
        },
        data: {
          telegramId: null,
          telegramUserId: null,
        },
      });

      // Remove any orphaned organization that owns this phone without an admin/non-cashier user
      const existingOrg = await tx.organization.findUnique({
        where: { phone: normalizedPhone },
        include: {
          users: {
            where: { role: { not: 'CASHIER' } },
            select: { id: true },
          },
        },
      });
      if (existingOrg && existingOrg.users.length === 0) {
        await tx.organization.delete({ where: { id: existingOrg.id } });
      }

      createdOrg = await tx.organization.create({
        data: {
          name: orgName,
          phone: normalizedPhone,
        },
      });

      newUser = await tx.user.create({
        data: {
          fullName: validatedData.fullName,
          phone: normalizedPhone,
          passwordHash: null,
          pinCode: null,
          role,
          accountType: validatedData.accountType,
          businessName,
          branchCount,
          declaredBranchCount: branchCount,
          telegramId: telegramUserId,
          telegramUserId,
          organizationId: createdOrg.id,
          branchId: null,
        },
      });

      if ((tx as any).subscription) {
        await ensureSubscriptionInTx(tx, createdOrg.id, {
          ownerUserId: newUser.id,
          telegramUserId,
          normalizedPhone,
        });
      }
    });

    if (!newUser) {
      res.status(500).json({ error: 'Failed to create account. Please try again.' });
      return;
    }

    clearUserContextCache(telegramUserId);

    // 6. Issue 7-day session JWT token
    const payload: JwtPayload = {
      userId: newUser.id,
      role: newUser.role,
      organizationId: newUser.organizationId,
      branchId: null,
    };

    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });
    res.cookie('token', token, COOKIE_OPTIONS);

    const isAdmin = newUser.role === 'OWNER' || newUser.role === 'MANAGER';

    logger.info(`[register] Passwordless registration completed for ${newUser.fullName} (${newUser.role}, ${newUser.accountType})`);

    res.status(201).json({
      message: 'Account created successfully',
      token,
      user: {
        id: newUser.id,
        fullName: newUser.fullName,
        phone: newUser.phone,
        role: newUser.role,
        isAdmin,
        accountType: newUser.accountType,
        businessName: newUser.businessName,
        branchCount: newUser.branchCount,
        declaredBranchCount: newUser.declaredBranchCount,
        organizationId: newUser.organizationId,
        organizationName: createdOrg.name,
        branchId: null,
        branchName: null,
        telegramLinked: true,
        needsBranchSetup: isBusiness || (branchCount !== null && branchCount >= 1),
      },
    });
  } catch (error: any) {
    if (error.code === 'P2002' || error.message?.includes('P2002')) {
      res.status(409).json({ error: 'Account already exists. Please sign in.' });
      return;
    }
    const msg = error.errors?.[0]?.message || error.message || 'Validation failed';
    res.status(400).json({ error: msg });
  }
};

/**
 * POST /api/auth/login
 * Admin logs in with phone + 4-digit PIN.
 */
export const login = async (req: Request, res: Response): Promise<void> => {
  try {
    const validatedData = loginSchema.parse(req.body);
    const normalizedPhone = normalizePhone(validatedData.phone);

    const user = await prisma.user.findUnique({
      where: { phone: normalizedPhone },
      include: {
        organization: { select: { id: true, name: true } },
        branch: { select: { id: true, name: true } },
      },
    });

    if (!user) {
      await recordFailedAttempt(validatedData.phone);
      res.status(401).json({ error: 'Invalid phone or PIN' });
      return;
    }

    // Check if account is locked
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      const remainingMinutes = Math.ceil((user.lockedUntil.getTime() - Date.now()) / 60000);
      res.status(429).json({
        error: `Account is temporarily locked. Please try again in ${remainingMinutes} minute(s).`,
      });
      return;
    }

    if (!user.passwordHash) {
      res.status(401).json({ error: 'This account uses passwordless Telegram authentication. Please sign in via Telegram.' });
      return;
    }

    const isMatch = await bcrypt.compare(validatedData.pinCode, user.passwordHash);
    if (!isMatch) {
      await recordFailedAttempt(validatedData.phone);
      res.status(401).json({ error: 'Invalid phone or PIN' });
      return;
    }

    // Reset lockout counters on success
    resetLoginAttempts(validatedData.phone);
    if (user.loginAttempts > 0 || user.lockedUntil !== null) {
      await prisma.user.update({
        where: { id: user.id },
        data: { loginAttempts: 0, lockedUntil: null },
      });
    }

    // Safely link Telegram identity if logged in from Telegram (non-cashier accounts)
    if (user.role !== 'CASHIER' && req.body.initData && typeof req.body.initData === 'string') {
      try {
        const parsed = verifyInitData(req.body.initData);
        if (parsed.user?.id) {
          const telegramId = BigInt(parsed.user.id);
          const conflict = await prisma.user.findUnique({
            where: { telegramId },
            select: { id: true, fullName: true, role: true },
          });
          if (conflict && conflict.id !== user.id && conflict.role !== 'CASHIER') {
            logger.warn(`[auth] Telegram ID ${telegramId} already linked to ${conflict.fullName}; cannot re-link to ${user.fullName}`);
          } else {
            if (conflict && conflict.id !== user.id && conflict.role === 'CASHIER') {
              await prisma.user.update({
                where: { id: conflict.id },
                data: { telegramId: null, telegramUserId: null },
              });
            }
            await prisma.user.update({
              where: { id: user.id },
              data: { telegramId },
            });
            clearUserContextCache(telegramId);
            logger.info(`[auth] Successfully linked Telegram ID ${telegramId} to ${user.fullName}`);
          }
        }
      } catch (err: any) {
        logger.warn(`[auth] Invalid initData during login: ${err.message}`);
      }
    }

    const payload: JwtPayload = {
      userId: user.id,
      role: user.role,
      organizationId: user.organizationId,
      branchId: user.branchId,
    };

    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });
    const isAdmin = user.role === 'OWNER' || user.role === 'MANAGER';

    res.cookie('token', token, COOKIE_OPTIONS);
    res.status(200).json({
      message: 'Login successful',
      token,
      user: {
        id: user.id,
        fullName: user.fullName,
        phone: user.phone,
        role: user.role,
        isAdmin,
        organizationId: user.organizationId,
        organizationName: user.organization?.name,
        branchId: user.branchId,
        branchName: user.branch?.name,
      },
    });
  } catch (error: any) {
    const msg = error.errors?.[0]?.message || error.message || 'Validation failed';
    res.status(400).json({ error: msg });
  }
};

/**
 * POST /api/auth/cashier-login
 * Cashier logs in with password.
 * Password is required; fullName and branchId are optional for disambiguation.
 */
export const cashierPasswordLogin = async (req: Request, res: Response): Promise<void> => {
  try {
    const parsed = cashierLoginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Password is required' });
      return;
    }

    const { password, fullName, branchId } = parsed.data;

    const now = new Date();
    const whereClause: any = {
      role: 'CASHIER',
      passwordHash: { not: '' },
      OR: [
        { lockedUntil: null },
        { lockedUntil: { lte: now } },
      ],
    };

    if (branchId) {
      whereClause.branchId = branchId;
    }

    const candidates = await prisma.user.findMany({
      where: whereClause,
      include: {
        organization: { select: { id: true, name: true } },
        branch: { select: { id: true, name: true } },
      },
    });

    if (candidates.length === 0) {
      res.status(401).json({ error: 'Wrong password, try again.' });
      return;
    }

    // If fullName provided, prioritize cashiers whose name matches
    let pool = candidates;
    if (fullName && fullName.trim().length >= 2) {
      const term = fullName.trim().toLowerCase();
      const narrowed = candidates.filter((u) => u.fullName.toLowerCase().includes(term));
      if (narrowed.length > 0) {
        pool = narrowed;
      }
    }

    let matched: typeof candidates[number] | null = null;
    for (const u of pool) {
      if (u.passwordHash && (await bcrypt.compare(password, u.passwordHash))) {
        matched = u;
        break;
      }
    }

    // Fallback to checking the rest if prioritized pool didn't match
    if (!matched && pool !== candidates) {
      for (const u of candidates) {
        if (u.passwordHash && (await bcrypt.compare(password, u.passwordHash))) {
          matched = u;
          break;
        }
      }
    }

    if (!matched) {
      res.status(401).json({ error: 'Wrong password, try again.' });
      return;
    }

    // Do NOT link Telegram identity to cashier accounts on password login:
    // cashiers authenticate strictly via their admin-created password and must not
    // claim the device's Telegram ID (which would block admin sign-in or registration).

    const payload: JwtPayload = {
      userId: matched.id,
      role: matched.role,
      organizationId: matched.organizationId,
      branchId: matched.branchId,
    };

    // 8-hour token for a work shift
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '8h' });

    const cashierInfo = {
      id: matched.id,
      fullName: matched.fullName,
      role: matched.role,
      isAdmin: false,
      branchId: matched.branchId,
      branchName: matched.branch?.name,
      organizationId: matched.organizationId,
      organizationName: matched.organization?.name,
    };

    res.cookie('token', token, COOKIE_OPTIONS);
    res.status(200).json({
      message: 'Login successful',
      token,
      cashier: cashierInfo,
      user: cashierInfo,
    });
  } catch (error: any) {
    res.status(500).json({ error: 'Authentication error', details: error.message });
  }
};

/**
 * GET /api/auth/me
 * Returns profile of the logged-in user (Admin or Cashier).
 */
export const getMe = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ error: 'Please sign in to continue.' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        organization: { select: { id: true, name: true, phone: true } },
        branch: { select: { id: true, name: true } },
      },
    });

    if (!user) {
      res.status(404).json({ error: 'User account not found.' });
      return;
    }

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      res.status(401).json({ error: 'This account has been disabled. Please sign in again.' });
      return;
    }

    let effectiveRole = user.role;
    if (effectiveRole === 'USER') {
      await prisma.user.update({
        where: { id: user.id },
        data: { role: 'OWNER' },
      }).catch(() => {});
      effectiveRole = 'OWNER';
    }

    const isAdmin = effectiveRole === 'OWNER' || effectiveRole === 'MANAGER';
    let accountsCount = 0;
    let cashiersCount = 0;
    let actualBranchesCount = 0;

    if (isAdmin) {
      [accountsCount, cashiersCount, actualBranchesCount] = await Promise.all([
        prisma.bankSettlementAccount.count({ where: { organizationId: user.organizationId } }),
        prisma.user.count({ where: { organizationId: user.organizationId, role: 'CASHIER' } }),
        typeof (prisma as any).branch?.count === 'function'
          ? prisma.branch.count({
              where: {
                organizationId: user.organizationId,
                archivedAt: null,
                OR: [{ userId: user.id }, { userId: null }],
              },
            })
          : Promise.resolve(user.branchCount ?? 0),
      ]);
    }

    const cleanPhone = user.phone.startsWith('CASHIER-') ? null : user.phone;

    res.status(200).json({
      user: {
        id: user.id,
        fullName: user.fullName,
        phone: cleanPhone,
        role: effectiveRole,
        isAdmin,
        accountType: user.accountType,
        businessName: user.businessName,
        organizationId: user.organizationId,
        organizationName: user.organization.name,
        branchId: user.branchId,
        branchName: user.branch?.name ?? null,
        branchCount: isAdmin ? (actualBranchesCount > 0 ? actualBranchesCount : user.branchCount) : undefined,
        declaredBranchCount: user.declaredBranchCount ?? user.branchCount ?? null,
        telegramLinked: user.telegramId !== null,
        accountsCount: isAdmin ? accountsCount : undefined,
        cashiersCount: isAdmin ? cashiersCount : undefined,
      },
    });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to fetch user profile', details: error.message });
  }
};

/**
 * POST /api/auth/logout
 * Signs out current user by clearing the auth cookie and invalidating sessions.
 */
export const logout = async (req: Request, res: Response): Promise<void> => {
  try {
    // 1. Invalidate HttpOnly auth cookie thoroughly
    const { maxAge, ...clearOptions } = COOKIE_OPTIONS;
    res.clearCookie('token', { ...clearOptions, path: '/', expires: new Date(0) });
    res.clearCookie('token', { path: '/' });
    res.clearCookie('token');

    // 2. Invalidate any cached Telegram bot session context if token/user is present
    let userId: string | undefined = (req as AuthenticatedRequest).user?.userId;
    if (!userId) {
      const authHeader = req.headers.authorization;
      const rawToken =
        authHeader && authHeader.startsWith('Bearer ')
          ? authHeader.split(' ')[1]
          : req.cookies?.token;
      if (rawToken) {
        try {
          const decoded = jwt.verify(rawToken, JWT_SECRET) as JwtPayload;
          userId = decoded?.userId;
        } catch {
          // Token may be invalid/expired, ignore
        }
      }
    }

    if (userId) {
      // Clear user context cache from Telegram bot if telegramId is linked
      try {
        const user = await prisma.user.findUnique({
          where: { id: userId },
          select: { role: true, telegramId: true, telegramUserId: true },
        });
        if (user?.telegramId) {
          clearUserContextCache(user.telegramId);
        }
        if (user?.telegramUserId) {
          clearUserContextCache(user.telegramUserId);
        }

        // Always unlink Telegram identity for cashiers on sign-out, or when explicitly requested
        const shouldUnlink =
          user?.role === 'CASHIER' ||
          (req.body as any)?.unlinkTelegram === true ||
          (req.query as any)?.unlinkTelegram === 'true';

        if (user && shouldUnlink && (user.telegramId !== null || user.telegramUserId !== null)) {
          await prisma.user.update({
            where: { id: userId },
            data: {
              telegramId: null,
              ...(user.role === 'CASHIER' ? { telegramUserId: null } : {}),
            },
          });
          logger.info(`[auth] Unlinked Telegram identity for userId=${userId} (${user.role}) on logout`);
        }
      } catch (err: any) {
        logger.warn(`[auth] logout: failed to clear bot context: ${err.message}`);
      }
    }

    res.status(200).json({ message: 'Signed out successfully' });
  } catch (error: any) {
    logger.error(`[auth] logout error: ${error.message}`);
    res.status(500).json({ error: 'Failed to sign out', details: error.message });
  }
};

/**
 * POST /api/auth/cashier-token
 * Legacy PIN-based cashier login (counter tablet shift start).
 */
export const cashierLogin = async (req: Request, res: Response): Promise<void> => {
  try {
    const { pin, branchId } = req.body as { pin?: string; branchId?: string };

    if (!pin || !branchId) {
      res.status(400).json({ error: 'pin and branchId are required.' });
      return;
    }

    const users = await prisma.user.findMany({
      where: {
        branchId,
        role: { in: ['CASHIER', 'MANAGER', 'OWNER'] },
        pinCode: { not: null },
      },
    });

    if (users.length === 0) {
      res.status(401).json({ error: 'Invalid PIN or branch.' });
      return;
    }

    let matched: typeof users[number] | null = null;
    for (const u of users) {
      if (u.pinCode && (await bcrypt.compare(pin, u.pinCode))) {
        matched = u;
        break;
      }
    }

    if (!matched) {
      res.status(401).json({ error: 'Invalid PIN.' });
      return;
    }

    const payload: JwtPayload = {
      userId: matched.id,
      role: matched.role,
      organizationId: matched.organizationId,
      branchId: matched.branchId,
    };

    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '8h' });

    res.status(200).json({
      message: 'Login successful',
      token,
      cashier: {
        id: matched.id,
        fullName: matched.fullName,
        role: matched.role,
      },
    });
  } catch (error: any) {
    res.status(500).json({ error: 'Authentication error', details: error.message });
  }
};

/**
 * POST /api/auth/telegram-login
 * Passwordless sign-in for existing users and admins via Telegram-registered phone number.
 * Validates Telegram initData cryptographic HMAC-SHA256 signature, matches phone,
 * and issues JWT session without requiring a password.
 */
export const telegramPhoneLogin = async (req: Request, res: Response): Promise<void> => {
  try {
    const { initData, contact, phone } = req.body as {
      initData?: string;
      contact?: {
        phone_number?: string;
        first_name?: string;
        last_name?: string;
        user_id?: number | string;
      };
      phone?: string;
    };

    if (!initData) {
      res.status(400).json({ error: 'initData is required for Telegram phone sign-in' });
      return;
    }

    // 1. Cryptographically validate initData using HMAC-SHA256 and BOT_TOKEN
    let parsed: any;
    if (process.env.NODE_ENV === 'development' && initData === 'dev_bypass') {
      parsed = { user: { id: 999999999, first_name: 'Dev User' } };
    } else {
      try {
        parsed = verifyInitData(initData);
      } catch (err: any) {
        logger.warn(`[telegram-login] Cryptographic validation failed: ${err.message}`);
        res.status(401).json({ error: 'Invalid or expired Telegram session: ' + err.message });
        return;
      }
    }

    if (!parsed.user?.id) {
      res.status(400).json({ error: 'No Telegram user found in signed initData' });
      return;
    }

    const telegramUserId = BigInt(parsed.user.id);

    // 2. Fast 1-tap lookup: check if a non-cashier user already exists by verified Telegram identity
    let user = await prisma.user.findFirst({
      where: {
        role: { not: 'CASHIER' },
        OR: [
          { telegramId: telegramUserId },
          { telegramUserId },
        ],
      },
      include: {
        organization: { select: { id: true, name: true } },
        branch: { select: { id: true, name: true } },
        _count: { select: { createdAccounts: true } },
      },
    });

    // If not yet linked by Telegram ID, check if phone number was provided (or recorded in telegram_contacts) to link
    let rawPhone = contact?.phone_number || phone;
    if (!user && !rawPhone) {
      const tgContact = await prisma.telegramContact.findUnique({
        where: { telegramUserId },
        select: { phoneNumber: true },
      }).catch(() => null);
      if (tgContact?.phoneNumber) {
        rawPhone = tgContact.phoneNumber;
      }
    }

    let normalizedPhone = '';
    if (!user && rawPhone) {
      if (contact?.user_id && BigInt(contact.user_id) !== telegramUserId) {
        logger.warn(`[telegram-login] User ID mismatch: contact.user_id=${contact.user_id} vs initData.user.id=${telegramUserId}`);
        res.status(403).json({ error: 'Shared contact does not match the current Telegram user session' });
        return;
      }

      normalizedPhone = normalizePhone(rawPhone);
      const withoutPlus = normalizedPhone.replace(/^\+/, '');
      const localFormat = normalizedPhone.startsWith('+251') ? '0' + normalizedPhone.slice(4) : null;
      const phoneCandidates = [normalizedPhone, withoutPlus];
      if (localFormat) phoneCandidates.push(localFormat);

      user = await prisma.user.findFirst({
        where: {
          role: { not: 'CASHIER' },
          phone: { in: phoneCandidates },
        },
        include: {
          organization: { select: { id: true, name: true } },
          branch: { select: { id: true, name: true } },
          _count: { select: { createdAccounts: true } },
        },
      });
    }

    // If not registered yet, return clear 404
    if (!user) {
      logger.info(`[telegram-login] Unregistered Telegram user attempted login: ${telegramUserId}`);
      res.status(404).json({
        error: 'Account not found. Please register first.',
        notFound: true,
        needsRegistration: true,
        phone: normalizedPhone || undefined,
        telegramUser: parsed.user,
      });
      return;
    }

    // 5. Ensure legacy self-registered USER accounts are promoted to OWNER (admin)
    let effectiveRole = user.role;
    if (effectiveRole === 'USER') {
      await prisma.user.update({
        where: { id: user.id },
        data: { role: 'OWNER' },
      }).catch(() => {});
      effectiveRole = 'OWNER';
    }

    // 6. Update linked telegramId on user record if missing or updated
    if (user.telegramId !== telegramUserId) {
      try {
        await prisma.user.updateMany({
          where: {
            role: 'CASHIER',
            telegramId: telegramUserId,
          },
          data: { telegramId: null, telegramUserId: null },
        });
        await prisma.user.update({
          where: { id: user.id },
          data: { telegramId: telegramUserId },
        });
        clearUserContextCache(telegramUserId);
      } catch (err: any) {
        logger.warn(`[telegram-login] Could not update telegramId for user ${user.id}: ${err.message}`);
      }
    }

    // 7. Reset any failed login attempts
    await resetLoginAttempts(user.id);

    // 8. Issue 7-day session JWT token
    const payload: JwtPayload = {
      userId: user.id,
      role: effectiveRole,
      organizationId: user.organizationId,
      branchId: user.branchId,
    };
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });

    // Set HttpOnly auth cookie
    res.cookie('token', token, COOKIE_OPTIONS);

    const isAdmin = effectiveRole === 'OWNER' || effectiveRole === 'MANAGER';

    logger.info(`[telegram-login] Passwordless login successful for ${user.fullName} (${effectiveRole}) via phone=${normalizedPhone}`);

    res.status(200).json({
      message: `Welcome back, ${user.fullName.split(' ')[0]}!`,
      token,
      user: {
        id: user.id,
        fullName: user.fullName,
        phone: user.phone,
        role: effectiveRole,
        isAdmin,
        accountType: user.accountType,
        businessName: user.businessName,
        organizationId: user.organizationId,
        organizationName: user.organization?.name,
        branchId: user.branchId,
        branchName: user.branch?.name ?? null,
        branchCount: user.branchCount,
        declaredBranchCount: user.declaredBranchCount ?? user.branchCount ?? null,
        telegramLinked: true,
        accountsCount: user._count?.createdAccounts ?? 0,
      },
    });
  } catch (error: any) {
    logger.error(`[telegram-login] Error: ${error.message}`);
    res.status(500).json({ error: 'Failed to authenticate via Telegram phone', details: error.message });
  }
};
