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

import crypto from 'crypto';
import {
  parseFileBuffer,
  extractTelebirrCropReference,
  extractTelebirrReference,
  looksLikeTelebirrText,
} from './receiptParser.service';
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
  providerHint?: string;
  qrPayload?: string;
  liveCapture?: boolean;
  onProgress?: (stage: 'reading' | 'checking_bank') => void;
}

export interface VerificationOutcome {
  status: number;
  result: any;
}

interface ImageDupEntry {
  provider: PayProofProvider;
  txnReference: string;
  amount: number;
  verifiedAt?: string;
  recordId?: string;
  ownerName: string;
  receiverParty: string;
  transactionDate?: string;
  createdAtMs: number;
}

const IMAGE_DUP_TTL_MS = 24 * 60 * 60 * 1000;
const IMAGE_DUP_MAX_ENTRIES = 500;
const imageDupCache = new Map<string, ImageDupEntry>();

export function clearImageDupCache(): void {
  imageDupCache.clear();
}

function getImageHashKey(buffer: Buffer, scopeOrgId?: string | null, providerScope?: string): string | null {
  if (!scopeOrgId || !buffer || buffer.length === 0) return null;
  const prov = (providerScope || 'AUTO').trim().toUpperCase();
  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  return `${scopeOrgId}:${prov}:${hash}`;
}

function getCachedImageDuplicate(buffer: Buffer, scopeOrgId?: string | null, providerScope?: string): ImageDupEntry | null {
  const key = getImageHashKey(buffer, scopeOrgId, providerScope);
  if (!key) return null;
  const entry = imageDupCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.createdAtMs > IMAGE_DUP_TTL_MS) {
    imageDupCache.delete(key);
    return null;
  }
  return entry;
}

function cacheVerifiedImageHash(
  buffer: Buffer,
  scopeOrgId: string | null | undefined,
  providerScope: string,
  hadExplicitOrHintProvider: boolean,
  entry: Omit<ImageDupEntry, 'createdAtMs'>
): void {
  const keys = [getImageHashKey(buffer, scopeOrgId, providerScope)];
  if (!hadExplicitOrHintProvider) {
    keys.push(getImageHashKey(buffer, scopeOrgId, 'AUTO'));
  }
  for (const key of keys) {
    if (!key) continue;
    if (imageDupCache.size >= IMAGE_DUP_MAX_ENTRIES) {
      const oldestKey = imageDupCache.keys().next().value;
      if (oldestKey) imageDupCache.delete(oldestKey);
    }
    imageDupCache.set(key, { ...entry, createdAtMs: Date.now() });
  }
}

function defaultPayProofReceiverLabel(provider: PayProofProvider): string {
  if (provider === 'AWASH') return 'Awash Account';
  if (provider === 'DASHEN') return 'Dashen Account';
  if (provider === 'CBE_BIRR') return 'CBE Birr Account';
  return 'SADA';
}

