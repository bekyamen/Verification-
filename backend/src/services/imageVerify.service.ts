/**
 * imageVerify.service.ts
 *
 * Shared image/PDF verification pipeline for both:
 *  - HTTP controller (verification.controller.ts → verifyImagePayload)
 *  - Telegram bot (telegram/bot.ts → photo / document handlers)
 *
 * Performance features:
 *  - Overlapped OCR and QR decode (OCR started immediately before QR)
 *  - Direct early return on usable QR references (skipping OCR wait)
 *  - Bypasses doomed CBE token endpoints when CBE_TOKEN_ROUTE !== 'on'
 *  - Single verification call on the OCR path
 *  - Exact 422 user-friendly error on unreadable receipts
 *  - Single [perf] timing log line
 */

import { parseFileBuffer } from './receiptParser.service';
import { decodeReceiptQr } from './qrDecoder';
import { dissectPayload } from './linkDissector';
import { parseReceiptLink } from './receiptLink';
import { extractAndValidateAwashUrl } from './verifyAwash';
import { parseBoaReferenceAndSuffix, tryDecryptBoaQrPayload, validateBoaReceiptUrl } from './verifyAbyssinia';
import { processVerification } from './verification.service';
import { verifyReceiptWithPayProof, PayProofProvider } from './payproof.service';
import { notifyAdminsOnCashierVerification } from './notification.service';
import prisma from '../utils/prisma';
import { Prisma } from '@prisma/client';
import sharp from 'sharp';
import {
  directTelebirrAvailable,
  recordDirectTelebirrFailure,
  recordDirectTelebirrSuccess,
} from './verifyTelebirr';
import logger from '../utils/logger';
import { buildDuplicateMessage } from '../utils/duplicateFormatter';
import {
  getOrganizationIdForBranch,
  reserveVerificationCredit,
  commitVerificationCredit,
  releaseVerificationCredit,
} from './quota.service';
import { buildQuotaExceededApiMessage } from '../telegram/billingMessages';

export interface ImageVerificationOptions {
  buffer: Buffer;
  mimetype: string;
  branchId?: string | null;
  cashierId: string;
  organizationId?: string;
  telegramUserId?: bigint | null;
  idempotencyKey?: string;
  skipQuota?: boolean;
  expectedAmount?: number;
  provider?: string;
  onProgress?: (stage: 'reading' | 'checking_bank') => void;
}

export interface VerificationOutcome {
  status: number;
  result: any;
}

function defaultPayProofReceiverLabel(provider: PayProofProvider): string {
  if (provider === 'AWASH') return 'Awash Account';
  if (provider === 'DASHEN') return 'Dashen Account';
  if (provider === 'CBE_BIRR') return 'CBE Birr Account';
  return 'SADA';
}

/**
 * Handle verification of PayProof-backed receipts (Telebirr, Awash Bank, Dashen Bank) with full DB persistence.
 * Commercial Bank of Ethiopia (CBE) and Bank of Abyssinia (BOA) never use PayProof.
 */
