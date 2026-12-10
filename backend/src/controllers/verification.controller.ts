import { Response } from 'express';
import { Prisma } from '@prisma/client';
import { AuthenticatedRequest } from '../types';
import { verifyTextSchema, verifyUrlSchema, verifyManualSchema } from '../validators/verification.validator';
import { parseRawText, parseFileBuffer, extractTelebirrReference, looksLikeTelebirrText } from '../services/receiptParser.service';
import { processVerification } from '../services/verification.service';
import { dissectPayload } from '../services/linkDissector';
import { parseBoaReferenceAndSuffix } from '../services/verifyAbyssinia';
import { runImageVerification } from '../services/imageVerify.service';
import { decodeReceiptQr } from '../services/qrDecoder';
import {
  verifyReceiptWithPayProof,
  verifyTelebirrReferenceViaPayProof,
  PayProofProvider,
} from '../services/payproof.service';
import prisma from '../utils/prisma';
import logger from '../utils/logger';
import { buildDuplicateMessage } from '../utils/duplicateFormatter';
import { notifyAdminsOnCashierVerification } from '../services/notification.service';
import {
  getOrganizationIdForBranch,
  reserveVerificationCredit,
  commitVerificationCredit,
  releaseVerificationCredit,
} from '../services/quota.service';
import { buildQuotaExceededApiMessage } from '../telegram/billingMessages';

function getIdempotencyKey(req: AuthenticatedRequest): string | undefined {
  const raw = req.headers['x-idempotency-key'];
  if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, 128);
  return undefined;
}

async function resolveBranchAndCashier(req: AuthenticatedRequest): Promise<{ cashierId: string; branchId: string | null } | null> {
  const cashierId = req.cashierId || req.user?.userId;
  if (!cashierId) return null;

  let branchId = req.user?.branchId ?? null;
  if (!branchId && req.user?.organizationId) {
    const branch = await prisma.branch.findFirst({
      where: { organizationId: req.user.organizationId, archivedAt: null },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    branchId = branch?.id ?? null;
  }

  if (!branchId && !req.user?.organizationId) return null;
  return { cashierId, branchId };
}

export const verifyTextPayload = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const context = await resolveBranchAndCashier(req);
    if (!context) {
      res.status(401).json({ error: 'Missing cashier or branch context.' });
      return;
    }

    const parsedParams = verifyTextSchema.parse(req.body);
    const { amount } = parseRawText(parsedParams.rawText); 
    const normalized = dissectPayload(parsedParams.rawText);

    const result = await processVerification({
      branchId: context.branchId,
      cashierId: context.cashierId,
      organizationId: req.user?.organizationId,
      idempotencyKey: getIdempotencyKey(req),
      ...normalized,
      amount: amount || normalized.amount,
      expectedAmount: parsedParams.expectedAmount,
      rawText: parsedParams.rawText,
    });

    res.status(result.status).json(result.result);
  } catch (error: any) {
    res.status(400).json({ error: 'Validation or parsing failed', details: error.errors || error.message });
  }
};

