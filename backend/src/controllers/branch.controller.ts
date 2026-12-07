import { Response } from 'express';
import { AuthenticatedRequest } from '../types';
import {
  createBranchSchema,
  updateBranchSchema,
  deleteBranchSchema,
} from '../validators/branch.validator';
import {
  listUserBranches,
  createUserBranch,
  updateUserBranch,
  deleteUserBranch,
  BranchServiceError,
} from '../services/branch.service';

function handleBranchError(res: Response, err: any, fallbackMsg: string): void {
  if (err instanceof BranchServiceError) {
    res.status(err.statusCode).json({
      error: err.message,
      ...(err.code ? { code: err.code } : {}),
      ...(err.details ? err.details : {}),
    });
    return;
  }
  if (err?.name === 'ZodError' || err?.errors) {
    res.status(400).json({ error: err.errors?.[0]?.message || 'Validation failed' });
    return;
  }
  if (err?.code === 'P2002') {
    res.status(409).json({ error: 'A branch with this name already exists.', code: 'DUPLICATE_BRANCH_NAME' });
    return;
  }
  res.status(500).json({ error: fallbackMsg, details: err?.message });
}

/**
 * GET /api/branches
 * Lists branches owned by the authenticated user along with declared count and plan limit.
 */
export const getBranches = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.userId;
    const organizationId = req.user?.organizationId;
    if (!userId || !organizationId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const data = await listUserBranches({ userId, organizationId });
    res.status(200).json(data);
  } catch (err) {
    handleBranchError(res, err, 'Failed to load branches');
  }
};

/**
 * POST /api/branches
 * Creates a new branch owned by the authenticated user and updates branch_count.
 */
export const createBranch = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.userId;
    const organizationId = req.user?.organizationId;
    if (!userId || !organizationId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const parsed = createBranchSchema.parse(req.body);
    const created = await createUserBranch({
      userId,
      organizationId,
      ...parsed,
    });

    res.status(201).json(created);
  } catch (err) {
    handleBranchError(res, err, 'Failed to create branch');
  }
};

/**
 * PATCH /api/branches/:id
 * Updates a branch owned by the authenticated user.
 */
export const updateBranch = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.userId;
    const organizationId = req.user?.organizationId;
    const branchId = String(req.params.id || '').trim();
    if (!userId || !organizationId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (!branchId) {
      res.status(400).json({ error: 'Branch ID is required' });
      return;
    }

    const parsed = updateBranchSchema.parse(req.body);
    const branch = await updateUserBranch({
      userId,
      organizationId,
      branchId,
      ...parsed,
    });

    res.status(200).json({ branch });
  } catch (err) {
    handleBranchError(res, err, 'Failed to update branch');
  }
};

/**
 * DELETE /api/branches/:id
 * Soft-deletes (archives) a branch after checking/reassigning linked data and updates branch_count.
 */
export const deleteBranch = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.userId;
    const organizationId = req.user?.organizationId;
    const branchId = String(req.params.id || '').trim();
    if (!userId || !organizationId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (!branchId) {
      res.status(400).json({ error: 'Branch ID is required' });
      return;
    }

    const parsed = deleteBranchSchema.parse(req.body || {});
    const result = await deleteUserBranch({
      userId,
      organizationId,
      branchId,
      confirmArchive: parsed.confirmArchive,
      reassignToBranchId: parsed.reassignToBranchId,
    });

    res.status(200).json({ message: 'Branch deleted successfully.', ...result });
  } catch (err) {
    handleBranchError(res, err, 'Failed to delete branch');
  }
};
