import prisma from '../utils/prisma';
import { getPlanDefinition, getPlansConfig } from '../config/plans';
import { accountsCache } from '../utils/verifyCache';

export type BranchStatus = 'ACTIVE' | 'INACTIVE';

export interface BranchSummary {
  id: string;
  name: string;
  location: string | null;
  phone: string | null;
  email: string | null;
  status: string;
  staffCount: number;
  verificationCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface BranchListResponse {
  branches: BranchSummary[];
  branchCount: number;
  declaredBranchCount: number | null;
  maxBranchesAllowed: number | null;
  planCode: string;
  planName: string;
}

export interface CreateBranchInput {
  userId: string;
  organizationId: string;
  name: string;
  location?: string | null;
  phone?: string | null;
  email?: string | null;
  status?: BranchStatus;
}

export interface UpdateBranchInput {
  userId: string;
  organizationId: string;
  branchId: string;
  name?: string;
  location?: string | null;
  phone?: string | null;
  email?: string | null;
  status?: BranchStatus;
}

export interface DeleteBranchInput {
  userId: string;
  organizationId: string;
  branchId: string;
  confirmArchive?: boolean;
  reassignToBranchId?: string;
}

export class BranchServiceError extends Error {
  statusCode: number;
  code?: string;
  details?: Record<string, unknown>;