export const verifyImagePayload = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const wantsStream =
    req.query.stream === '1' ||
    String(req.headers.accept || '').includes('application/x-ndjson');

  const sendStreamEvent = (payload: Record<string, unknown>) => {
    if (!res.writableEnded) {
      res.write(JSON.stringify(payload) + '\n');
    }
  };

  try {
    const context = await resolveBranchAndCashier(req);
    if (!context) {
      res.status(401).json({ error: 'Missing cashier or branch context.' });
      return;
    }

    if (!req.file) {
      res.status(400).json({ error: 'No image or PDF file uploaded.' });
      return;
    }

    let expectedAmount: number | undefined = undefined;
    if (req.body.expectedAmount) {
      expectedAmount = parseFloat(req.body.expectedAmount);
    }
    const rawProvider = req.body.provider || req.query.provider;
    const provider = rawProvider ? String(rawProvider).trim().toUpperCase() : undefined;
    const rawHint = req.body.providerHint;
    const providerHint = rawHint ? String(rawHint).trim().toUpperCase() : undefined;
    const qrPayload = req.body.qrPayload ? String(req.body.qrPayload).trim() : undefined;
    const liveCapture = req.body.liveCapture === '1' || req.body.liveCapture === 'true';

    if (wantsStream) {
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.status(200);
      if (typeof (res as any).flushHeaders === 'function') {
        (res as any).flushHeaders();
      }
    }

    const outcome = await runImageVerification({
      buffer: req.file.buffer,
      mimetype: req.file.mimetype,
      branchId: context.branchId,
      cashierId: context.cashierId,
      organizationId: req.user?.organizationId,
      idempotencyKey: getIdempotencyKey(req),
      expectedAmount,
      provider,
      providerHint,
      qrPayload,
      liveCapture,
      onProgress: wantsStream ? (stage) => sendStreamEvent({ stage }) : undefined,
    });

    if (outcome.result && outcome.result.provider === 'TELEBIRR') {
      const ref = outcome.result.txnReference || outcome.result.reference;
      if (ref) {
        outcome.result.txnReference = ref;
        outcome.result.reference = ref;
      }
    }

    if (wantsStream) {
      sendStreamEvent({ done: true, httpStatus: outcome.status, result: outcome.result });
      res.end();
    } else {
      res.status(outcome.status).json(outcome.result);
    }
  } catch (error: any) {
    if (wantsStream && res.headersSent) {
      sendStreamEvent({
        done: true,
        httpStatus: 500,
        result: { status: 'FAILED', message: 'Verification failed. Please try again.' },
      });
      res.end();
    } else {
      res.status(500).json({ error: 'File processing or verification failed', details: error.message });
    }
  }
};

export const verifyUrlPayload = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const context = await resolveBranchAndCashier(req);
    if (!context) {
      res.status(401).json({ error: 'Missing context.' });
      return;
    }

    const parsedParams = verifyUrlSchema.parse(req.body);
    const payloadContext = dissectPayload(parsedParams.receiptUrl);

    if (payloadContext.provider === 'UNKNOWN' || !payloadContext.txnReference) {
      res.status(422).json({
        status: 'INVALID_RECEIPT',
        message: 'Could not extract a transaction reference from the provided URL.',
      });
      return;
    }

    const result = await processVerification({
      branchId: context.branchId,
      cashierId: context.cashierId,
      organizationId: req.user?.organizationId,
      idempotencyKey: getIdempotencyKey(req),
      ...payloadContext,
      expectedAmount: parsedParams.expectedAmount,
      receiptUrl: parsedParams.receiptUrl,
      rawText: `URL entry: ${parsedParams.receiptUrl}`,
    });

    res.status(result.status).json(result.result);
  } catch (error: any) {
    res.status(400).json({ error: 'Validation or processing failed', details: error.errors || error.message });
  }
};

export const verifyManualPayload = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const context = await resolveBranchAndCashier(req);
    if (!context) {
      res.status(401).json({ error: 'Missing context.' });
      return;
    }

    const parsedParams = verifyManualSchema.parse(req.body);
    const isAwashUrl =
      parsedParams.provider === 'AWASH' && /^https?:\/\//i.test(parsedParams.txnReference.trim());
    const dissectedAwash = parsedParams.provider === 'AWASH' ? dissectPayload(parsedParams.txnReference) : null;
    const isBoaUrl =
      parsedParams.provider === 'BOA' && /^https?:\/\//i.test(parsedParams.txnReference.trim());
    const boaParts =
      parsedParams.provider === 'BOA'
        ? parseBoaReferenceAndSuffix({
            txnReference: parsedParams.txnReference,
            receiptUrl: isBoaUrl ? parsedParams.txnReference.trim() : undefined,
            senderAccount: parsedParams.senderAccount,
            rawText: parsedParams.txnReference,
          })
        : null;

    const result = await processVerification({
      branchId: context.branchId,
      cashierId: context.cashierId,
      organizationId: req.user?.organizationId,
      idempotencyKey: getIdempotencyKey(req),
      provider: parsedParams.provider,
      txnReference:
        isAwashUrl && dissectedAwash?.txnReference
          ? dissectedAwash.txnReference
          : boaParts?.reference
          ? boaParts.reference
          : parsedParams.txnReference,
      receiptUrl: isAwashUrl
        ? dissectedAwash?.receiptUrl || parsedParams.txnReference.trim()
        : isBoaUrl
        ? parsedParams.txnReference.trim()
        : undefined,
      tokenHash: dissectedAwash?.tokenHash,
      senderAccount: boaParts?.suffix || parsedParams.senderAccount,
      amount: parsedParams.amount,
      expectedAmount: parsedParams.expectedAmount,
      payerPhone: parsedParams.payerPhone,
      rawText:
        parsedParams.provider === 'AWASH' || parsedParams.provider === 'BOA'
          ? parsedParams.txnReference
          : 'MANUAL_ENTRY',
    });

    res.status(result.status).json(result.result);
  } catch (error: any) {
    res.status(400).json({ error: 'Validation failed', details: error.errors || error.message });
  }
};

