import { Response } from 'express';
import prisma from '../utils/prisma';
import { AuthenticatedRequest } from '../types';
import {
  getOwnerTransactionReport,
  OwnerReportValidationError,
} from '../services/ownerReport.service';

export const getOwnerTransactionReportHandler = async (
  req: AuthenticatedRequest,
  res: Response
): Promise<void> => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');

    const authUser = req.user;
    if (!authUser) {
      res.status(401).json({ error: 'Please sign in to continue.' });
      return;
    }

    let organizationId = authUser.organizationId;
    if (!organizationId && authUser.userId) {
      const dbUser = await prisma.user.findUnique({
        where: { id: authUser.userId },
        select: { organizationId: true },
      });
      organizationId = dbUser?.organizationId || '';
    }

    if (!organizationId) {
      res.status(403).json({ error: 'Organization context missing.' });
      return;
    }

    const report = await getOwnerTransactionReport({
      organizationId,
      range: req.query.range ? String(req.query.range) : undefined,
      startDate: req.query.startDate ? String(req.query.startDate) : undefined,
      endDate: req.query.endDate ? String(req.query.endDate) : undefined,
      branchId: req.query.branchId ? String(req.query.branchId) : undefined,
      cashierId: req.query.cashierId ? String(req.query.cashierId) : undefined,
      provider: req.query.provider ? String(req.query.provider) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
      limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined,
    });

    res.json(report);
  } catch (error: any) {
    if (error instanceof OwnerReportValidationError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }
    res.status(500).json({
      error: 'Failed to load transaction report.',
      details: error?.message,
    });
  }
};