  constructor(message: string, statusCode: number, code?: string, details?: Record<string, unknown>) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function branchOwnershipWhere(userId: string, organizationId: string) {
  return {
    organizationId,
    archivedAt: null,
    OR: [{ userId }, { userId: null }],
  };
}

function serializeBranch(branch: any): BranchSummary {
  return {
    id: branch.id,
    name: branch.name,
    location: branch.location ?? null,
    phone: branch.phone ?? null,
    email: branch.email ?? null,
    status: branch.status || 'ACTIVE',
    staffCount: Number(branch._count?.users ?? 0),
    verificationCount: Number(branch._count?.verifications ?? 0),
    createdAt: (branch.createdAt instanceof Date ? branch.createdAt : new Date(branch.createdAt)).toISOString(),
    updatedAt: (branch.updatedAt instanceof Date ? branch.updatedAt : new Date(branch.updatedAt)).toISOString(),
  };
}

async function resolveUserBranchLimits(db: any, userId: string, organizationId: string) {
  const [user, sub] = await Promise.all([
    db.user.findUnique({
      where: { id: userId },
      select: { id: true, branchCount: true, declaredBranchCount: true },
    }),
    db.subscription.findUnique({
      where: { organizationId },
      select: { planCode: true },
    }),
  ]);

  const plans = getPlansConfig();
  const plan = (sub?.planCode ? getPlanDefinition(sub.planCode) : null) ?? plans.FREE;

  return {
    user,
    planCode: plan.code,
    planName: plan.name,
    maxBranchesAllowed: plan.maxBranches ?? null,
  };
}

export async function listUserBranches(
  params: { userId: string; organizationId: string },
  deps: { db?: typeof prisma } = {}
): Promise<BranchListResponse> {
  const db = deps.db ?? prisma;
  const { userId, organizationId } = params;

  const [branches, limits] = await Promise.all([
    db.branch.findMany({
      where: branchOwnershipWhere(userId, organizationId),
      include: {
        _count: {
          select: {
            users: { where: { role: 'CASHIER' } },
            verifications: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    }),
    resolveUserBranchLimits(db, userId, organizationId),
  ]);

  return {
    branches: branches.map(serializeBranch),
    branchCount: branches.length,
    declaredBranchCount: limits.user?.declaredBranchCount ?? limits.user?.branchCount ?? null,
    maxBranchesAllowed: limits.maxBranchesAllowed,
    planCode: limits.planCode,
    planName: limits.planName,
  };
}

export async function createUserBranch(
  input: CreateBranchInput,
  deps: { db?: typeof prisma } = {}
): Promise<{
  branch: BranchSummary;
  branchCount: number;
  declaredBranchCount: number | null;
  maxBranchesAllowed: number | null;
}> {
  const db = deps.db ?? prisma;
  const normalizedName = input.name.trim();

  return db.$transaction(async (tx: any) => {
    const [existingBranches, limits] = await Promise.all([
      tx.branch.findMany({
        where: branchOwnershipWhere(input.userId, input.organizationId),
        select: { id: true, name: true },
      }),
      resolveUserBranchLimits(tx, input.userId, input.organizationId),
    ]);

    const duplicate = existingBranches.find(
      (b: { name: string }) => b.name.trim().toLowerCase() === normalizedName.toLowerCase()
    );
    if (duplicate) {
      throw new BranchServiceError('A branch with this name already exists.', 409, 'DUPLICATE_BRANCH_NAME');
    }

    if (limits.maxBranchesAllowed !== null && existingBranches.length >= limits.maxBranchesAllowed) {
      throw new BranchServiceError(
        `Your ${limits.planName} plan allows up to ${limits.maxBranchesAllowed} branch(es). Upgrade your plan to add more.`,
        403,
        'PLAN_BRANCH_LIMIT_REACHED',
        { maxBranchesAllowed: limits.maxBranchesAllowed, planCode: limits.planCode }
      );
    }

    const created = await tx.branch.create({
      data: {
        organizationId: input.organizationId,
        userId: input.userId,
        name: normalizedName,
        location: input.location ?? null,
        phone: input.phone ?? null,
        email: input.email ?? null,
        status: input.status ?? 'ACTIVE',
      },
      include: {
        _count: {
          select: {
            users: { where: { role: 'CASHIER' } },
            verifications: true,
          },
        },
      },
    });

    const newCount = existingBranches.length + 1;
    await tx.user.update({
      where: { id: input.userId },
      data: { branchCount: newCount },
    });

    return {
      branch: serializeBranch(created),
      branchCount: newCount,
      declaredBranchCount: limits.user?.declaredBranchCount ?? limits.user?.branchCount ?? null,
      maxBranchesAllowed: limits.maxBranchesAllowed,
    };
  });
}

export async function updateUserBranch(
  input: UpdateBranchInput,
  deps: { db?: typeof prisma } = {}
): Promise<BranchSummary> {
  const db = deps.db ?? prisma;

  const updated = await db.$transaction(async (tx: any) => {
    const target = await tx.branch.findFirst({
      where: {
        id: input.branchId,
        ...branchOwnershipWhere(input.userId, input.organizationId),
      },
    });

    if (!target) {
      throw new BranchServiceError('Branch not found.', 404, 'BRANCH_NOT_FOUND');
    }

    if (input.name !== undefined) {
      const normalizedName = input.name.trim();
      const siblings = await tx.branch.findMany({
        where: {
          ...branchOwnershipWhere(input.userId, input.organizationId),
          id: { not: input.branchId },
        },
        select: { id: true, name: true },
      });
      const dup = siblings.find(
        (b: { name: string }) => b.name.trim().toLowerCase() === normalizedName.toLowerCase()
      );
      if (dup) {
        throw new BranchServiceError('A branch with this name already exists.', 409, 'DUPLICATE_BRANCH_NAME');
      }
    }

    return tx.branch.update({
      where: { id: input.branchId },
      data: {
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.location !== undefined ? { location: input.location } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(input.email !== undefined ? { email: input.email } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      },
      include: {
        _count: {
          select: {
            users: { where: { role: 'CASHIER' } },
            verifications: true,
          },
        },
      },
    });
  });

  accountsCache.delete(`branch:${input.branchId}`);
  return serializeBranch(updated);
}

export async function deleteUserBranch(
  input: DeleteBranchInput,
  deps: { db?: typeof prisma } = {}
): Promise<{
  archivedId: string;
  branchCount: number;
  reassignedToBranchId: string | null;
}> {
  const db = deps.db ?? prisma;

  const result = await db.$transaction(async (tx: any) => {
    const target = await tx.branch.findFirst({
      where: {
        id: input.branchId,
        ...branchOwnershipWhere(input.userId, input.organizationId),
      },
    });

    if (!target) {
      throw new BranchServiceError('Branch not found.', 404, 'BRANCH_NOT_FOUND');
    }

    const [staffCount, verificationCount, dailyReportCount] = await Promise.all([
      tx.user.count({ where: { branchId: input.branchId, role: 'CASHIER' } }),
      tx.verificationRecord.count({ where: { branchId: input.branchId } }),
      tx.dailyReport.count({ where: { branchId: input.branchId } }),
    ]);

    const totalLinked = staffCount + verificationCount;

    if (totalLinked > 0 && !input.confirmArchive && !input.reassignToBranchId) {
      throw new BranchServiceError(
        'This branch has linked staff or verification records. Reassign data or confirm archive to preserve history.',
        409,
        'BRANCH_HAS_LINKED_DATA',
        { staffCount, verificationCount, dailyReportCount, totalLinked }
      );
    }

    let reassignedToBranchId: string | null = null;
    if (input.reassignToBranchId) {
      if (input.reassignToBranchId === input.branchId) {
        throw new BranchServiceError('Cannot reassign data to the same branch being deleted.', 400, 'INVALID_REASSIGN_BRANCH');
      }
      const replacement = await tx.branch.findFirst({
        where: {
          id: input.reassignToBranchId,
          ...branchOwnershipWhere(input.userId, input.organizationId),
        },
        select: { id: true },
      });
      if (!replacement) {
        throw new BranchServiceError('Target reassignment branch was not found.', 404, 'TARGET_BRANCH_NOT_FOUND');
      }

      reassignedToBranchId = replacement.id;
      await tx.user.updateMany({
        where: { branchId: input.branchId },
        data: { branchId: replacement.id },
      });

      const recordsToMove = await tx.verificationRecord.findMany({
        where: { branchId: input.branchId },
        select: { id: true, provider: true, txnReference: true },
      });
      if (recordsToMove.length > 0) {
        const existingInTarget = await tx.verificationRecord.findMany({
          where: { branchId: replacement.id },
          select: { provider: true, txnReference: true },
        });
        const conflictKeys = new Set(
          existingInTarget.map((r: { provider: string; txnReference: string }) => `${r.provider}:${r.txnReference}`)
        );
        const movableIds = recordsToMove
          .filter((r: { provider: string; txnReference: string }) => !conflictKeys.has(`${r.provider}:${r.txnReference}`))
          .map((r: { id: string }) => r.id);

        if (movableIds.length > 0) {
          await tx.verificationRecord.updateMany({
            where: { id: { in: movableIds } },
            data: { branchId: replacement.id },
          });
        }
      }
    } else {
      await tx.user.updateMany({
        where: { branchId: input.branchId },
        data: { branchId: null },
      });
    }

    await tx.branch.update({
      where: { id: input.branchId },
      data: {
        status: 'ARCHIVED',
        archivedAt: new Date(),
      },
    });

    const remainingCount = await tx.branch.count({
      where: branchOwnershipWhere(input.userId, input.organizationId),
    });

    await tx.user.update({
      where: { id: input.userId },
      data: { branchCount: remainingCount },
    });

    return {
      archivedId: input.branchId,
      branchCount: remainingCount,
      reassignedToBranchId,
    };
  });

  accountsCache.delete(`branch:${input.branchId}`);
  return result;
}
