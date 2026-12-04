import { Request, Response } from 'express';
import { z } from 'zod';
import {
  getUsersActivityReport,
  getUserActivityDetail,
} from '../services/adminActivity.service';

const activityListQuerySchema = z.object({
  range: z.enum(['today', '7d', '30d', 'custom']).optional().default('7d'),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  inactivityFilter: z.enum(['all', 'never_used', 'inactive_days']).optional().default('all'),
  inactiveDays: z.coerce.number().int().min(1).max(365).optional().default(7),
  activityLevel: z.enum(['ALL', 'ACTIVE', 'LOW', 'INACTIVE']).optional().default('ALL'),
  q: z.string().max(120).optional().default(''),
});

const activityDetailQuerySchema = z.object({
  range: z.enum(['today', '7d', '30d', 'custom']).optional().default('7d'),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

/**
 * GET /api/admin/billing/activity
 * Returns per-user verification activity, separate Verified/Failed/Unverifiable counts,
 * credits consumed, activity levels, and inactivity filtering.
 */
export const getAdminUserActivity = async (req: Request, res: Response): Promise<void> => {
  try {
    const parsed = activityListQuerySchema.safeParse({
      range: req.query.range ? String(req.query.range).toLowerCase() : undefined,
      startDate: req.query.startDate ? String(req.query.startDate).trim() : undefined,
      endDate: req.query.endDate ? String(req.query.endDate).trim() : undefined,
      inactivityFilter: req.query.inactivityFilter
        ? String(req.query.inactivityFilter).toLowerCase()
        : undefined,
      inactiveDays: req.query.inactiveDays !== undefined ? req.query.inactiveDays : undefined,
      activityLevel: req.query.activityLevel
        ? String(req.query.activityLevel).toUpperCase()
        : undefined,
      q: req.query.q ? String(req.query.q) : undefined,
    });

    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid query parameters' });
      return;
    }

    const report = await getUsersActivityReport(parsed.data);
    res.status(200).json(report);
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to load user activity report', details: err.message });
  }
};

/**
 * GET /api/admin/billing/activity/:userId
 * Returns detailed daily chart series, 6-provider breakdown, and recent verifications for one user.
 */
export const getAdminUserActivityDetail = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = String(req.params.userId || '').trim();
    if (!userId) {
      res.status(400).json({ error: 'userId is required' });
      return;
    }

    const parsed = activityDetailQuerySchema.safeParse({
      range: req.query.range ? String(req.query.range).toLowerCase() : undefined,
      startDate: req.query.startDate ? String(req.query.startDate).trim() : undefined,
      endDate: req.query.endDate ? String(req.query.endDate).trim() : undefined,
    });

    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid query parameters' });
      return;
    }

    const detail = await getUserActivityDetail(userId, parsed.data);
    if (!detail) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    res.status(200).json(detail);
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to load user activity detail', details: err.message });
  }
};