function getRangeStartEat(range: string): Date | null {
  if (range === 'all') return null;

  // Ethiopia (Africa/Addis_Ababa) uses UTC+3 year-round
  const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;
  const nowEat = new Date(Date.now() + EAT_OFFSET_MS);
  const midnightEatUtcMs =
    Date.UTC(nowEat.getUTCFullYear(), nowEat.getUTCMonth(), nowEat.getUTCDate()) - EAT_OFFSET_MS;

  if (range === 'week') return new Date(midnightEatUtcMs - 6 * 24 * 60 * 60 * 1000);
  if (range === 'month') return new Date(midnightEatUtcMs - 29 * 24 * 60 * 60 * 1000);
  return new Date(midnightEatUtcMs); // 'today'
}

export const getVerificationHistory = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');

    const context = await resolveBranchAndCashier(req);
    if (!context) {
      res.status(401).json({ error: 'Missing cashier or branch context.' });
      return;
    }

    const rawRange = String(req.query.range || 'today').trim().toLowerCase();
    const range = rawRange === 'week' || rawRange === 'month' || rawRange === 'all' ? rawRange : 'today';
    const rawLimit = Number(req.query.limit || 15);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 15;
    const rangeStart = getRangeStartEat(range);

    const summaryWhere: any = {
      branchId: context.branchId,
      status: 'VERIFIED',
      ...(rangeStart ? { verifiedAt: { gte: rangeStart } } : {}),
    };

    const [grouped, recentByCreated, recentByVerified] = await Promise.all([
      prisma.verificationRecord.groupBy({
        by: ['provider'],
        where: summaryWhere,
        _sum: { amount: true },
        _count: { _all: true },
      }),
      prisma.verificationRecord.findMany({
        where: { branchId: context.branchId },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
          id: true,
          provider: true,
          txnReference: true,
          amount: true,
          expectedAmount: true,
          payerName: true,
          payerPhone: true,
          receivingAccount: true,
          status: true,
          verifiedAt: true,
          createdAt: true,
        },
      }),
      prisma.verificationRecord.findMany({
        where: { branchId: context.branchId, verifiedAt: { not: null } },
        orderBy: { verifiedAt: 'desc' },
        take: limit,
        select: {
          id: true,
          provider: true,
          txnReference: true,
          amount: true,
          expectedAmount: true,
          payerName: true,
          payerPhone: true,
          receivingAccount: true,
          status: true,
          verifiedAt: true,
          createdAt: true,
        },
      }),
    ]);

    let totalAmount = 0;
    let totalCount = 0;
    const byProvider: Record<string, { amount: number; count: number }> = {};

    for (const row of grouped) {
      const amt = Number(row._sum.amount ?? 0);
      const cnt = row._count._all ?? 0;
      totalAmount += amt;
      totalCount += cnt;
      byProvider[row.provider] = { amount: amt, count: cnt };
    }

    // Merge & sort by most recent activity timestamp (verifiedAt if present, else createdAt)
    const seenIds = new Set<string>();
    const mergedRows = [...recentByVerified, ...recentByCreated].filter((r) => {
      if (seenIds.has(r.id)) return false;
      seenIds.add(r.id);
      return true;
    });
    mergedRows.sort((a, b) => {
      const ta = Math.max(a.verifiedAt ? a.verifiedAt.getTime() : 0, a.createdAt.getTime());
      const tb = Math.max(b.verifiedAt ? b.verifiedAt.getTime() : 0, b.createdAt.getTime());
      return tb - ta;
    });

    const recent = mergedRows.slice(0, limit).map((r) => ({
      id: r.id,
      provider: r.provider,
      txnReference: r.txnReference,
      amount: Number(r.amount),
      expectedAmount: r.expectedAmount !== null ? Number(r.expectedAmount) : null,
      payerName: r.payerName,
      payerPhone: r.payerPhone,
      receivingAccount: r.receivingAccount,
      status: r.status,
      verifiedAt: r.verifiedAt ? r.verifiedAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
    }));

    res.json({
      range,
      summary: {
        totalAmount,
        totalCount,
        byProvider,
      },
      recent,
    });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to load verification history', details: error.message });
  }
};

