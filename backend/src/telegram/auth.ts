/**
 * auth.ts — Telegram user lookup & permissions
 *
 * Resolves registered users directly from the database by their Telegram ID.
 * Multi-tenant: Each user operates under their own organization and branch.
 */

import prisma from '../utils/prisma';

export interface TelegramUserContext {
  userId: string;
  fullName: string;
  phone: string;
  role: string;
  isAdmin: boolean;
  organizationId: string;
  organizationName: string;
  branchId: string | null;
  branchName: string | null;
  telegramId: bigint;
  singleProvider?: string;
}

/**
 * Find registered user by their Telegram ID.
 * Returns their business, branch, and role context.
 */
export async function getRegisteredUser(fromId: number | bigint | undefined): Promise<TelegramUserContext | null> {
  if (!fromId) return null;
  try {
    const user = await prisma.user.findFirst({
      where: { telegramId: BigInt(fromId) },
      include: {
        organization: {
          include: {
            branches: {
              where: { archivedAt: null },
              orderBy: { createdAt: 'asc' },
              take: 1,
            },
            bankSettlementAccounts: {
              where: { isActive: true },
              select: { bankName: true },
            },
          },
        },
        branch: true,
      },
    });

    if (!user) return null;
    if (user.lockedUntil && user.lockedUntil > new Date()) return null;

    let branchId = user.branch && !(user.branch as any).archivedAt ? user.branchId : null;
    let branchName = branchId ? (user.branch?.name ?? null) : null;

    // If user's branchId was not set, fallback to organization's first non-archived branch (if any)
    if (!branchId && user.organization?.branches?.[0]) {
      branchId = user.organization.branches[0].id;
      branchName = user.organization.branches[0].name;
      await prisma.user.update({
        where: { id: user.id },
        data: { branchId },
      }).catch(() => {});
    }

    const effectiveRole = user.role === 'USER' ? 'OWNER' : user.role;
    const isAdmin = effectiveRole === 'OWNER' || effectiveRole === 'MANAGER';

    const activeBanks = new Set(
      (user.organization?.bankSettlementAccounts ?? [])
        .map((a: any) => String(a.bankName || '').trim().toUpperCase())
        .filter(Boolean)
    );
    const singleProvider = activeBanks.size === 1 ? Array.from(activeBanks)[0] : undefined;

    return {
      userId: user.id,
      fullName: user.fullName,
      phone: user.phone,
      role: effectiveRole,
      isAdmin,
      organizationId: user.organizationId,
      organizationName: user.organization.name,
      branchId: branchId ?? null,
      branchName,
      telegramId: user.telegramId!,
      singleProvider,
    };
  } catch {
    return null;
  }
}