async function findVerifiedDuplicateFast(params: {
  provider: PayProofProvider;
  txnReference: string;
  organizationId?: string;
  branchId?: string | null;
  ownerNameHint?: string;
  registeredAccounts?: Array<{ accountNumber: string; accountHolderName: string; bankName?: string }>;
  receiverNameOverride?: string;
  transactionDateOverride?: Date;
  skipCreditDeduction?: boolean;
}): Promise<VerificationOutcome | null> {
  const { provider, txnReference, organizationId, branchId } = params;
  if (!txnReference || (!organizationId && !branchId)) return null;

  try {
    let dupOrgId = organizationId;
    if (!dupOrgId && branchId) {
      const branch = await prisma.branch.findUnique({
        where: { id: branchId },
        select: { organizationId: true },
      });
      dupOrgId = branch?.organizationId;
    }

    const dup = await prisma.verificationRecord.findFirst({
      where: {
        provider,
        txnReference,
        status: 'VERIFIED',
        ...(dupOrgId
          ? { OR: [{ organizationId: dupOrgId }, { branch: { organizationId: dupOrgId } }] }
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

    if (!dup) return null;

    logger.warn(`[image-verify] Duplicate ${provider} receipt detected for ${txnReference} in organization ${dupOrgId}`);
    if (branchId) {
      const today = new Date(new Date().setHours(0, 0, 0, 0));
      void prisma.dailyReport
        .upsert({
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
        })
        .catch(() => {});
    }

    const matchedAccount = (params.registeredAccounts ?? []).find(
      (a) => a.accountNumber === dup.receivingAccount || String(a.bankName || '').toUpperCase() === provider
    );
    const ownerName =
      params.ownerNameHint ||
      (dup as any).branch?.organization?.name ||
      matchedAccount?.accountHolderName ||
      'Beki Plc';
    const receiverParty =
      params.receiverNameOverride ||
      matchedAccount?.accountHolderName ||
      defaultPayProofReceiverLabel(provider);

    const dupMessage = buildDuplicateMessage({
      ownerName,
      isoDate: dup.verifiedAt || dup.createdAt,
      amount: Number(dup.amount),
      receiverParty,
      transactionDate: params.transactionDateOverride || dup.verifiedAt || dup.createdAt,
      verifiedAt: dup.verifiedAt || dup.createdAt,
    });

    return {
      status: 409,
      result: {
        status: 'FLAGGED_DUPLICATE',
        provider,
        txnReference,
        amount: Number(dup.amount),
        settledAmount: Number(dup.amount),
        verifiedAt: dup.verifiedAt?.toISOString(),
        recordId: dup.id,
        ownerName,
        receiverParty,
        message: dupMessage,
        ...(params.skipCreditDeduction ? { skipCreditDeduction: true } : {}),
      },
    };
  } catch (err: any) {
    logger.warn(`[image-verify] Fast duplicate check error: ${err?.message || 'unknown'}`);
    return null;
  }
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
  qrPayload?: string,
  signal?: AbortSignal,
  skipResize = false
): Promise<VerificationOutcome | null> {
  if (!process.env.PAYPROOF_SECRET_KEY && !process.env.PAYPROOF_API_KEY) return null;
  try {
    const allowedSet = new Set<string>(allowedProviders);

    // Load registered settlement accounts + org name CONCURRENTLY with PayProof upload/poll
    // so image upload starts at t=0ms without waiting on Postgres round-trips.
    const accountContextPromise: Promise<{
      resolvedOrgId?: string;
      ownerName?: string;
      registeredAccounts: Array<{ accountNumber: string; accountHolderName: string; bankName?: string }>;
    }> = (async () => {
      let resolvedOrgId = organizationId;
      let ownerName: string | undefined;
      let registeredAccounts: Array<{ accountNumber: string; accountHolderName: string; bankName?: string }> = [];
      let accountsLoaded = false;

      if (resolvedOrgId) {
        try {
          const [orgAccounts, orgRow] = await Promise.all([
            prisma.bankSettlementAccount.findMany({
              where: { organizationId: resolvedOrgId, isActive: true },
              select: { accountNumber: true, accountHolderName: true, bankName: true },
            }),
            typeof (prisma as any).organization?.findUnique === 'function'
              ? (prisma as any).organization
                  .findUnique({ where: { id: resolvedOrgId }, select: { name: true } })
                  .catch(() => null)
              : Promise.resolve(null),
          ]);
          registeredAccounts = orgAccounts.filter((a) => allowedSet.has(String(a.bankName).toUpperCase()));
          ownerName = orgRow?.name || ownerName;
          accountsLoaded = true;
        } catch {
          // Fallback to branch lookup below if bankSettlementAccount query fails
        }
      }

      if (!accountsLoaded && branchId) {
        try {
          const branch = await prisma.branch.findUnique({
            where: { id: branchId },
            select: {
              organizationId: true,
              organization: {
                select: {
                  name: true,
                  bankSettlementAccounts: {
                    where: { isActive: true },
                    select: { accountNumber: true, accountHolderName: true, bankName: true },
                  },
                },
              },
            },
          });
          resolvedOrgId = branch?.organizationId ?? resolvedOrgId;
          ownerName = branch?.organization?.name || ownerName;
          const branchAccounts = branch?.organization?.bankSettlementAccounts ?? [];
          registeredAccounts = branchAccounts.filter((a: any) => allowedSet.has(String(a.bankName).toUpperCase()));
        } catch {
          // Continue if DB accounts query fails
        }
      }

      return { resolvedOrgId, ownerName, registeredAccounts };
    })();

    const ppOutcome = await verifyReceiptWithPayProof(buffer, 'receipt.jpg', mimetype, {
      expectedAmount,
      registeredAccounts: accountContextPromise.then((ctx) => ctx.registeredAccounts),
      allowedProviders,
      expectedProvider: allowedProviders.length === 1 ? allowedProviders[0] : undefined,
      qrPayload,
      skipResize,
      signal,
      onProgress: onProgress ? (stage: string) => onProgress(stage as any) : undefined,
    });
    const resolvedProvider: PayProofProvider = ppOutcome.provider || allowedProviders[0] || 'TELEBIRR';

    if (ppOutcome.status === 'VERIFIED') {
      const accountCtx = await accountContextPromise;
      let resolvedOrgId = accountCtx.resolvedOrgId ?? organizationId;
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

          // Lightweight duplicate check across the organization (shared helper)
          const dupOutcome = await findVerifiedDuplicateFast({
            provider: resolvedProvider,
            txnReference: ppOutcome.reference,
            organizationId: dupOrgId,
            branchId,
            ownerNameHint: accountCtx.ownerName,
            registeredAccounts: accountCtx.registeredAccounts,
            receiverNameOverride:
              ppOutcome.receiverName ||
              (ppOutcome.raw as any)?.to_name ||
              (ppOutcome.raw as any)?.pdf_link_data?.to_name ||
              undefined,
            transactionDateOverride: ppOutcome.transactionDate,
            skipCreditDeduction: false,
          });
          if (dupOutcome) {
            return dupOutcome;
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
    let centerGreen = 0;
    let centerPurple = 0;

    for (let y = 0; y < 64; y++) {
      const inCenterY = y >= 10 && y < 54;
      for (let x = 0; x < 64; x++) {
        const idx = (y * 64 + x) * info.channels;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const inCenter = inCenterY && x >= 10 && x < 54;

        // Telebirr brand green (camera white-balance tolerant)
        if (g > 90 && g > r * 1.18 && g > b * 1.18) {
          greenCount++;
          if (inCenter) centerGreen++;
        }
        // CBE brand purple/burgundy
        if (r > 55 && b > 55 && g < r * 0.78 && g < b * 0.78) {
          purpleCount++;
          if (inCenter) centerPurple++;
        }
      }
    }

    if ((purpleCount > 80 || centerPurple > 45) && purpleCount > greenCount * 1.5) return 'CBE';
    if ((greenCount > 60 || centerGreen > 35) && greenCount > purpleCount * 1.5) return 'TELEBIRR';
  } catch {}
  return 'UNKNOWN';
}

export async function quickDetectProviderWithQr(
  buffer: Buffer,
  mimetype: string,
  options?: { fastMode?: boolean }
): Promise<{ provider: DetectedProvider; qrPayload?: string; qrChecked?: boolean }> {
  const fastMode = Boolean(options?.fastMode);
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

  // Run fast Sharp color analysis (~5ms) FIRST; skip synchronous full-image jsQR
  // whenever brand color already identifies Telebirr or CBE (prevents CPU block).
  const colorProvider = await detectBrandByColor(buffer, mimetype);
  if (colorProvider === 'TELEBIRR' || colorProvider === 'CBE') {
    return { provider: colorProvider, qrChecked: false };
  }

  const qrPromise = decodeReceiptQr(buffer, mimetype, { fastMode }).catch(() => null);
  let timer: NodeJS.Timeout | undefined;
  const qr = await Promise.race([
    qrPromise,
    new Promise<null>((r) => {
      timer = setTimeout(() => r(null), fastMode ? 260 : 450);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });

  if (qr) {
    const qrProvider = classifyQrProvider(qr);
    if (qrProvider !== 'UNKNOWN') {
      return { provider: qrProvider, qrPayload: qr, qrChecked: true };
    }
  }

  if (colorProvider !== 'UNKNOWN') {
    return { provider: colorProvider, qrPayload: qr ?? undefined, qrChecked: true };
  }

  return { provider: 'UNKNOWN', qrPayload: qr ?? undefined, qrChecked: true };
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
    r.skipCreditDeduction === true ||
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
  const scopeOrgId = opts.organizationId || (opts.branchId ? await getOrganizationIdForBranch(opts.branchId).catch(() => null) : null);
  const hashProviderScope = (opts.provider || opts.providerHint || '').trim().toUpperCase() || undefined;

  // Instant SHA-256 duplicate pre-check (<1ms): returns cached duplicate without PayProof or charging a credit
  const cachedDup = getCachedImageDuplicate(opts.buffer, scopeOrgId, hashProviderScope);
  if (cachedDup) {
    logger.warn(`[image-verify] Instant image-hash duplicate hit for ${cachedDup.txnReference} (0ms, 0 credits)`);
    if (opts.branchId) {
      const today = new Date(new Date().setHours(0, 0, 0, 0));
      void prisma.dailyReport
        .upsert({
          where: { branchId_reportDate: { branchId: opts.branchId, reportDate: today } },
          create: {
            branchId: opts.branchId,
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
    const baseDate = cachedDup.verifiedAt ? new Date(cachedDup.verifiedAt) : new Date();
    const txDate = cachedDup.transactionDate ? new Date(cachedDup.transactionDate) : baseDate;
    return {
      status: 409,
      result: {
        status: 'FLAGGED_DUPLICATE',
        provider: cachedDup.provider,
        txnReference: cachedDup.txnReference,
        amount: cachedDup.amount,
        settledAmount: cachedDup.amount,
        verifiedAt: cachedDup.verifiedAt,
        recordId: cachedDup.recordId,
        ownerName: cachedDup.ownerName,
        receiverParty: cachedDup.receiverParty,
        skipCreditDeduction: true,
        message: buildDuplicateMessage({
          ownerName: cachedDup.ownerName,
          isoDate: baseDate,
          amount: cachedDup.amount,
          receiverParty: cachedDup.receiverParty,
          transactionDate: txDate,
          verifiedAt: baseDate,
        }),
      },
    };
  }

  let reservationId: string | undefined;

  if (!opts.skipQuota && scopeOrgId) {
    const reservation = await reserveVerificationCredit({
      organizationId: scopeOrgId,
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

  try {
    const outcome = await runImageVerificationInner(opts);

    if (
      scopeOrgId &&
      (outcome.result?.status === 'VERIFIED' || outcome.result?.status === 'FLAGGED_DUPLICATE') &&
      (outcome.result?.txnReference || outcome.result?.reference)
    ) {
      const r = outcome.result;
      const resolvedProv = (String(r.provider || 'TELEBIRR').toUpperCase() as PayProofProvider) || 'TELEBIRR';
      cacheVerifiedImageHash(
        opts.buffer,
        scopeOrgId,
        resolvedProv,
        Boolean(opts.provider || opts.providerHint),
        {
          provider: resolvedProv,
          txnReference: r.txnReference || r.reference,
          amount: Number(r.settledAmount ?? r.amount ?? 0),
          verifiedAt: r.verifiedAt || new Date().toISOString(),
          recordId: r.recordId ?? r.id,
          ownerName: r.ownerName || 'Beki Plc',
          receiverParty: r.receiverParty || r.receiverName || r.to_name || defaultPayProofReceiverLabel(resolvedProv),
          transactionDate: r.transactionDate,
        }
      );
    }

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
  const { buffer, mimetype, branchId, cashierId, organizationId, expectedAmount, onProgress } = opts;
  const explicitProvider = opts.provider ? opts.provider.trim().toUpperCase() : undefined;
  const hintedProvider = !explicitProvider && opts.providerHint ? opts.providerHint.trim().toUpperCase() : undefined;
  let detectedQrPayload: string | undefined = opts.qrPayload?.trim() || undefined;
  const qrClassified = detectedQrPayload ? classifyQrProvider(detectedQrPayload) : 'UNKNOWN';
  let effectiveProvider = explicitProvider || hintedProvider || (qrClassified !== 'UNKNOWN' ? qrClassified : undefined);
  const liveCapture = Boolean(opts.liveCapture);
  const t0 = Date.now();
  try { onProgress?.('reading'); } catch {}

  let qrAlreadyChecked = Boolean(detectedQrPayload);
  // ── Skip Detection When Bank Is Already Known (Explicit, Hint, or Client QR) ──
  if (!effectiveProvider) {
    const detected = await quickDetectProviderWithQr(buffer, mimetype, { fastMode: liveCapture });
    detectedQrPayload = detectedQrPayload || detected.qrPayload;
    if (detected.qrChecked) qrAlreadyChecked = true;
    if (detected.provider !== 'UNKNOWN') {
      effectiveProvider = detected.provider;
      logger.info(`[image-verify] Quick-detected provider: ${effectiveProvider} in ${Date.now() - t0}ms`);
    }
  } else {
    logger.info(
      `[image-verify] Provider known (${explicitProvider ? 'explicit' : hintedProvider ? 'hint' : 'client-qr'}: ${effectiveProvider}) — skipped detection`
    );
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
        detectedQrPayload,
        undefined,
        liveCapture
      );
      if (pp && pp.status !== 502 && pp.result?.status !== 'FAILED_UPSTREAM') {
        logger.info(`[perf] path=awash-direct-pp status=${pp.result?.status} total=${Date.now() - t0}ms`);
        return pp;
      }
    }
    const [qrValue, ocrResult] = await Promise.all([
      detectedQrPayload
        ? Promise.resolve(detectedQrPayload)
        : qrAlreadyChecked
        ? Promise.resolve(null)
        : Promise.race([
            decodeReceiptQr(buffer, mimetype, { fastMode: liveCapture }).catch(() => null),
            new Promise<null>((r) => setTimeout(() => r(null), liveCapture ? 320 : 1200)),
          ]),
      parseFileBuffer(buffer, mimetype, { fastMode: liveCapture }).catch(() => null),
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
        detectedQrPayload,
        undefined,
        liveCapture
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
        detectedQrPayload,
        undefined,
        liveCapture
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
    const qrValue = detectedQrPayload
      ? detectedQrPayload
      : qrAlreadyChecked
      ? null
      : await Promise.race([
          decodeReceiptQr(buffer, mimetype, { fastMode: liveCapture }).catch(() => null),
          new Promise<null>((r) => setTimeout(() => r(null), liveCapture ? 320 : 1200)),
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

    const ocrResult = await parseFileBuffer(buffer, mimetype, { fastMode: liveCapture }).catch(() => null);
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
    const fullQrPromise = detectedQrPayload
      ? Promise.resolve(detectedQrPayload)
      : qrAlreadyChecked
      ? Promise.resolve(null)
      : decodeReceiptQr(buffer, mimetype, { fastMode: liveCapture }).catch(() => null);
    const ocrPromise = parseFileBuffer(buffer, mimetype, { fastMode: liveCapture }).catch(() => null);

    const qrValue = detectedQrPayload
      ? detectedQrPayload
      : qrAlreadyChecked
      ? null
      : await Promise.race([
          fullQrPromise,
          new Promise<null>((r) => setTimeout(() => r(null), liveCapture ? 320 : 1200)),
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

  // Fast Path for TELEBIRR:
  // - If direct Ethio Telecom lookup is available: make direct lookup the main path (crop OCR/QR + dup pre-check -> Ethio Telecom)
  //   with PayProof running concurrently as fallback only if direct fails.
  // - Otherwise (cloud without direct/proxy): run PayProof in parallel with fast crop-OCR/QR duplicate pre-check
  //   so repeat scans return in ~0.5-1.2s without waiting for PayProof or charging a credit.
  // - On TIMEOUT (12s ceiling), fail fast and NEVER fall through to a second PayProof call.
  const isDefinitivePayProofOutcome = (outcome: VerificationOutcome | null): boolean => {
    const st = outcome?.result?.status;
    const code = outcome?.result?.code;
    if (!st) return false;
    if (
      st === 'VERIFIED' ||
      st === 'FLAGGED_DUPLICATE' ||
      st === 'AMOUNT_MISMATCH' ||
      st === 'ACCOUNT_NOT_REGISTERED' ||
      st === 'WRONG_RECEIVER'
    ) {
      return true;
    }
    if (
      code === 'SUBSCRIPTION_EXPIRED' ||
      code === 'RECEIPT_TOO_OLD' ||
      code === 'RECEIPT_EXPIRED' ||
      code === 'TIMEOUT'
    ) {
      return true;
    }
    if (code === 'UNSUPPORTED_BANK' && explicitProvider === 'TELEBIRR') {
      return true;
    }
    return false;
  };

  const clientTelebirrRef = (() => {
    if (!detectedQrPayload) return null;
    const n = dissectPayload(detectedQrPayload);
    if (n.provider === 'TELEBIRR' && n.txnReference) return n.txnReference;
    if (n.provider && n.provider !== 'UNKNOWN' && n.provider !== 'TELEBIRR') return null;
    return extractTelebirrReference(detectedQrPayload);
  })();

  let ppRawAttempted = false;
  let ppRawFallback: VerificationOutcome | null = null;
  let ppTimedOut = false;
  const quickRefBox: { value: { txnReference: string | null; amount: number | null; rawText: string } | null } = {
    value: null,
  };

  if (effectiveProvider === 'TELEBIRR') {
    const quickCropPromise: Promise<{ txnReference: string | null; amount: number | null; rawText: string } | null> =
      clientTelebirrRef
        ? Promise.resolve({ txnReference: clientTelebirrRef, amount: null, rawText: detectedQrPayload || '' })
        : extractTelebirrCropReference(buffer, mimetype, { fastMode: liveCapture })
            .then((res) => {
              quickRefBox.value = res;
              return res;
            })
            .catch(() => null);

    const dupPrecheckPromise: Promise<VerificationOutcome | null> = quickCropPromise.then(async (q) => {
      const quickRef = q?.txnReference;
      if (!quickRef) return null;
      return findVerifiedDuplicateFast({
        provider: 'TELEBIRR',
        txnReference: quickRef,
        organizationId,
        branchId,
        skipCreditDeduction: true,
      });
    });

    if (directTelebirrAvailable()) {
      // Main path: Direct Ethio Telecom portal lookup (~2-4s), PayProof runs concurrently as fallback if hasPP
      const quickCrop = await quickCropPromise;
      const dupHit = await dupPrecheckPromise;
      if (dupHit) {
        logger.info(`[perf] path=telebirr-dup-precheck ref=${quickCrop?.txnReference} total=${Date.now() - t0}ms`);
        return dupHit;
      }

      if (quickCrop?.txnReference) {
        try { onProgress?.('checking_bank'); } catch {}
        const directCall = processVerification({
          branchId,
          cashierId,
          organizationId,
          provider: 'TELEBIRR',
          txnReference: quickCrop.txnReference,
          amount: quickCrop.amount || undefined,
          expectedAmount,
          rawText: [detectedQrPayload, quickCrop.rawText].filter(Boolean).join('\n') || 'DIRECT_LOOKUP',
          receiptImageUrl: 'UPLOADED_FILE_PROOF',
          skipQuota: true,
        })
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

        const ppAbort = new AbortController();
        const ppConcurrent = hasPP
          ? (() => {
              ppRawAttempted = true;
              return handlePayProofVerification(
                buffer, mimetype, branchId, cashierId, organizationId, expectedAmount, onProgress, ['TELEBIRR'], detectedQrPayload, ppAbort.signal, liveCapture
              ).catch(() => null);
            })()
          : Promise.resolve(null);

        // Give direct lookup priority; PayProof runs concurrently and stops if direct succeeds
        const directRes = await directCall;
        if (directRes) {
          ppAbort.abort();
          logger.info(`[perf] path=telebirr-direct-main ref=${quickCrop.txnReference} status=${directRes.result?.status} total=${Date.now() - t0}ms`);
          return directRes;
        }
        const ppFallbackRes = await ppConcurrent;
        if (ppFallbackRes) {
          if (ppFallbackRes.result?.code === 'TIMEOUT') ppTimedOut = true;
          if (isDefinitivePayProofOutcome(ppFallbackRes)) {
            logger.info(`[perf] path=telebirr-direct-pp-fallback status=${ppFallbackRes.result?.status} total=${Date.now() - t0}ms`);
            return ppFallbackRes;
          }
          ppRawFallback = ppFallbackRes;
        }
      } else if (hasPP) {
        ppRawAttempted = true;
        const pp = await handlePayProofVerification(
          buffer, mimetype, branchId, cashierId, organizationId, expectedAmount, onProgress, ['TELEBIRR'], detectedQrPayload, undefined, liveCapture
        );
        if (pp?.result?.code === 'TIMEOUT') ppTimedOut = true;
        if (pp && isDefinitivePayProofOutcome(pp)) {
          logger.info(`[perf] path=telebirr-direct-pp status=${pp.result?.status} total=${Date.now() - t0}ms`);
          return pp;
        }
        ppRawFallback = pp;
      }
    } else if (hasPP) {
      // Cloud path (direct portal unavailable): check client QR dup synchronously if instant,
      // otherwise run PayProof + crop-OCR duplicate pre-check concurrently.
      if (clientTelebirrRef) {
        const instantDup = await dupPrecheckPromise;
        if (instantDup) {
          logger.info(`[perf] path=telebirr-qr-dup-precheck ref=${clientTelebirrRef} total=${Date.now() - t0}ms`);
          return instantDup;
        }
      }

      ppRawAttempted = true;
      const ppAbort = new AbortController();
      const ppPromiseRaw = handlePayProofVerification(
        buffer, mimetype, branchId, cashierId, organizationId, expectedAmount, onProgress, ['TELEBIRR'], detectedQrPayload, ppAbort.signal, liveCapture
      ).catch(() => null);

      const raceDupFirst = await firstUsable<VerificationOutcome>(
        [
          dupPrecheckPromise,
          ppPromiseRaw.then((pp) => (pp && isDefinitivePayProofOutcome(pp) ? pp : null)),
        ],
        (v) => Boolean(v)
      );

      if (raceDupFirst) {
        if (raceDupFirst.result?.skipCreditDeduction) {
          ppAbort.abort();
        }
        if (raceDupFirst.result?.code === 'TIMEOUT') ppTimedOut = true;
        logger.info(
          `[perf] path=${raceDupFirst.result?.skipCreditDeduction ? 'telebirr-dup-precheck' : 'telebirr-direct-pp'} status=${raceDupFirst.result?.status} total=${Date.now() - t0}ms`
        );
        return raceDupFirst;
      }

      const pp = await ppPromiseRaw;
      if (pp?.result?.code === 'TIMEOUT') ppTimedOut = true;
      if (pp && isDefinitivePayProofOutcome(pp)) {
        logger.info(`[perf] path=telebirr-direct-pp status=${pp.result?.status} total=${Date.now() - t0}ms`);
        return pp;
      }
      ppRawFallback = pp;
      logger.info(
        `[image-verify] PayProof image attempt non-definitive (${pp?.result?.status || 'null'}:${pp?.result?.code || 'none'}) — running local QR/OCR fallback`
      );
    }
  }

  // Never launch a second PayProof call after a 12s PayProof timeout
  if (ppTimedOut && ppRawFallback) {
    logger.warn(`[perf] path=telebirr-pp-timeout-failfast total=${Date.now() - t0}ms`);
    return ppRawFallback;
  }

  // 1. PayProof fallback for auto-detected cases where raw image wasn't uploaded yet
  let ppPromise: Promise<VerificationOutcome | null> | null = null;
  const runPayProof = () =>
    ppRawAttempted
      ? Promise.resolve(ppRawFallback)
      : (ppPromise ??= handlePayProofVerification(buffer, mimetype, branchId, cashierId, organizationId, expectedAmount, onProgress, ['TELEBIRR'], detectedQrPayload, undefined, liveCapture)
          .catch(() => null));
  if (hasPP && effectiveProvider === 'TELEBIRR' && !ppRawAttempted) {
    runPayProof();
  }

  // 2. QR and OCR run in parallel (reuse detectedQrPayload or skip duplicate QR scan if quickDetect already scanned)
  const ocrFastMode = liveCapture;
  const ocrPromise = (quickRefBox.value?.txnReference
    ? Promise.resolve({
        provider: 'TELEBIRR' as const,
        txnReference: quickRefBox.value.txnReference,
        amount: quickRefBox.value.amount,
        rawText: quickRefBox.value.rawText,
      })
    : parseFileBuffer(buffer, mimetype, { fastMode: ocrFastMode }).catch(() => null));
  const fullQrPromise = detectedQrPayload
    ? Promise.resolve(detectedQrPayload)
    : qrAlreadyChecked
    ? Promise.resolve(null)
    : decodeReceiptQr(buffer, mimetype, { fastMode: liveCapture }).catch(() => null);
  const qrRaceMs = liveCapture ? 320 : 1200;
  const qrPromise = detectedQrPayload
    ? Promise.resolve(detectedQrPayload)
    : qrAlreadyChecked
    ? Promise.resolve(null)
    : Promise.race([
        fullQrPromise,
        new Promise<null>((r) => setTimeout(() => r(null), qrRaceMs)),
      ]);

  // 3. First Telebirr reference wins
  const refFromQr = qrPromise.then((q) => {
    if (!q) return null;
    const n = dissectPayload(q);
    if (n.provider === 'TELEBIRR' && n.txnReference) return n.txnReference;
    if (n.provider && n.provider !== 'UNKNOWN' && n.provider !== 'TELEBIRR') return null;
    return extractTelebirrReference(q);
  });

  const refFromOcr = ocrPromise.then((o) => {
    if (!o) return null;
    if (o.provider && o.provider !== 'TELEBIRR' && o.provider !== 'UNKNOWN') {
      return null;
    }
    if (
      o.provider === 'TELEBIRR' ||
      effectiveProvider === 'TELEBIRR' ||
      looksLikeTelebirrText(o.rawText || '')
    ) {
      return o.txnReference || extractTelebirrReference(o.rawText || '');
    }
    return null;
  });

  const ref = await firstUsable<string>([refFromQr, refFromOcr], (v) => !!v);

  // 4. Verify locally extracted Telebirr reference via direct Ethio Telecom portal and/or PayProof reference lookup
  if (ref && (directTelebirrAvailable() || hasPP)) {
    try { onProgress?.('checking_bank'); } catch {}
    const settledOcr = await Promise.race([
      ocrPromise,
      new Promise<null>((r) => setTimeout(() => r(null), 200)),
    ]);
    const rawFallbackText = [detectedQrPayload, settledOcr?.rawText].filter(Boolean).join('\n') || 'DIRECT_LOOKUP';

    const refVerification: Promise<VerificationOutcome | null> = processVerification({
      branchId,
      cashierId,
      organizationId,
      provider: 'TELEBIRR',
      txnReference: ref,
      amount: settledOcr?.amount || undefined,
      expectedAmount,
      rawText: rawFallbackText,
      receiptImageUrl: 'UPLOADED_FILE_PROOF',
      skipQuota: true,
    })
      .then((o: any) => {
        if (o && o.status !== 502 && o.result?.status !== 'FAILED_UPSTREAM') {
          if (directTelebirrAvailable()) recordDirectTelebirrSuccess();
          return { status: o.status, result: o.result };
        }
        if (directTelebirrAvailable()) recordDirectTelebirrFailure();
        return o ? { status: o.status, result: o.result } : null;
      })
      .catch(() => {
        if (directTelebirrAvailable()) recordDirectTelebirrFailure();
        return null;
      });

    const candidates: Promise<VerificationOutcome | null>[] = [refVerification];
    if (!ppRawAttempted && hasPP) {
      candidates.push(
        runPayProof().then((pp) => (pp && isDefinitivePayProofOutcome(pp) ? pp : null))
      );
    }

    const winner = await firstUsable<VerificationOutcome>(
      candidates,
      (v) => Boolean(v && v.status !== 502 && v.result?.status !== 'FAILED_UPSTREAM')
    );
    if (winner) {
      logger.info(`[perf] path=telebirr-ref-or-pp ref=${ref} status=${winner.result?.status} total=${Date.now() - t0}ms`);
      return winner;
    }

    const refFallback = await refVerification;
    if (refFallback) {
      logger.info(`[perf] path=telebirr-ref-fallback ref=${ref} status=${refFallback.result?.status} total=${Date.now() - t0}ms`);
      return refFallback;
    }
  }

  // 5. No Telebirr ref found or direct+PayProof didn't resolve: CBE / OCR logic
  const qrValue = await qrPromise;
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
    } else if (looksLikeTelebirrText(ocrText)) {
      detectedProvider = 'TELEBIRR';
    } else if (/\bCBE\b|COMMERCIAL BANK|\bFT[A-Z0-9]{8,14}\b/i.test(ocrText)) {
      detectedProvider = 'CBE';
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

  // If OCR indicates Telebirr and PayProof wasn't attempted on the raw image yet,
  // check PayProof only if it returns a definitive verdict; otherwise continue to ref lookup.
  if (detectedProvider === 'TELEBIRR' && hasPP && !ppRawAttempted) {
    logger.info('[image-verify] OCR detected Telebirr — checking PayProof...');
    const ppResult = await runPayProof();
    if (ppResult && isDefinitivePayProofOutcome(ppResult)) {
      logger.info(`[perf] Telebirr verified via PayProof post-OCR in total=${Date.now() - t0}ms`);
      return ppResult;
    }
    if (ppResult) {
      ppRawFallback = ppResult;
      ppRawAttempted = true;
    }
  }

  // Extract reference
  let txnReference: string | null = null;
  if (detectedProvider === 'CBE') {
    const ftMatch = ocrText.match(/\b(FT[A-Z0-9]{8,14})\b/i) ?? ocrText.match(/(FT[A-Z0-9]{10})/i);
    if (ftMatch) {
      txnReference = ftMatch[1].toUpperCase();
    }
  } else if (detectedProvider === 'TELEBIRR') {
    txnReference = ocrResult?.txnReference || extractTelebirrReference(ocrText);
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
      /(?:\bCBE\b|COMMERCIAL\s*BANK|\bBOA\b|ABYSSINIA|\bZEMEN\b|M-?PESA|SIINQEE)/i.test(ocrText);
    // If PayProof hasn't run on the raw image yet and can resolve Telebirr/Awash/Dashen/CBE Birr, try once
    if (
      hasPP &&
      !ppRawAttempted &&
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
            ['TELEBIRR', 'AWASH', 'DASHEN', 'CBE_BIRR'],
            qrValue || detectedQrPayload
          );
      if (ppFallback) {
        return ppFallback;
      }
    }

    if (ppRawFallback && (ppRawFallback.status === 502 || ppRawFallback.result?.status === 'FAILED_UPSTREAM')) {
      return ppRawFallback;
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

  // Final verification call (CBE, or Telebirr via direct portal / PayProof reference lookup)
  try { onProgress?.('checking_bank'); } catch {}

  if (detectedProvider === 'TELEBIRR' && !directTelebirrAvailable() && !hasPP) {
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

  // If Telebirr direct verification failed and PayProof raw image wasn't tried yet, failover to PayProof
  if (
    detectedProvider === 'TELEBIRR' &&
    (outcome.status === 502 || outcome.result?.status === 'FAILED_UPSTREAM') &&
    hasPP &&
    !ppRawAttempted
  ) {
    logger.info('[image-verify] Telebirr reference lookup failed upstream — failing over to PayProof image API...');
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