/**
 * Direct PayProof Receipt Verification Endpoint (TELEBIRR ONLY).
 *
 * Sequence:
 * 1. Accepts receipt image (fields: "images[]", "receipt", "file", or "image").
 * 2. Uploads securely to PayProof (POST /api/v1/verifications/).
 * 3. Polls status every ~2s until terminal state.
 * 4. Extracts settled_amount from link_receipt_data / pdf_link_data, compares in integer cents.
 * 5. Strictly rejects any non-Telebirr bank receipt.
 * 6. Returns clean standardized JSON response.
 */
export const verifyReceiptPayProof = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const wantsStream =
    req.query.stream === '1' ||
    String(req.headers.accept || '').includes('application/x-ndjson');

  const sendStreamEvent = (payload: Record<string, unknown>) => {
    if (!res.writableEnded) {
      res.write(JSON.stringify(payload) + '\n');
    }
  };

  try {
    if (!req.file) {
      res.status(400).json({
        success: false,
        verified: false,
        error: 'No receipt image file uploaded. Please upload a receipt image using field "images[]", "receipt", or "file".',
      });
      return;
    }

    let expectedAmount: number | undefined = undefined;
    if (req.body.expectedAmount) {
      expectedAmount = parseFloat(req.body.expectedAmount);
    } else if (req.query.expectedAmount) {
      expectedAmount = parseFloat(String(req.query.expectedAmount));
    }

    // Explicit provider check if provided: TELEBIRR, AWASH, DASHEN, and CBE_BIRR (CBE and BOA do not integrate with PayProof)
    const requestedProvider = req.body.provider || req.query.provider;
    const requestedUpper = requestedProvider ? String(requestedProvider).trim().toUpperCase() : '';
    const isCbeBirrReq = /\bCBE[_\s-]*BIRR\b/i.test(requestedUpper) || requestedUpper.includes('CBEBIRR');
    const isTelebirrReq = !isCbeBirrReq && requestedUpper.includes('TELEBIRR');
    const isAwashReq = requestedUpper.includes('AWASH');
    const isDashenReq = requestedUpper.includes('DASHEN');
    if (requestedUpper && !isCbeBirrReq && !isTelebirrReq && !isAwashReq && !isDashenReq) {
      res.status(422).json({
        success: false,
        verified: false,
        status: 'INVALID_RECEIPT',
        code: 'UNSUPPORTED_BANK',
        provider: requestedUpper,
        message: `PayProof only supports Telebirr, Awash Bank, Dashen Bank, and CBE Birr. Commercial Bank of Ethiopia (CBE) and Bank of Abyssinia (BOA) do not integrate with PayProof.`,
      });
      return;
    }

    const allowedProviders: PayProofProvider[] = isCbeBirrReq
      ? ['CBE_BIRR']
      : isDashenReq
      ? ['DASHEN']
      : isAwashReq
      ? ['AWASH']
      : isTelebirrReq
      ? ['TELEBIRR']
      : ['TELEBIRR', 'AWASH', 'DASHEN', 'CBE_BIRR'];

    if (wantsStream) {
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.status(200);
      if (typeof (res as any).flushHeaders === 'function') {
        (res as any).flushHeaders();
      }
    }

    // Optional context resolution
    let context = await resolveBranchAndCashier(req).catch(() => null);
    let registeredAccounts: Array<{ accountNumber: string; accountHolderName: string; bankName?: string }> = [];
    const allowedSet = new Set<string>(allowedProviders);

    if (context?.branchId) {
      try {
        const branch = await prisma.branch.findUnique({
          where: { id: context.branchId },
          include: {
            organization: {
              include: {
                bankSettlementAccounts: {
                  where: { isActive: true },
                },
              },
            },
          },
        });
        const orgAccounts = branch?.organization?.bankSettlementAccounts ?? [];
        registeredAccounts = orgAccounts.filter((a: any) => allowedSet.has(String(a.bankName).toUpperCase()));
      } catch (e) {
        // Continue even if DB account fetch has transient error
      }
    } else {
      // Unauthenticated request (curl test or public verify endpoint):
      // Look up default branch & registered Telebirr/Awash/Dashen accounts from DB
      try {
        const defaultBranch = await prisma.branch.findFirst({
          include: {
            organization: {
              include: {
                bankSettlementAccounts: {
                  where: { isActive: true },
                },
              },
            },
            users: {
              take: 1,
            },
          },
        });
        if (defaultBranch) {
          context = {
            branchId: defaultBranch.id,
            cashierId: defaultBranch.users[0]?.id || 'SYSTEM_API',
          };
          const orgAccounts = defaultBranch.organization?.bankSettlementAccounts ?? [];
          registeredAccounts = orgAccounts.filter((a: any) => allowedSet.has(String(a.bankName).toUpperCase()));
        } else {
          const allActive = await prisma.bankSettlementAccount.findMany({
            where: { isActive: true },
            select: { accountNumber: true, accountHolderName: true, bankName: true },
          });
          registeredAccounts = allActive.filter((a: any) => allowedSet.has(String(a.bankName).toUpperCase()));
        }
      } catch (e) {
        // Continue if DB unavailable
      }
    }

    let reservationId: string | undefined;
    const resolvedOrgId =
      req.user?.organizationId ||
      (context?.branchId ? await getOrganizationIdForBranch(context.branchId).catch(() => null) : null);

    if (resolvedOrgId && req.user?.userId) {
      const reservation = await reserveVerificationCredit({
        organizationId: resolvedOrgId,
        userId: context?.cashierId ?? req.user.userId,
        idempotencyKey: getIdempotencyKey(req) ?? null,
      });
      if (!reservation.allowed) {
        const quotaPayload = {
          success: false,
          verified: false,
          status: 'QUOTA_EXCEEDED',
          code: 'QUOTA_EXCEEDED',
          message: buildQuotaExceededApiMessage(reservation.balance),
          balance: reservation.balance,
          resetAt: reservation.balance.monthlyResetAt,
        };
        if (wantsStream) {
          sendStreamEvent({ done: true, httpStatus: 402, result: quotaPayload });
          res.end();
        } else {
          res.status(402).json(quotaPayload);
        }
        return;
      }
      reservationId = reservation.reservationId;
    }

    const qrPayload = req.body.qrPayload ? String(req.body.qrPayload).trim() : undefined;
    const liveCapture = req.body.liveCapture === '1' || req.body.liveCapture === 'true';
    let outcome: Awaited<ReturnType<typeof verifyReceiptWithPayProof>>;
    try {
      outcome = await verifyReceiptWithPayProof(
        req.file.buffer,
        req.file.originalname || 'receipt.jpg',
        req.file.mimetype || 'image/jpeg',
        {
          expectedAmount,
          registeredAccounts,
          allowedProviders,
          expectedProvider: allowedProviders.length === 1 ? allowedProviders[0] : undefined,
          qrPayload,
          skipResize: liveCapture && (req.file.mimetype === 'image/jpeg' || req.file.mimetype === 'image/jpg'),
          onProgress: wantsStream ? (stage) => sendStreamEvent({ stage }) : undefined,
        }
      );

      const canFallbackToLocalTelebirrOcr =
        allowedProviders.includes('TELEBIRR') &&
        outcome.code !== 'TIMEOUT' &&
        outcome.code !== 'UNSUPPORTED_BANK' &&
        outcome.code !== 'RECEIPT_TOO_OLD' &&
        outcome.code !== 'SUBSCRIPTION_EXPIRED' &&
        (outcome.status === 'INVALID_RECEIPT' || outcome.status === 'FAILED_UPSTREAM');

      if (canFallbackToLocalTelebirrOcr) {
        const [qrVal, ocrVal] = await Promise.all([
          qrPayload
            ? Promise.resolve(qrPayload)
            : decodeReceiptQr(req.file.buffer, req.file.mimetype || 'image/jpeg').catch(() => null),
          parseFileBuffer(req.file.buffer, req.file.mimetype || 'image/jpeg', { fastMode: liveCapture }).catch(() => null),
        ]);

        const qrNorm = qrVal ? dissectPayload(qrVal) : null;
        const qrRef =
          qrNorm?.provider === 'TELEBIRR' && qrNorm.txnReference
            ? qrNorm.txnReference
            : qrVal
            ? extractTelebirrReference(qrVal)
            : null;
        const ocrRef =
          ocrVal &&
          (!ocrVal.provider || ocrVal.provider === 'TELEBIRR' || ocrVal.provider === 'UNKNOWN') &&
          (ocrVal.provider === 'TELEBIRR' || isTelebirrReq || looksLikeTelebirrText(ocrVal.rawText || ''))
            ? ocrVal.txnReference || extractTelebirrReference(ocrVal.rawText || '')
            : null;

        const fallbackRef = qrRef || ocrRef;
        if (fallbackRef) {
          logger.info(`[PayProof] Image OCR failed (${outcome.status}); retrying with locally extracted Telebirr ref ${fallbackRef}`);
          const refOutcome = await verifyTelebirrReferenceViaPayProof(fallbackRef, {
            expectedAmount,
            registeredAccounts,
            onProgress: wantsStream ? (stage) => sendStreamEvent({ stage }) : undefined,
          });
          if (refOutcome.status !== 'FAILED_UPSTREAM' || outcome.status === 'INVALID_RECEIPT') {
            outcome = refOutcome;
          }
        }
      }
    } catch (ppErr: any) {
      await releaseVerificationCredit(reservationId, `PayProof error: ${ppErr?.message || 'unknown'}`);
      throw ppErr;
    }

    const resolvedProvider: PayProofProvider = outcome.provider || allowedProviders[0] || 'TELEBIRR';

    // Check for existing verified record across organization before accepting
    const organizationId: string | undefined =
      resolvedOrgId ||
      (context?.branchId
        ? await getOrganizationIdForBranch(context.branchId).catch(() => null)
        : null) ||
      undefined;

    if (outcome.status === 'VERIFIED' && outcome.reference) {
      try {
        const dup = await prisma.verificationRecord.findFirst({
          where: {
            provider: resolvedProvider,
            txnReference: outcome.reference,
            status: 'VERIFIED',
            ...(organizationId
              ? { OR: [{ organizationId }, { branch: { organizationId } }] }
              : {}),
          },
          select: {
            id: true,
            amount: true,
            verifiedAt: true,
            createdAt: true,
            receivingAccount: true,
          },
        });

        if (dup) {
          logger.warn(`[PayProof] Duplicate ${resolvedProvider} receipt detected: ${outcome.reference}`);
          if (context?.branchId) {
            const today = new Date(new Date().setHours(0, 0, 0, 0));
            void prisma.dailyReport
              .upsert({
                where: { branchId_reportDate: { branchId: context.branchId, reportDate: today } },
                create: {
                  branchId: context.branchId,
                  reportDate: today,
                  totalRevenue: 0,
                  telebirrTotal: 0,
                  cbeTotal: 0,
                  cashTotal: 0,
                  totalTransactions: 0,
                  duplicatesBlocked: 1,
                },
                update: {
                  duplicatesBlocked: { increment: 1 },
                },
              })
              .catch(() => {});
          }

          const matchedAccount = registeredAccounts.find(
            (a: any) => a.accountNumber === dup.receivingAccount || a.bankName === resolvedProvider
          );
          const ownerName = matchedAccount?.accountHolderName || 'Beki Plc';
          const receiverParty =
            outcome.receiverName ||
            (outcome.raw as any)?.to_name ||
            (outcome.raw as any)?.pdf_link_data?.to_name ||
            matchedAccount?.accountHolderName ||
            (resolvedProvider === 'AWASH'
              ? 'Awash Account'
              : resolvedProvider === 'DASHEN'
              ? 'Dashen Account'
              : resolvedProvider === 'CBE_BIRR'
              ? 'CBE Birr Account'
              : 'SADA');

          const dupMessage = buildDuplicateMessage({
            ownerName,
            isoDate: dup.verifiedAt || dup.createdAt,
            amount: Number(dup.amount),
            receiverParty,
            transactionDate: outcome.transactionDate || dup.verifiedAt || dup.createdAt,
            verifiedAt: dup.verifiedAt || dup.createdAt,
          });

          const dupPayload = {
            success: false,
            verified: false,
            status: 'FLAGGED_DUPLICATE',
            provider: resolvedProvider,
            reference: outcome.reference,
            txnReference: outcome.reference,
            amount: Number(dup.amount),
            settledAmount: Number(dup.amount),
            verifiedAt: dup.verifiedAt?.toISOString(),
            recordId: dup.id,
            ownerName,
            receiverParty,
            message: dupMessage,
          };

          if (wantsStream) {
            sendStreamEvent({ done: true, httpStatus: 409, result: dupPayload });
            res.end();
          } else {
            res.status(409).json(dupPayload);
          }
          await commitVerificationCredit(reservationId, {
            verificationRecordId: dup.id,
            provider: resolvedProvider,
            txnReference: outcome.reference,
            verificationResult: 'FLAGGED_DUPLICATE',
          });
          return;
        }
      } catch (err: any) {
        logger.warn(`[PayProof] Duplicate check error: ${err.message}`);
      }
    }

    // If verified and organization/branch context exists, persist to database
    let savedRecord: any = null;
    if (context && outcome.status === 'VERIFIED' && outcome.reference) {
      try {
        const now = new Date();
        const verifiedTime = now;
        const activeBranchId = context.branchId;
        const persistOrgId = organizationId || req.user?.organizationId || null;

        savedRecord = await prisma.$transaction(async (tx) => {
          const prior = activeBranchId
            ? await tx.verificationRecord.findUnique({
                where: {
                  branchId_provider_txnReference: {
                    branchId: activeBranchId,
                    provider: resolvedProvider,
                    txnReference: outcome.reference,
                  },
                },
              })
            : await tx.verificationRecord.findFirst({
                where: {
                  organizationId: persistOrgId,
                  branchId: null,
                  provider: resolvedProvider,
                  txnReference: outcome.reference,
                },
              });

          const isAlreadyVerified = prior?.status === 'VERIFIED';

          const ppFields = {
            amount: new Prisma.Decimal(outcome.settledAmount),
            expectedAmount: expectedAmount ? new Prisma.Decimal(expectedAmount) : null,
            receivingAccount: outcome.receiverAccount || null,
            payerPhone: outcome.senderPhone || null,
            payerName: outcome.senderName || null,
            receiptImageUrl: 'PAYPROOF_VERIFIED_RECEIPT',
            status: 'VERIFIED' as const,
            verifiedAt: verifiedTime,
          };

          const record = activeBranchId
            ? await tx.verificationRecord.upsert({
                where: {
                  branchId_provider_txnReference: {
                    branchId: activeBranchId,
                    provider: resolvedProvider,
                    txnReference: outcome.reference,
                  },
                },
                update: ppFields,
                create: {
                  branchId: activeBranchId,
                  organizationId: persistOrgId,
                  cashierId: context.cashierId,
                  provider: resolvedProvider,
                  txnReference: outcome.reference,
                  ...ppFields,
                },
              })
            : prior
            ? await tx.verificationRecord.update({
                where: { id: prior.id },
                data: ppFields,
              })
            : await tx.verificationRecord.create({
                data: {
                  branchId: null,
                  organizationId: persistOrgId,
                  cashierId: context.cashierId,
                  provider: resolvedProvider,
                  txnReference: outcome.reference,
                  ...ppFields,
                },
              });

          if (activeBranchId && !isAlreadyVerified) {
            const today = new Date(new Date().setHours(0, 0, 0, 0));
            await tx.dailyReport.upsert({
              where: { branchId_reportDate: { branchId: activeBranchId, reportDate: today } },
              create: {
                branchId: activeBranchId,
                reportDate: today,
                totalRevenue: outcome.settledAmount,
                telebirrTotal: resolvedProvider === 'TELEBIRR' ? outcome.settledAmount : 0,
                cbeTotal: resolvedProvider === 'CBE_BIRR' ? outcome.settledAmount : 0,
                cashTotal: 0,
                totalTransactions: 1,
                duplicatesBlocked: 0,
              },
              update: {
                totalRevenue: { increment: outcome.settledAmount },
                ...(resolvedProvider === 'TELEBIRR' ? { telebirrTotal: { increment: outcome.settledAmount } } : {}),
                ...(resolvedProvider === 'CBE_BIRR' ? { cbeTotal: { increment: outcome.settledAmount } } : {}),
                totalTransactions: { increment: 1 },
              },
            });
          }

          return record;
        });
      } catch (dbErr: any) {
        console.warn('[PayProof] Warning: Could not persist verification record to DB:', dbErr.message);
      }
    }

    if (outcome.status === 'VERIFIED' && context?.branchId && context?.cashierId) {
      const notifyResult = savedRecord ? { ...savedRecord } : {
        status: 'VERIFIED',
        provider: resolvedProvider,
        txnReference: outcome.reference || (outcome as any).txnReference,
        amount: outcome.settledAmount || outcome.amount,
        settledAmount: outcome.settledAmount || outcome.amount,
        payerName: outcome.senderName,
        payerPhone: outcome.senderPhone,
        receivingAccount: outcome.receiverAccount,
        transactionDate: outcome.transactionDate,
        verifiedAt: new Date(),
      };
      const finalParty =
        outcome.receiverName ||
        (outcome as any).to_name ||
        (outcome.raw as any)?.to_name ||
        (outcome.raw as any)?.pdf_link_data?.to_name ||
        (resolvedProvider === 'AWASH'
          ? 'Awash Account'
          : resolvedProvider === 'DASHEN'
          ? 'Dashen Account'
          : resolvedProvider === 'CBE_BIRR'
          ? 'CBE Birr Account'
          : 'SADA');
      (notifyResult as any).receiverName = finalParty;
      (notifyResult as any).receiverParty = finalParty;
      (notifyResult as any).to_name = finalParty;
      if (outcome.transactionDate) {
        (notifyResult as any).transactionDate = outcome.transactionDate;
      }

      void notifyAdminsOnCashierVerification({
        branchId: context.branchId,
        cashierId: context.cashierId,
        result: notifyResult,
      }).catch((err) => {
        logger.warn(`[admin-notify] Failed to notify admin: ${err.message}`);
      });
    }

    let httpStatus = 200;
    if (outcome.status === 'VERIFIED') {
      httpStatus = 200;
    } else if (outcome.status === 'AMOUNT_MISMATCH') {
      httpStatus = 400;
    } else if (outcome.status === 'INVALID_RECEIPT' || outcome.status === 'WRONG_RECEIVER' || outcome.status === 'ACCOUNT_NOT_REGISTERED') {
      httpStatus = 422;
    } else if (outcome.status === 'FAILED_UPSTREAM') {
      httpStatus = 502;
    } else {
      httpStatus = 400;
    }

    const finalRef = outcome.reference || (outcome as any).txnReference || '';
    const isPayProofChargeable =
      outcome.status !== 'FAILED_UPSTREAM' &&
      (outcome as any).code !== 'SUBSCRIPTION_EXPIRED' &&
      (outcome as any).code !== 'UNSUPPORTED_BANK' &&
      !(outcome.status === 'INVALID_RECEIPT' && !finalRef);

    if (isPayProofChargeable) {
      await commitVerificationCredit(reservationId, {
        verificationRecordId: savedRecord?.id ?? null,
        provider: resolvedProvider,
        txnReference: finalRef || null,
        verificationResult: String(outcome.status),
      });
    } else {
      await releaseVerificationCredit(reservationId, `PayProof non-chargeable (${outcome.status})`);
    }
    const finalToName = (outcome as any).to_name || (outcome.raw as any)?.to_name || outcome.receiverName || (resolvedProvider === 'TELEBIRR' ? 'SADA' : undefined);
    const finalReceiver = outcome.receiverName || finalToName;

    const responsePayload = {
      ...outcome,
      reference: finalRef,
      txnReference: finalRef,
      receiverName: finalReceiver,
      to_name: finalToName,
      ...(savedRecord ? { recordId: savedRecord.id } : {}),
    };
    delete (responsePayload as any).raw;

    if (wantsStream) {
      sendStreamEvent({ done: true, httpStatus, result: responsePayload });
      res.end();
    } else {
      res.status(httpStatus).json(responsePayload);
    }
  } catch (error: any) {
    if (wantsStream && res.headersSent) {
      sendStreamEvent({
        done: true,
        httpStatus: 500,
        result: {
          success: false,
          verified: false,
          status: 'INVALID_RECEIPT',
          message: error.message || 'PayProof Telebirr verification failed.',
        },
      });
      res.end();
    } else {
      res.status(500).json({
        success: false,
        verified: false,
        error: 'Verification processing failed',
        details: error.message,
      });
    }
  }
};