async function handlePayProofVerification(
  buffer: Buffer,
  mimetype: string,
  branchId: string | null | undefined,
  cashierId: string,
  organizationId?: string,
  expectedAmount?: number,
  onProgress?: (stage: 'reading' | 'checking_bank') => void,
  allowedProviders: PayProofProvider[] = ['TELEBIRR'],
  qrPayload?: string
): Promise<VerificationOutcome | null> {
  if (!process.env.PAYPROOF_SECRET_KEY && !process.env.PAYPROOF_API_KEY) return null;
  try {
    let registeredAccounts: Array<{ accountNumber: string; accountHolderName: string; bankName?: string }> = [];
    const allowedSet = new Set<string>(allowedProviders);
    let resolvedOrgId = organizationId;
    let accountsLoaded = false;
    if (resolvedOrgId) {
      try {
        const orgAccounts = await prisma.bankSettlementAccount.findMany({
          where: { organizationId: resolvedOrgId, isActive: true },
          select: { accountNumber: true, accountHolderName: true, bankName: true },
        });
        registeredAccounts = orgAccounts.filter((a) => allowedSet.has(String(a.bankName).toUpperCase()));
        accountsLoaded = true;
      } catch {
        // Fallback to branch lookup below if bankSettlementAccount query fails
      }
    }
    if (!accountsLoaded && branchId) {
      try {
        const branch = await prisma.branch.findUnique({
          where: { id: branchId },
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
        resolvedOrgId = branch?.organizationId ?? resolvedOrgId;
        const branchAccounts = branch?.organization?.bankSettlementAccounts ?? [];
        registeredAccounts = branchAccounts.filter((a: any) => allowedSet.has(String(a.bankName).toUpperCase()));
      } catch {
        // Continue if DB accounts query fails
      }
    }

    const ppOutcome = await verifyReceiptWithPayProof(buffer, 'receipt.jpg', mimetype, {
      expectedAmount,
      registeredAccounts,
      allowedProviders,
      expectedProvider: allowedProviders.length === 1 ? allowedProviders[0] : undefined,
      qrPayload,
      onProgress: onProgress ? (stage: string) => onProgress(stage as any) : undefined,
    });
    const resolvedProvider: PayProofProvider = ppOutcome.provider || allowedProviders[0] || 'TELEBIRR';

    if (ppOutcome.status === 'VERIFIED') {
      let savedRecord: any = null;
      if ((branchId || resolvedOrgId) && ppOutcome.reference) {
        try {
          const now = new Date();
          const verifiedTime = now;

          if (!resolvedOrgId && branchId) {
            const branch = await prisma.branch.findUnique({
              where: { id: branchId },
              select: { organizationId: true },
            });
            resolvedOrgId = branch?.organizationId;
          }
          const dupOrgId = resolvedOrgId;

          // Check if already verified across the organization
          const dup = await prisma.verificationRecord.findFirst({
            where: {
              provider: resolvedProvider,
              txnReference: ppOutcome.reference,
              status: 'VERIFIED',
              ...(dupOrgId
                ? { OR: [{ organizationId: dupOrgId }, { branch: { organizationId: dupOrgId } }] }
                : {}),
            },
            include: {
              branch: {
                include: {
                  organization: {
                    include: {
                      bankSettlementAccounts: true,
                    },
                  },
                },
              },
            },
          });

            if (dup) {
            logger.warn(`[image-verify] Duplicate ${resolvedProvider} receipt detected for ${ppOutcome.reference} in organization ${dupOrgId}`);
            if (branchId) {
              try {
                const today = new Date(new Date().setHours(0, 0, 0, 0));
                await prisma.dailyReport.upsert({
                  where: { branchId_reportDate: { branchId, reportDate: today } },
                  create: {
                    branchId,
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
                });
              } catch (_) {}
            }

            const matchedAccount = dup.branch?.organization?.bankSettlementAccounts?.find(
              (a: any) => a.accountNumber === dup.receivingAccount || a.bankName === resolvedProvider
            );
            const ownerName = dup.branch?.organization?.name || matchedAccount?.accountHolderName || 'Beki Plc';
            const receiverParty =
              ppOutcome.receiverName ||
              (ppOutcome.raw as any)?.to_name ||
              (ppOutcome.raw as any)?.pdf_link_data?.to_name ||
              matchedAccount?.accountHolderName ||
              defaultPayProofReceiverLabel(resolvedProvider);

            const dupMessage = buildDuplicateMessage({
              ownerName,
              isoDate: dup.verifiedAt || dup.createdAt,
              amount: Number(dup.amount),
              receiverParty,
              transactionDate: ppOutcome.transactionDate || dup.verifiedAt || dup.createdAt,
              verifiedAt: dup.verifiedAt || dup.createdAt,
            });

            return {
              status: 409,
              result: {
                status: 'FLAGGED_DUPLICATE',
                provider: resolvedProvider,
                txnReference: ppOutcome.reference,
                amount: Number(dup.amount),
                settledAmount: Number(dup.amount),
                verifiedAt: dup.verifiedAt?.toISOString(),
                recordId: dup.id,
                ownerName,
                receiverParty,
                message: dupMessage,
              },
            };
          }

          savedRecord = await prisma.$transaction(async (tx) => {
            const prior = branchId
              ? await tx.verificationRecord.findUnique({
                  where: {
                    branchId_provider_txnReference: {
                      branchId,
                      provider: resolvedProvider,
                      txnReference: ppOutcome.reference,
                    },
                  },
                })
              : await tx.verificationRecord.findFirst({
                  where: {
                    organizationId: dupOrgId || null,
                    branchId: null,
                    provider: resolvedProvider,
                    txnReference: ppOutcome.reference,
                  },
                });

            const isAlreadyVerified = prior?.status === 'VERIFIED';

            const ppFields = {
              amount: new Prisma.Decimal(ppOutcome.settledAmount),
              expectedAmount: expectedAmount ? new Prisma.Decimal(expectedAmount) : null,
              receivingAccount: ppOutcome.receiverAccount || null,
              payerPhone: ppOutcome.senderPhone || null,
              payerName: ppOutcome.senderName || null,
              receiptImageUrl: 'PAYPROOF_VERIFIED_RECEIPT',
              status: 'VERIFIED' as const,
              verifiedAt: verifiedTime,
            };

            const record = branchId
              ? await tx.verificationRecord.upsert({
                  where: {
                    branchId_provider_txnReference: {
                      branchId,
                      provider: resolvedProvider,
                      txnReference: ppOutcome.reference,
                    },
                  },
                  update: ppFields,
                  create: {
                    branchId,
                    organizationId: dupOrgId || null,
                    cashierId,
                    provider: resolvedProvider,
                    txnReference: ppOutcome.reference,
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
                    organizationId: dupOrgId || null,
                    cashierId,
                    provider: resolvedProvider,
                    txnReference: ppOutcome.reference,
                    ...ppFields,
                  },
                });

            if (branchId && !isAlreadyVerified) {
              const today = new Date(new Date().setHours(0, 0, 0, 0));
              await tx.dailyReport.upsert({
                where: { branchId_reportDate: { branchId, reportDate: today } },
                create: {
                  branchId,
                  reportDate: today,
                  totalRevenue: ppOutcome.settledAmount,
                  telebirrTotal: resolvedProvider === 'TELEBIRR' ? ppOutcome.settledAmount : 0,
                  cbeTotal: resolvedProvider === 'CBE_BIRR' ? ppOutcome.settledAmount : 0,
                  cashTotal: 0,
                  totalTransactions: 1,
                  duplicatesBlocked: 0,
                },
                update: {
                  totalRevenue: { increment: ppOutcome.settledAmount },
                  ...(resolvedProvider === 'TELEBIRR' ? { telebirrTotal: { increment: ppOutcome.settledAmount } } : {}),
                  ...(resolvedProvider === 'CBE_BIRR' ? { cbeTotal: { increment: ppOutcome.settledAmount } } : {}),
                  totalTransactions: { increment: 1 },
                },
              });
            }

            return record;
          });
        } catch (dbErr: any) {
          logger.warn(`[image-verify] Could not persist PayProof verification to DB: ${dbErr.message}`);
        }
      }

      // Notify business admin(s) when cashier completes a verification
      if (branchId && cashierId) {
        const notifyResult = savedRecord ? { ...savedRecord } : {
          status: 'VERIFIED',
          provider: resolvedProvider,
          txnReference: ppOutcome.reference || ppOutcome.txnReference,
          amount: ppOutcome.settledAmount,
          settledAmount: ppOutcome.settledAmount,
          payerName: ppOutcome.senderName,
          payerPhone: ppOutcome.senderPhone,
          receivingAccount: ppOutcome.receiverAccount,
          transactionDate: ppOutcome.transactionDate,
          verifiedAt: new Date(),
        };
        const receiverParty =
          ppOutcome.receiverName ||
          (ppOutcome.raw as any)?.to_name ||
          (ppOutcome.raw as any)?.pdf_link_data?.to_name ||
          defaultPayProofReceiverLabel(resolvedProvider);
        (notifyResult as any).receiverName = receiverParty;
        (notifyResult as any).receiverParty = receiverParty;
        (notifyResult as any).to_name = receiverParty;
        if (ppOutcome.transactionDate) {
          (notifyResult as any).transactionDate = ppOutcome.transactionDate;
        }

        void notifyAdminsOnCashierVerification({
          branchId,
          cashierId,
          result: notifyResult,
        }).catch((err) => {
          logger.warn(`[admin-notify] Failed to notify admin for ${resolvedProvider}: ${err.message}`);
        });
      }

      return {
        status: 200,
        result: {
          status: 'VERIFIED',
          provider: resolvedProvider,
          reference: ppOutcome.reference || ppOutcome.txnReference,
          txnReference: ppOutcome.reference || ppOutcome.txnReference,
          amount: ppOutcome.settledAmount,
          settledAmount: ppOutcome.settledAmount,
          totalDebitedAmount: ppOutcome.totalDebitedAmount,
          serviceFee: ppOutcome.serviceFee,
          payerName: ppOutcome.senderName,
          payerPhone: ppOutcome.senderPhone,
          receivingAccount: ppOutcome.receiverAccount,
          receiverName: ppOutcome.receiverName || (ppOutcome.raw as any)?.to_name || (ppOutcome.raw as any)?.pdf_link_data?.to_name,
          to_name: (ppOutcome.raw as any)?.to_name || ppOutcome.to_name || ppOutcome.receiverName || (resolvedProvider === 'TELEBIRR' ? 'SADA' : undefined),
          transactionDate: ppOutcome.transactionDate ? ppOutcome.transactionDate.toISOString() : undefined,
          message: ppOutcome.message,
          verifiedAt: new Date().toISOString(),
          recordId: savedRecord?.id,
        },
      };
    } else if (ppOutcome.status === 'AMOUNT_MISMATCH') {
      return {
        status: 400,
        result: {
          status: 'AMOUNT_MISMATCH',
          provider: resolvedProvider,
          txnReference: ppOutcome.reference,
          amount: ppOutcome.settledAmount,
          expectedAmount,
          message: ppOutcome.message,
        },
      };
    } else if (ppOutcome.status === 'ACCOUNT_NOT_REGISTERED' || ppOutcome.status === 'WRONG_RECEIVER') {
      return {
        status: 422,
        result: {
          status: 'ACCOUNT_NOT_REGISTERED',
          code: 'ACCOUNT_NOT_REGISTERED',
          provider: resolvedProvider,
          reference: ppOutcome.reference || ppOutcome.txnReference,
          txnReference: ppOutcome.reference || ppOutcome.txnReference,
          amount: ppOutcome.settledAmount,
          settledAmount: ppOutcome.settledAmount,
          totalDebitedAmount: ppOutcome.totalDebitedAmount,
          serviceFee: ppOutcome.serviceFee,
          receiverName:
            ppOutcome.receiverName ||
            (ppOutcome.raw as any)?.pdf_link_data?.to_name ||
            (ppOutcome.raw as any)?.to_name,
          to_name: (ppOutcome.raw as any)?.to_name || ppOutcome.to_name || ppOutcome.receiverName,
          receiverAccount: ppOutcome.receiverAccount,
          payerName: ppOutcome.senderName,
          payerPhone: ppOutcome.senderPhone,
          transactionDate: ppOutcome.transactionDate ? ppOutcome.transactionDate.toISOString() : undefined,
          verifiedAt: new Date().toISOString(),
          message: ppOutcome.message,
          raw: ppOutcome.raw,
        },
      };
    } else if (ppOutcome.code === 'SUBSCRIPTION_EXPIRED') {
      return {
        status: 402,
        result: {
          status: 'FAILED_UPSTREAM',
          code: 'SUBSCRIPTION_EXPIRED',
          provider: resolvedProvider,
          txnReference: ppOutcome.reference || null,
          message: ppOutcome.message,
        },
      };
    } else if (ppOutcome.status === 'INVALID_RECEIPT') {
      return {
        status: 422,
        result: {
          status: 'INVALID_RECEIPT',
          code: ppOutcome.code,
          provider: resolvedProvider,
          txnReference: ppOutcome.reference || null,
          message: ppOutcome.message,
        },
      };
    } else if (ppOutcome.status === 'FAILED_UPSTREAM') {
      return {
        status: 502,
        result: {
          status: 'FAILED_UPSTREAM',
          code: ppOutcome.code,
          provider: resolvedProvider,
          txnReference: ppOutcome.reference || null,
          message: ppOutcome.message,
        },
      };
    }
  } catch (err: any) {
    logger.warn(`[image-verify] PayProof execution error: ${err.message}`);
  }
  return null;
}

// ── Helper: First promise that fulfills with an acceptable value ──────────────
function firstUsable<T>(ps: Promise<T | null>[], ok: (v: T) => boolean): Promise<T | null> {
  return new Promise((resolve) => {
    let pending = ps.length;
    if (pending === 0) return resolve(null);
    const fail = () => {
      if (--pending === 0) resolve(null);
    };
    ps.forEach((p) =>
      p
        .then((v) => (v && ok(v) ? resolve(v) : fail()))
        .catch(fail)
    );
  });
}

// Shared Telebirr direct portal circuit breaker lives in verifyTelebirr.ts
export {
  directTelebirrAvailable,
  recordDirectTelebirrFailure,
  recordDirectTelebirrSuccess,
};

type DetectedProvider = 'CBE' | 'TELEBIRR' | 'AWASH' | 'DASHEN' | 'CBE_BIRR' | 'BOA' | 'UNKNOWN';

function classifyQrProvider(qr: string): DetectedProvider {
  if (/awashpay\.awashbank\.com|awashbank|awash\s*bank/i.test(qr)) return 'AWASH';
  if (/dashensuperapp\.com|dashenbank|dashen\s*bank|\bdashen\b/i.test(qr)) return 'DASHEN';
  if (/cbepay1\.cbe\.com\.et\/aureceipt|cbe\s*birr|cbebirr/i.test(qr)) return 'CBE_BIRR';
  if (/cs\.bankofabyssinia\.com|bankofabyssinia/i.test(qr) || tryDecryptBoaQrPayload(qr)) return 'BOA';
  if (/cbe\.com\.et|apps\.cbe|mbreceipt|\bFT[A-Z0-9]{8,16}\b/i.test(qr)) return 'CBE';
  if (/ethiotelecom\.et|transactioninfo|telebirr/i.test(qr)) return 'TELEBIRR';
  return 'UNKNOWN';
}

async function detectBrandByColor(buffer: Buffer, mimetype: string): Promise<DetectedProvider> {
  if (!mimetype.startsWith('image/')) return 'UNKNOWN';
  try {
    const { data, info } = await sharp(buffer)
      .resize(64, 64, { fit: 'fill' })
      .raw()
      .toBuffer({ resolveWithObject: true });

    let greenCount = 0;
    let purpleCount = 0;

    for (let i = 0; i < data.length; i += info.channels) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];

      // Telebirr brand green: g dominates r and b (e.g. #76B82A, #30D158, #82C341)
      if (g > 100 && g > r * 1.25 && g > b * 1.25) greenCount++;
      // CBE brand purple/burgundy: r and b dominate g (e.g. #701A75, #8B1D74)
      if (r > 60 && b > 60 && g < r * 0.75 && g < b * 0.75) purpleCount++;
    }

    if (purpleCount > 80 && purpleCount > greenCount * 1.5) return 'CBE';
    if (greenCount > 60 && greenCount > purpleCount * 1.5) return 'TELEBIRR';
  } catch {}
  return 'UNKNOWN';
}

export async function quickDetectProviderWithQr(
  buffer: Buffer,
  mimetype: string
): Promise<{ provider: DetectedProvider; qrPayload?: string }> {
  if (mimetype === 'application/pdf') {
    try {
      const pdfParse = require('pdf-parse');
      const parsed = await pdfParse(buffer, { max: 1 });
      const text = parsed.text || '';
      if (/awashpay\.awashbank\.com|AwashBank|Awash\s*Bank|AwashBirr/i.test(text)) return { provider: 'AWASH' };
      if (/dashensuperapp\.com|Dashen\s*Bank|Dashen\s*SuperApp/i.test(text)) return { provider: 'DASHEN' };
      if (/cbepay1\.cbe\.com\.et|CBE\s*Birr|CBEBirr/i.test(text)) return { provider: 'CBE_BIRR' };
      if (/cs\.bankofabyssinia\.com|Bank\s*of\s*Abyssinia|Abyssinia|Within\s*BOA/i.test(text)) return { provider: 'BOA' };
      if (/Commercial Bank of Ethiopia|CBE|\bFT[A-Z0-9]{8,14}\b/i.test(text)) return { provider: 'CBE' };
      if (/Telebirr|Ethio Telecom|Transfer Money/i.test(text)) return { provider: 'TELEBIRR' };
    } catch {}
  }

  // Run fast Sharp color analysis (~5ms) concurrently with QR decode
  const qrPromise = decodeReceiptQr(buffer, mimetype).catch(() => null);
  const colorProvider = await detectBrandByColor(buffer, mimetype);

  // If color already identifies Telebirr or CBE, give QR a brief 180ms window to yield qrPayload
  // instead of blocking 550ms on non-QR SMS screenshots
  const qrBudgetMs = colorProvider !== 'UNKNOWN' ? 180 : 450;
  let timer: NodeJS.Timeout | undefined;
  const qr = await Promise.race([
    qrPromise,
    new Promise<null>((r) => {
      timer = setTimeout(() => r(null), qrBudgetMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });

  if (qr) {
    const qrProvider = classifyQrProvider(qr);
    if (qrProvider !== 'UNKNOWN') {
      return { provider: qrProvider, qrPayload: qr };
    }
  }

  if (colorProvider !== 'UNKNOWN') {
    return { provider: colorProvider, qrPayload: qr ?? undefined };
  }

  return { provider: 'UNKNOWN', qrPayload: qr ?? undefined };
}

/**
 * Ultra-fast provider pre-detector (< 25ms on color-matched images).
 * Runs Sharp color histogram and QR detection concurrently to route automatically.
 */
export async function quickDetectProvider(
  buffer: Buffer,
  mimetype: string
): Promise<DetectedProvider> {
  const { provider } = await quickDetectProviderWithQr(buffer, mimetype);
  return provider;
}

function shouldChargeImageOutcome(outcome: VerificationOutcome): boolean {
  if (!outcome || outcome.status >= 500 || outcome.status === 502 || outcome.status === 402) {
    return false;
  }
  const r = outcome.result;
  if (!r) return false;

  if (
    r.status === 'FAILED_UPSTREAM' ||
    r.status === 'NEEDS_INPUT' ||
    r.status === 'NEEDS_SUFFIX' ||
    r.status === 'QUOTA_EXCEEDED' ||
    r.code === 'UNSUPPORTED_BANK' ||
    r.code === 'SUBSCRIPTION_EXPIRED' ||
    r.code === 'UNVERIFIABLE' ||
    r.awashResult === 'UNVERIFIABLE'
  ) {
    return false;
  }

  // Unreadable image / missing reference (OCR/QR failed before bank check)
  if (r.status === 'INVALID_RECEIPT' && !r.txnReference && !r.reference) {
    return false;
  }

  // Pre-bank ACCOUNT_NOT_REGISTERED (0 registered accounts on org, no bank API call made)
  if (
    (r.status === 'ACCOUNT_NOT_REGISTERED' || r.code === 'ACCOUNT_NOT_REGISTERED') &&
    !r.receiverAccount &&
    !r.receiverName &&
    !r.amount &&
    !r.settledAmount
  ) {
    return false;
  }

  return true;
}

export async function runImageVerification(
  opts: ImageVerificationOptions
): Promise<VerificationOutcome> {
  let reservationId: string | undefined;

  if (!opts.skipQuota && (opts.organizationId || opts.branchId)) {
    const orgId = opts.organizationId || (opts.branchId ? await getOrganizationIdForBranch(opts.branchId) : null);
    if (orgId) {
      const reservation = await reserveVerificationCredit({
        organizationId: orgId,
        userId: opts.cashierId,
        telegramUserId: opts.telegramUserId ?? null,
        idempotencyKey: opts.idempotencyKey ?? null,
      });
      if (!reservation.allowed) {
        return {
          status: 402,
          result: {
            status: 'QUOTA_EXCEEDED',
            code: 'QUOTA_EXCEEDED',
            message: buildQuotaExceededApiMessage(reservation.balance),
            balance: reservation.balance,
            resetAt: reservation.balance.monthlyResetAt,
          },
        };
      }
      reservationId = reservation.reservationId;
    }
  }

  try {
    const outcome = await runImageVerificationInner(opts);
    if (shouldChargeImageOutcome(outcome)) {
      await commitVerificationCredit(reservationId, {
        verificationRecordId: outcome.result?.recordId ?? outcome.result?.id ?? null,
        provider: outcome.result?.provider ?? opts.provider ?? null,
        txnReference: outcome.result?.txnReference ?? outcome.result?.reference ?? null,
        verificationResult: String(outcome.result?.status || outcome.status),
      });
    } else {
      await releaseVerificationCredit(
        reservationId,
        `Non-chargeable outcome (${outcome.result?.status || outcome.status})`
      );
    }
    return outcome;
  } catch (err: any) {
    await releaseVerificationCredit(reservationId, `Image verification error: ${err?.message || 'unknown'}`);
    throw err;
  }
}

async function verifyAwashImageLocally(params: {
  branchId?: string | null;
  cashierId: string;
  organizationId?: string;
  expectedAmount?: number;
  qrValue?: string | null;
  ocrText?: string;
  ocrTxnId?: string | null;
  ocrAmount?: number | null;
  onProgress?: (stage: 'reading' | 'checking_bank') => void;
}): Promise<VerificationOutcome> {
  const combinedText = [params.qrValue, params.ocrText].filter(Boolean).join('\n');
  const awashQr = extractAndValidateAwashUrl(params.qrValue || '');
  const awashOcr = extractAndValidateAwashUrl(params.ocrText || '');
  const awashUrlRes = awashQr?.ok ? awashQr : awashOcr?.ok ? awashOcr : null;

  if (awashUrlRes && awashUrlRes.ok) {
    try { params.onProgress?.('checking_bank'); } catch {}
    const outcome = await processVerification({
      branchId: params.branchId,
      cashierId: params.cashierId,
      organizationId: params.organizationId,
      provider: 'AWASH',
      txnReference: awashUrlRes.token,
      receiptUrl: awashUrlRes.url,
      tokenHash: awashUrlRes.tokenHash,
      amount: params.ocrAmount || undefined,
      expectedAmount: params.expectedAmount,
      rawText: combinedText,
      receiptImageUrl: 'UPLOADED_FILE_PROOF',
      skipQuota: true,
    });
    return { status: outcome.status, result: outcome.result };
  }

  return {
    status: 422,
    result: {
      status: 'INVALID_RECEIPT',
      awashResult: 'UNVERIFIABLE',
      code: 'UNVERIFIABLE',
      provider: 'AWASH',
      txnReference: params.ocrTxnId || null,
      amount: params.ocrAmount || null,
      message:
        `Awash Bank receipt detected${params.ocrTxnId ? ` (Txn ID ${params.ocrTxnId})` : ''}, but screenshots do not include the Awash receipt verification link. Please paste the Awash receipt link (https://awashpay.awashbank.com:8225/...) directly. No verification credit was deducted.`,
    },
  };
}

async function verifyBoaImageLocally(params: {
  branchId?: string | null;
  cashierId: string;
  organizationId?: string;
  expectedAmount?: number;
  qrValue: string | null;
  ocrText: string;
  ocrTxnId: string | null;
  ocrAmount: number | null;
  onProgress?: (stage: 'reading' | 'checking_bank') => void;
}): Promise<VerificationOutcome> {
  const combinedRawText = [params.qrValue, params.ocrText].filter(Boolean).join('\n');
  const qrDecoded = params.qrValue ? tryDecryptBoaQrPayload(params.qrValue) : null;
  const qrParsed = params.qrValue ? parseBoaReferenceAndSuffix({ rawText: params.qrValue }) : null;
  const combinedParsed = parseBoaReferenceAndSuffix({ rawText: combinedRawText });
  const ocrFtMatch = params.ocrText.match(/\b(FT[A-Z0-9]{8,20})\b/i);

  const txnReference =
    qrDecoded?.reference ||
    qrParsed?.reference ||
    combinedParsed.reference ||
    params.ocrTxnId ||
    (ocrFtMatch ? ocrFtMatch[1].toUpperCase() : null);

  const senderSuffix = qrParsed?.suffix || combinedParsed.suffix || undefined;

  const urlMatch = combinedRawText.match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/i);
  const urlCheck = urlMatch ? validateBoaReceiptUrl(urlMatch[0]) : null;
  const receiptUrl = urlCheck && urlCheck.ok ? urlCheck.url : undefined;

  if (!txnReference) {
    return {
      status: 422,
      result: {
        status: 'INVALID_RECEIPT',
        message: 'Hold steady, use good light, and fill the frame.',
        provider: 'BOA',
        txnReference: null,
      },
    };
  }

  try { params.onProgress?.('checking_bank'); } catch {}
  const normalized = combinedRawText ? dissectPayload(combinedRawText) : null;
  const outcome = await processVerification({
    branchId: params.branchId,
    cashierId: params.cashierId,
    organizationId: params.organizationId,
    provider: 'BOA',
    txnReference,
    receiptUrl,
    senderAccount: senderSuffix,
    amount: params.ocrAmount || qrDecoded?.amount || normalized?.amount || undefined,
    expectedAmount: params.expectedAmount,
    rawText: combinedRawText,
    receiptImageUrl: 'UPLOADED_FILE_PROOF',
    skipQuota: true,
  });

  return { status: outcome.status, result: outcome.result };
}

async function runImageVerificationInner(
  opts: ImageVerificationOptions
): Promise<VerificationOutcome> {
  const { buffer, mimetype, branchId, cashierId, organizationId, expectedAmount, provider: explicitProvider, onProgress } = opts;
  const t0 = Date.now();
  try { onProgress?.('reading'); } catch {}

  // ── Auto-Detect Provider If Not Explicitly Provided ─────────────────────────
  let effectiveProvider = explicitProvider;
  let detectedQrPayload: string | undefined;
  if (!effectiveProvider) {
    const detected = await quickDetectProviderWithQr(buffer, mimetype);
    detectedQrPayload = detected.qrPayload;
    if (detected.provider !== 'UNKNOWN') {
      effectiveProvider = detected.provider;
      logger.info(`[image-verify] Quick-detected provider: ${effectiveProvider} in ${Date.now() - t0}ms`);
    }
  }

  const hasPP = Boolean(process.env.PAYPROOF_SECRET_KEY || process.env.PAYPROOF_API_KEY);

  // ── Fast Path for AWASH (PayProof API like Telebirr, with local QR fallback) ──
  if (effectiveProvider === 'AWASH') {
    if (hasPP) {
      const pp = await handlePayProofVerification(
        buffer,
        mimetype,
        branchId,
        cashierId,
        organizationId,
        expectedAmount,
        onProgress,
        ['AWASH'],
        detectedQrPayload
      );
      if (pp && pp.status !== 502 && pp.result?.status !== 'FAILED_UPSTREAM') {
        logger.info(`[perf] path=awash-direct-pp status=${pp.result?.status} total=${Date.now() - t0}ms`);
        return pp;
      }
    }
    const [qrValue, ocrResult] = await Promise.all([
      Promise.race([
        decodeReceiptQr(buffer, mimetype).catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), 1200)),
      ]),
      parseFileBuffer(buffer, mimetype).catch(() => null),
    ]);
    return verifyAwashImageLocally({
      branchId,
      cashierId,
      organizationId,
      expectedAmount,
      qrValue,
      ocrText: ocrResult?.rawText || '',
      ocrTxnId: ocrResult?.txnReference || null,
      ocrAmount: ocrResult?.amount || null,
      onProgress,
    });
  }

  // ── Fast Path for DASHEN (PayProof API like Telebirr & Awash) ────────────────
  if (effectiveProvider === 'DASHEN') {
    if (hasPP) {
      const pp = await handlePayProofVerification(
        buffer,
        mimetype,
        branchId,
        cashierId,
        organizationId,
        expectedAmount,
        onProgress,
        ['DASHEN'],
        detectedQrPayload
      );
      if (pp && pp.status !== 502 && pp.result?.status !== 'FAILED_UPSTREAM') {
        logger.info(`[perf] path=dashen-direct-pp status=${pp.result?.status} total=${Date.now() - t0}ms`);
        return pp;
      }
    }
    return {
      status: 422,
      result: {
        status: 'INVALID_RECEIPT',
        provider: 'DASHEN',
        txnReference: null,
        message: 'Could not verify Dashen Bank receipt right now. Please upload a clearer screenshot or receipt PDF.',
      },
    };
  }

  // ── Fast Path for CBE_BIRR (PayProof API like Telebirr, Awash & Dashen; never Commercial Bank CBE)
  if (effectiveProvider === 'CBE_BIRR') {
    if (hasPP) {
      const pp = await handlePayProofVerification(
        buffer,
        mimetype,
        branchId,
        cashierId,
        organizationId,
        expectedAmount,
        onProgress,
        ['CBE_BIRR'],
        detectedQrPayload
      );
      if (pp && pp.status !== 502 && pp.result?.status !== 'FAILED_UPSTREAM') {
        logger.info(`[perf] path=cbebirr-direct-pp status=${pp.result?.status} total=${Date.now() - t0}ms`);
        return pp;
      }
    }
    return {
      status: 422,
      result: {
        status: 'INVALID_RECEIPT',
        provider: 'CBE_BIRR',
        txnReference: null,
        message: 'Could not verify CBE Birr receipt right now. Please upload a clearer screenshot or receipt PDF.',
      },
    };
  }

  // ── Fast Path for BOA (100% Independent Local Logic, ZERO PayProof calls) ─────
  if (effectiveProvider === 'BOA') {
    const qrValue = await Promise.race([
      decodeReceiptQr(buffer, mimetype).catch(() => null),
      new Promise<null>((r) => setTimeout(() => r(null), 1200)),
    ]);

    // If QR already gave us either a decrypted BOA receipt or a full BOA slip URL, verify immediately without starting OCR
    const qrDecoded = qrValue ? tryDecryptBoaQrPayload(qrValue) : null;
    const qrParsed = qrValue ? parseBoaReferenceAndSuffix({ rawText: qrValue }) : null;
    if (qrDecoded || (qrParsed?.reference && qrParsed?.suffix)) {
      return verifyBoaImageLocally({
        branchId,
        cashierId,
        organizationId,
        expectedAmount,
        qrValue,
        ocrText: '',
        ocrTxnId: null,
        ocrAmount: null,
        onProgress,
      });
    }

    const ocrResult = await parseFileBuffer(buffer, mimetype).catch(() => null);
    return verifyBoaImageLocally({
      branchId,
      cashierId,
      organizationId,
      expectedAmount,
      qrValue,
      ocrText: ocrResult?.rawText || '',
      ocrTxnId: ocrResult?.txnReference || null,
      ocrAmount: ocrResult?.amount || null,
      onProgress,
    });
  }

  // ── Fast Path for CBE (100% Local Logic, ZERO PayProof calls) ────────────────
  if (effectiveProvider === 'CBE') {
    const fullQrPromise = decodeReceiptQr(buffer, mimetype).catch(() => null);
    const ocrPromise = parseFileBuffer(buffer, mimetype).catch(() => null);

    const qrValue = await Promise.race([
      fullQrPromise,
      new Promise<null>((r) => setTimeout(() => r(null), 1200)),
    ]);

    const qrNormalized = qrValue ? dissectPayload(qrValue) : null;
    const qrIsCbeToken = !!(
      qrValue?.includes('mbreciept.cbe.com.et') || qrValue?.includes('mbreceipt.cbe.com.et')
    );
    const cbeTokenRouteDisabled = process.env.CBE_TOKEN_ROUTE === 'off';
    const isDoomedCbeToken = qrIsCbeToken && cbeTokenRouteDisabled;

    if (qrNormalized?.txnReference && !isDoomedCbeToken) {
      try { onProgress?.('checking_bank'); } catch {}
      const outcome = await processVerification({
        branchId,
        cashierId,
        organizationId,
        provider: 'CBE',
        txnReference: qrNormalized.txnReference,
        amount: expectedAmount || qrNormalized.amount || undefined,
        expectedAmount,
        receivingAccount: qrNormalized.receivingAccount,
        senderAccount: qrNormalized.senderAccount,
        payerPhone: qrNormalized.payerPhone,
        payerName: qrNormalized.payerName,
        printedDate: qrNormalized.printedDate,
        rawText: qrValue || '',
        receiptImageUrl: 'UPLOADED_FILE_PROOF',
        skipQuota: true,
      });
      return { status: outcome.status, result: outcome.result };
    }

    const ocrResult = await ocrPromise;
    const ocrText = ocrResult?.rawText || '';
    const ftMatch = ocrText.match(/\b(FT[A-Z0-9]{8,14})\b/i) ?? ocrText.match(/(FT[A-Z0-9]{10})/i);
    const txnReference = ftMatch ? ftMatch[1].toUpperCase() : (ocrResult?.txnReference || null);

    if (!txnReference) {
      return {
        status: 422,
        result: {
          status: 'INVALID_RECEIPT',
          message: 'Hold steady, use good light, and fill the frame.',
          provider: 'CBE',
          txnReference: null,
        },
      };
    }

    try { onProgress?.('checking_bank'); } catch {}
    const combinedRawText = [qrValue, ocrText].filter(Boolean).join('\n');
    const normalized = dissectPayload(combinedRawText);

    const outcome = await processVerification({
      branchId,
      cashierId,
      organizationId,
      provider: 'CBE',
      txnReference,
      amount: ocrResult?.amount || normalized.amount || undefined,
      expectedAmount,
      receivingAccount: normalized.receivingAccount,
      senderAccount: normalized.senderAccount,
      payerPhone: normalized.payerPhone,
      payerName: normalized.payerName,
      printedDate: normalized.printedDate,
      rawText: combinedRawText,
      receiptImageUrl: 'UPLOADED_FILE_PROOF',
      skipQuota: true,
    });

    return { status: outcome.status, result: outcome.result };
  }

  // Fast Path: When Telebirr is detected or explicit, route straight to PayProof!
  // No local QR decode, no Tesseract OCR, no CPU competition — sub-2s response.
  if (effectiveProvider === 'TELEBIRR' && hasPP) {
    const pp = await handlePayProofVerification(
      buffer, mimetype, branchId, cashierId, organizationId, expectedAmount, onProgress, ['TELEBIRR'], detectedQrPayload
    );
    if (pp) {
      logger.info(`[perf] path=telebirr-direct-pp status=${pp.result?.status} total=${Date.now() - t0}ms`);
      return pp;
    }
    // PayProof gave no usable answer: fall through to existing flow
  }

  // 1. PayProof fallback, memoized (one upload max), started only for Telebirr
  let ppPromise: Promise<VerificationOutcome | null> | null = null;
  const runPayProof = () =>
    (ppPromise ??= handlePayProofVerification(buffer, mimetype, branchId, cashierId, organizationId, expectedAmount, onProgress, ['TELEBIRR'], detectedQrPayload)
      .catch(() => null));
  if (hasPP && effectiveProvider === 'TELEBIRR') {
    runPayProof();
  }

  // 2. QR and OCR run in parallel, QR time-boxed to 1200ms
  const ocrPromise = parseFileBuffer(buffer, mimetype).catch(() => null);
  const fullQrPromise = decodeReceiptQr(buffer, mimetype).catch(() => null);
  const qrPromise = Promise.race([
    fullQrPromise,
    new Promise<null>((r) => setTimeout(() => r(null), 1200)),
  ]);

  // 3. First Telebirr reference wins
  const refFromQr = qrPromise.then((q) => {
    if (!q) return null;
    const n = dissectPayload(q);
    if (n.provider === 'TELEBIRR' && n.txnReference) return n.txnReference;
    const m = q.match(/receipt\/([A-Z0-9]{8,12})/i) || q.match(/\b(?=[A-Z0-9]*\d)([A-Z]{2,3}[A-Z0-9]{6,8})\b/i);
    return m ? m[1].toUpperCase() : null;
  });

  const refFromOcr = ocrPromise.then((o) => {
    if (!o) return null;
    if (o.provider === 'TELEBIRR' || /TELEBIRR|ETHIO TELECOM/i.test(o.rawText || '')) {
      if (o.txnReference) return o.txnReference;
      const m = (o.rawText || '').match(/\b(?=[A-Z0-9]*\d)([A-Z]{2,3}[A-Z0-9]{6,8})\b/i);
      return m ? m[1].toUpperCase() : null;
    }
    return null;
  });

  const ref = await firstUsable<string>([refFromQr, refFromOcr], (v) => !!v);

  // 4. Direct portal lookup raced against PayProof
  if (ref && directTelebirrAvailable()) {
    try { onProgress?.('checking_bank'); } catch {}
    const direct: Promise<VerificationOutcome | null> = Promise.race([
      processVerification({
        branchId,
        cashierId,
        organizationId,
        provider: 'TELEBIRR',
        txnReference: ref,
        expectedAmount,
        rawText: 'DIRECT_LOOKUP', // no receiptImageUrl on purpose
        skipQuota: true,
      }),
      new Promise<null>((r) => setTimeout(() => r(null), 3500)),
    ])
      .then((o: any) => {
        if (o && o.status !== 502 && o.result?.status !== 'FAILED_UPSTREAM') {
          recordDirectTelebirrSuccess();
          return { status: o.status, result: o.result };
        }
        recordDirectTelebirrFailure();
        return null;
      })
      .catch(() => {
        recordDirectTelebirrFailure();
        return null;
      });

    const winner = await firstUsable<VerificationOutcome>(
      [direct, ...(hasPP ? [runPayProof()] : [])],
      (v) => !!v
    );
    if (winner) {
      logger.info(`[perf] path=direct-or-pp ref=${ref} status=${winner.result?.status} total=${Date.now() - t0}ms`);
      return winner;
    }
  }

  // 5. No Telebirr ref found or direct+PayProof didn't resolve: CBE / OCR logic
  const qrValue = await fullQrPromise;
  const qrMs = Date.now() - t0;

  const qrIsReceiptUrl = !!qrValue && parseReceiptLink(qrValue) !== null;
  const qrIsCbeToken = qrIsReceiptUrl && !!(
    qrValue?.includes('mbreciept.cbe.com.et') || qrValue?.includes('mbreceipt.cbe.com.et')
  );

  const cbeTokenRouteDisabled = process.env.CBE_TOKEN_ROUTE === 'off';
  const isDoomedCbeToken = qrIsCbeToken && cbeTokenRouteDisabled;

  const qrNormalized = qrValue ? dissectPayload(qrValue) : null;
  const qrHasUsableRef = !!(qrNormalized && qrNormalized.txnReference && qrNormalized.provider !== 'UNKNOWN');

  // Step 5a: Fast-path for CBE QR receipts
  if (qrHasUsableRef && !isDoomedCbeToken && qrNormalized?.provider !== 'TELEBIRR') {
    try { onProgress?.('checking_bank'); } catch {}
    const qrProvider = (qrNormalized!.provider === 'UNKNOWN' ? explicitProvider : qrNormalized!.provider) || 'UNKNOWN';
    const outcome = await processVerification({
      branchId,
      cashierId,
      organizationId,
      provider: qrProvider as any,
      txnReference: qrNormalized!.txnReference,
      amount: expectedAmount || qrNormalized!.amount || undefined,
      expectedAmount,
      receivingAccount: qrNormalized!.receivingAccount,
      senderAccount: qrNormalized!.senderAccount,
      payerPhone: qrNormalized!.payerPhone,
      payerName: qrNormalized!.payerName,
      printedDate: qrNormalized!.printedDate,
      rawText: qrValue || '',
      receiptImageUrl: 'UPLOADED_FILE_PROOF',
      skipQuota: true,
    });

    if (outcome.status === 200 || outcome.status === 400 || (outcome.status === 422 && outcome.result?.status !== 'FAILED_UPSTREAM')) {
      const totalMs = Date.now() - t0;
      const dbMs = outcome.timings?.dbMs ?? 0;
      const bankMs = outcome.timings?.bankMs ?? 0;
      const statusStr = outcome.result?.status || outcome.status;

      logger.info(
        `[perf] qr=${qrMs}ms ocr=0ms db=${dbMs}ms bank=${bankMs}ms total=${totalMs}ms status=${statusStr} ref=${qrNormalized!.txnReference}`
      );

      return {
        status: outcome.status,
        result: outcome.result,
      };
    }
  }

  // Step 5b: Wait for OCR
  const ocrResult = await ocrPromise;
  const ocrMs = Date.now() - t0;
  const ocrText = ocrResult?.rawText || '';

  // Determine provider
  let detectedProvider = effectiveProvider || explicitProvider || ocrResult?.provider || 'UNKNOWN';
  if (detectedProvider === 'UNKNOWN') {
    if (/AWASH\s*BANK|AWASHBANK|AWASHBIRR|AWASHPAY\.AWASHBANK\.COM|EDRRF\s*CONTRIBUTION/i.test(ocrText)) {
      detectedProvider = 'AWASH';
    } else if (/DASHEN\s*BANK|DASHEN\s*SUPERAPP|DASHENSUPERAPP|RECEIPT\.DASHENSUPERAPP\.COM/i.test(ocrText)) {
      detectedProvider = 'DASHEN';
    } else if (/CBE\s*BIRR|CBEBIRR|CBEPAY1\.CBE\.COM\.ET/i.test(ocrText)) {
      detectedProvider = 'CBE_BIRR';
    } else if (/BANK\s*OF\s*ABYSSINIA|ABYSSINIA|WITHIN\s*BOA|CS\.BANKOFABYSSINIA\.COM|\bBOA\b/i.test(ocrText)) {
      detectedProvider = 'BOA';
    } else if (/CBE|COMMERCIAL BANK|\bFT[A-Z0-9]{8,14}\b/i.test(ocrText)) {
      detectedProvider = 'CBE';
    } else if (/TELEBIRR|ETHIO TELECOM/i.test(ocrText)) {
      detectedProvider = 'TELEBIRR';
    }
  }

  // Awash Bank handling: route through PayProof (just like Telebirr), falling back locally if PayProof is disabled/unavailable
  if (detectedProvider === 'AWASH') {
    if (hasPP) {
      const ppResult = await handlePayProofVerification(
        buffer,
        mimetype,
        branchId,
        cashierId,
        organizationId,
        expectedAmount,
        onProgress,
        ['AWASH']
      );
      if (ppResult && ppResult.status !== 502 && ppResult.result?.status !== 'FAILED_UPSTREAM') {
        logger.info(`[perf] path=awash-post-ocr-pp status=${ppResult.result?.status} total=${Date.now() - t0}ms`);
        return ppResult;
      }
    }
    return verifyAwashImageLocally({
      branchId,
      cashierId,
      organizationId,
      expectedAmount,
      qrValue,
      ocrText,
      ocrTxnId: ocrResult?.txnReference || null,
      ocrAmount: ocrResult?.amount || null,
      onProgress,
    });
  }

  // Dashen Bank handling: route through PayProof (just like Telebirr & Awash)
  if (detectedProvider === 'DASHEN') {
    if (hasPP) {
      const ppResult = await handlePayProofVerification(
        buffer,
        mimetype,
        branchId,
        cashierId,
        organizationId,
        expectedAmount,
        onProgress,
        ['DASHEN']
      );
      if (ppResult && ppResult.status !== 502 && ppResult.result?.status !== 'FAILED_UPSTREAM') {
        logger.info(`[perf] path=dashen-post-ocr-pp status=${ppResult.result?.status} total=${Date.now() - t0}ms`);
        return ppResult;
      }
    }
    return {
      status: 422,
      result: {
        status: 'INVALID_RECEIPT',
        provider: 'DASHEN',
        txnReference: ocrResult?.txnReference || null,
        message: 'Dashen Bank image verification requires PayProof or a clearer receipt image.',
      },
    };
  }

  // CBE Birr handling: route through PayProof (just like Telebirr, Awash & Dashen)
  if (detectedProvider === 'CBE_BIRR') {
    if (hasPP) {
      const ppResult = await handlePayProofVerification(
        buffer,
        mimetype,
        branchId,
        cashierId,
        organizationId,
        expectedAmount,
        onProgress,
        ['CBE_BIRR']
      );
      if (ppResult && ppResult.status !== 502 && ppResult.result?.status !== 'FAILED_UPSTREAM') {
        logger.info(`[perf] path=cbebirr-post-ocr-pp status=${ppResult.result?.status} total=${Date.now() - t0}ms`);
        return ppResult;
      }
    }
    return {
      status: 422,
      result: {
        status: 'INVALID_RECEIPT',
        provider: 'CBE_BIRR',
        txnReference: ocrResult?.txnReference || null,
        message: 'CBE Birr image verification requires PayProof or a clearer receipt image.',
      },
    };
  }

  // Independent BOA handling (NEVER routed through PayProof)
  if (detectedProvider === 'BOA') {
    return verifyBoaImageLocally({
      branchId,
      cashierId,
      organizationId,
      expectedAmount,
      qrValue,
      ocrText,
      ocrTxnId: ocrResult?.txnReference || null,
      ocrAmount: ocrResult?.amount || null,
      onProgress,
    });
  }

  // If OCR indicates Telebirr, await PayProof fallback
  if (detectedProvider === 'TELEBIRR' && hasPP) {
    logger.info('[image-verify] OCR detected Telebirr — awaiting PayProof fallback...');
    const ppResult = await runPayProof();
    if (ppResult) {
      logger.info(`[perf] Telebirr verified via PayProof post-OCR in total=${Date.now() - t0}ms`);
      return ppResult;
    }
  }

  // Extract reference
  let txnReference: string | null = null;
  if (detectedProvider === 'CBE') {
    const ftMatch = ocrText.match(/\b(FT[A-Z0-9]{8,14})\b/i) ?? ocrText.match(/(FT[A-Z0-9]{10})/i);
    if (ftMatch) {
      txnReference = ftMatch[1].toUpperCase();
    }
  } else {
    txnReference = ocrResult?.txnReference || null;
  }

  // Fallback: dissect combined text
  if (!txnReference) {
    const combined = [qrValue, ocrText].filter(Boolean).join('\n');
    const norm = dissectPayload(combined);
    if (norm.txnReference) {
      txnReference = norm.txnReference;
      if (detectedProvider === 'UNKNOWN' && norm.provider && norm.provider !== 'UNKNOWN') {
        detectedProvider = norm.provider;
      }
    }
  }

  // Handle AWASH / BOA if discovered via dissectPayload (Awash uses PayProof when available; BOA never calls PayProof)
  if (detectedProvider === 'AWASH') {
    if (hasPP) {
      const ppResult = await handlePayProofVerification(
        buffer,
        mimetype,
        branchId,
        cashierId,
        organizationId,
        expectedAmount,
        onProgress,
        ['AWASH']
      );
      if (ppResult && ppResult.status !== 502 && ppResult.result?.status !== 'FAILED_UPSTREAM') {
        return ppResult;
      }
    }
    return verifyAwashImageLocally({
      branchId,
      cashierId,
      organizationId,
      expectedAmount,
      qrValue,
      ocrText,
      ocrTxnId: txnReference,
      ocrAmount: ocrResult?.amount || null,
      onProgress,
    });
  }

  if (detectedProvider === 'DASHEN') {
    if (hasPP) {
      const ppResult = await handlePayProofVerification(
        buffer,
        mimetype,
        branchId,
        cashierId,
        organizationId,
        expectedAmount,
        onProgress,
        ['DASHEN']
      );
      if (ppResult && ppResult.status !== 502 && ppResult.result?.status !== 'FAILED_UPSTREAM') {
        return ppResult;
      }
    }
    return {
      status: 422,
      result: {
        status: 'INVALID_RECEIPT',
        provider: 'DASHEN',
        txnReference: txnReference || null,
        message: 'Dashen Bank verification service is currently unavailable for this receipt.',
      },
    };
  }

  if (detectedProvider === 'CBE_BIRR') {
    if (hasPP) {
      const ppResult = await handlePayProofVerification(
        buffer,
        mimetype,
        branchId,
        cashierId,
        organizationId,
        expectedAmount,
        onProgress,
        ['CBE_BIRR']
      );
      if (ppResult && ppResult.status !== 502 && ppResult.result?.status !== 'FAILED_UPSTREAM') {
        return ppResult;
      }
    }
    return {
      status: 422,
      result: {
        status: 'INVALID_RECEIPT',
        provider: 'CBE_BIRR',
        txnReference: txnReference || null,
        message: 'CBE Birr verification service is currently unavailable for this receipt.',
      },
    };
  }

  if (detectedProvider === 'BOA') {
    return verifyBoaImageLocally({
      branchId,
      cashierId,
      organizationId,
      expectedAmount,
      qrValue,
      ocrText,
      ocrTxnId: txnReference,
      ocrAmount: ocrResult?.amount || null,
      onProgress,
    });
  }

  // Unreadable receipt handling
  if (!txnReference || detectedProvider === 'UNKNOWN') {
    const isCbeBirrOcr = /CBE\s*BIRR|CBEBIRR|CBEPAY1\.CBE\.COM\.ET/i.test(ocrText);
    const mentionsLocalOnlyBank =
      !isCbeBirrOcr &&
      /(?:CBE|COMMERCIAL\s*BANK|BOA|ABYSSINIA|ZEMEN|M-?PESA|SIINQEE)/i.test(ocrText);
    // If PayProof can resolve Telebirr/Awash/Dashen/CBE Birr receipts (never Commercial Bank CBE or BOA), check PayProof result
    if (
      hasPP &&
      !mentionsLocalOnlyBank &&
      (!effectiveProvider ||
        effectiveProvider === 'TELEBIRR' ||
        effectiveProvider === 'AWASH' ||
        effectiveProvider === 'DASHEN' ||
        effectiveProvider === 'CBE_BIRR')
    ) {
      const ppFallback = ppPromise
        ? await runPayProof()
        : await handlePayProofVerification(
            buffer,
            mimetype,
            branchId,
            cashierId,
            organizationId,
            expectedAmount,
            onProgress,
            ['TELEBIRR', 'AWASH', 'DASHEN', 'CBE_BIRR']
          );
      if (ppFallback) {
        return ppFallback;
      }
    }

    const totalMs = Date.now() - t0;
    logger.warn(
      `[perf] qr=${qrMs}ms ocr=${ocrMs}ms db=0ms bank=0ms total=${totalMs}ms status=INVALID_RECEIPT ref=none`
    );
    return {
      status: 422,
      result: {
        status: 'INVALID_RECEIPT',
        message: 'Hold steady, use good light, and fill the frame.',
        provider: detectedProvider,
        txnReference: null,
      },
    };
  }

  // Final verification call (CBE, or Telebirr fallback)
  try { onProgress?.('checking_bank'); } catch {}

  // If Telebirr, prioritize PayProof and avoid direct scraping when unreachable from this network
  if (detectedProvider === 'TELEBIRR') {
    if (hasPP) {
      const ppResult = await runPayProof();
      if (ppResult) return ppResult;
    }
    if (!directTelebirrAvailable()) {
      return {
        status: 502,
        result: {
          status: 'FAILED_UPSTREAM',
          message: 'Telebirr verification service is currently unreachable. Please retry shortly.',
          provider: 'TELEBIRR',
          txnReference,
        },
      };
    }
  }

  const combinedRawText = [qrValue, ocrText].filter(Boolean).join('\n');
  const normalized = dissectPayload(combinedRawText);

  const outcome = await processVerification({
    branchId,
    cashierId,
    organizationId,
    provider: detectedProvider as any,
    txnReference,
    amount: ocrResult?.amount || normalized.amount || undefined,
    expectedAmount,
    receivingAccount: normalized.receivingAccount,
    senderAccount: normalized.senderAccount,
    payerPhone: normalized.payerPhone,
    payerName: normalized.payerName,
    printedDate: normalized.printedDate,
    rawText: combinedRawText,
    receiptImageUrl: 'UPLOADED_FILE_PROOF',
    skipQuota: true,
  });

  // If Telebirr direct verification was unreachable and PayProof is available, failover to PayProof
  if (
    detectedProvider === 'TELEBIRR' &&
    (outcome.status === 502 || outcome.result?.status === 'FAILED_UPSTREAM') &&
    hasPP
  ) {
    logger.info('[image-verify] Telebirr direct verification unreachable — failing over to PayProof API...');
    const ppResult = await runPayProof();
    if (ppResult) return ppResult;
  }

  const totalMs = Date.now() - t0;
  const dbMs = outcome.timings?.dbMs ?? 0;
  const bankMs = outcome.timings?.bankMs ?? 0;
  const statusStr = outcome.result?.status || outcome.status;

  logger.info(
    `[perf] qr=${qrMs}ms ocr=${ocrMs}ms db=${dbMs}ms bank=${bankMs}ms total=${totalMs}ms status=${statusStr} ref=${txnReference}`
  );

  return {
    status: outcome.status,
    result: outcome.result,
  };
}

/**
 * Race PayProof against direct lookup (Step 4 interface)
 */
export async function verifyImage(
  image: Buffer,
  qrPayload?: string,
  ref?: string,
  options?: Partial<ImageVerificationOptions>
) {
  const attempts: Promise<any>[] = [];

  attempts.push(
    handlePayProofVerification(
      image,
      options?.mimetype || 'image/jpeg',
      options?.branchId || '',
      options?.cashierId || '',
      options?.organizationId,
      options?.expectedAmount,
      options?.onProgress
    ).then((r) => {
      if (!r) throw new Error('PayProof returned null');
      return { source: 'payproof', ...r };
    })
  );

  if (ref && directTelebirrAvailable()) {
    attempts.push(
      processVerification({
        branchId: options?.branchId || '',
        cashierId: options?.cashierId || '',
        provider: 'TELEBIRR',
        txnReference: ref,
        expectedAmount: options?.expectedAmount,
        rawText: 'DIRECT_LOOKUP',
      }).then((r) => {
        if (!r) throw new Error('Direct fetch returned null');
        return { source: 'telebirr', ...r };
      })
    );
  }

  return Promise.any(attempts);
}
