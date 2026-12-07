import prisma from '../utils/prisma';
import { Prisma } from '@prisma/client';
import { VerificationRequest, verifierRegistry } from './verificationEngine';
import { accountsCache } from '../utils/verifyCache';
import { buildDuplicateMessage } from '../utils/duplicateFormatter';
import { notifyAdminsOnCashierVerification } from './notification.service';
import { receiptAccountMatchesRegistered } from './cbeVerifier';
import {
  getOrganizationIdForBranch,
  reserveVerificationCredit,
  commitVerificationCredit,
  releaseVerificationCredit,
} from './quota.service';
import { buildQuotaExceededApiMessage } from '../telegram/billingMessages';

async function recordAwashDuplicateClaim(params: {
  existingClaim: any;
  organizationId?: string | null;
  branchId?: string | null;
  userId: string;
  tokenHash?: string;
}): Promise<any> {
  const { existingClaim, organizationId, branchId, userId, tokenHash } = params;
  try {
    if (existingClaim?.id && (prisma as any).providerReceiptClaim?.update) {
      await (prisma as any).providerReceiptClaim.update({
        where: { id: existingClaim.id },
        data: {
          flaggedDuplicateAttempts: { increment: 1 },
          lastFlaggedAt: new Date(),
        },
      });
    }
    if ((prisma as any).auditLog?.create) {
      await prisma.auditLog.create({
        data: {
          actorUserId: userId,
          actorRole: 'USER',
          action: 'AWASH_DUPLICATE_RECEIPT_FLAGGED',
          targetOrganizationId: organizationId || existingClaim?.organizationId || null,
          targetUserId: userId,
          metadata: {
            provider: 'AWASH',
            transactionId: existingClaim?.transactionId,
            attemptedTokenHashPrefix: tokenHash ? tokenHash.slice(0, 16) : null,
            firstOrganizationId: existingClaim?.organizationId,
            firstClaimedAt: existingClaim?.createdAt,
            attemptBranchId: branchId,
          },
        },
      });
    }
  } catch {
    // Non-blocking audit/flag increment
  }

  const dupAmt = Number(existingClaim?.amount ?? 0);
  return {
    status: 'FLAGGED_DUPLICATE',
    awashResult: 'DUPLICATE',
    code: 'DUPLICATE',
    provider: 'AWASH',
    txnReference: existingClaim?.transactionId,
    amount: dupAmt,
    receivingAccount: existingClaim?.maskedReceiver || null,
    receiverName: existingClaim?.receiverName || null,
    payerName: existingClaim?.senderName || null,
    transactionDate: existingClaim?.transactionDate || existingClaim?.createdAt || null,
    verifiedAt: existingClaim?.createdAt || new Date(),
    message: `Duplicate Awash receipt: Transaction ID ${existingClaim?.transactionId || ''} was already claimed and has been flagged for admin review.`,
  };
}

export const processVerification = async (options: VerificationRequest): Promise<{
  status: number;
  result: any;
  timings?: { dbMs: number; bankMs: number };
}> => {
  const { 
    branchId, cashierId, provider, txnReference, amount, 
    expectedAmount, rawText, receivingAccount, senderAccount, 
    payerPhone, receiptUrl, receiptImageUrl 
  } = options;

  if (!txnReference || provider === 'UNKNOWN' || provider === 'OTHER') {
    return {
      status: 422,
      result: {
        status: 'INVALID_RECEIPT',
        message: 'Could not confidently extract provider or transaction reference.',
        provider,
        txnReference,
      },
      timings: { dbMs: 0, bankMs: 0 }
    };
  }

  let reservationId: string | undefined;

  try {
    // Unsupported provider — return a clean 422 instead of throwing
    const verifier = verifierRegistry[provider];
    if (!verifier) {
      return {
        status: 422,
        result: {
          status: 'INVALID_RECEIPT',
          code: 'UNSUPPORTED_BANK',
          message: `Provider ${provider} is not supported for verification.`,
          provider,
          txnReference,
        },
        timings: { dbMs: 0, bankMs: 0 }
      };
    }

    const tDb0 = Date.now();
    const orgIdFromOptions = options.organizationId || null;
    const cacheKey = branchId ? `branch:${branchId}` : orgIdFromOptions ? `org:${orgIdFromOptions}` : null;
    const cachedAccounts = cacheKey ? accountsCache.get(cacheKey) : null;

    // ── Parallel lookup of priorRecord and registeredAccounts ────────────────
    const priorRecordPromise = branchId
      ? prisma.verificationRecord.findUnique({
          where: {
            branchId_provider_txnReference: {
              branchId,
              provider,
              txnReference,
            },
          },
        })
      : orgIdFromOptions
      ? prisma.verificationRecord.findFirst({
          where: {
            organizationId: orgIdFromOptions,
            branchId: null,
            provider,
            txnReference,
          },
        })
      : Promise.resolve(null);

    const accountsPromise = cachedAccounts !== null
      ? Promise.resolve(cachedAccounts)
      : branchId
      ? prisma.branch.findUnique({
          where: { id: branchId },
          include: { organization: { include: { bankSettlementAccounts: { where: { isActive: true } } } } }
        }).then((branch) => {
          const all = branch?.organization?.bankSettlementAccounts ?? [];
          if (cacheKey) accountsCache.set(cacheKey, all);
          return all;
        })
      : orgIdFromOptions
      ? prisma.bankSettlementAccount.findMany({
          where: { organizationId: orgIdFromOptions, isActive: true },
        }).then((all) => {
          if (cacheKey) accountsCache.set(cacheKey, all);
          return all;
        })
      : Promise.resolve([]);

    const [priorRecord, allAccounts] = await Promise.all([
      priorRecordPromise,
      accountsPromise,
    ]);
    const dbLookupMs = Date.now() - tDb0;

    // Filter to the relevant provider
    const registeredAccounts = (allAccounts || []).filter((a: any) => {
      if (provider === 'CBE'      && (a.bankName === 'CBE' || a.bankName === 'CBE_BIRR')) return true;
      if (provider === 'TELEBIRR' && a.bankName === 'TELEBIRR') return true;
      if (provider === 'BOA'      && a.bankName === 'BOA')      return true;
      if (provider === 'AWASH'    && a.bankName === 'AWASH')    return true;
      return false;
    });

    // ── Check for Cross-Branch Duplicate in Same Organization ────────────────
    const orgDup = branchId
      ? await prisma.verificationRecord.findFirst({
          where: {
            provider,
            txnReference,
            status: 'VERIFIED',
            branch: {
              organization: {
                branches: {
                  some: { id: branchId },
                },
              },
            },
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
        })
      : orgIdFromOptions
      ? await prisma.verificationRecord.findFirst({
          where: {
            provider,
            txnReference,
            status: 'VERIFIED',
            OR: [
              { organizationId: orgIdFromOptions },
              { branch: { organizationId: orgIdFromOptions } },
            ],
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
        })
      : null;

    if (orgDup && orgDup.branchId !== branchId) {
      const matchedAccount = orgDup.branch?.organization?.bankSettlementAccounts?.find(
        (a: any) =>
          a.accountNumber === orgDup.receivingAccount ||
          receiptAccountMatchesRegistered(orgDup.receivingAccount || '', a.accountNumber) ||
          a.bankName === provider
      );
      const ownerName = orgDup.branch?.organization?.name || matchedAccount?.accountHolderName || 'Beki Plc';
      const receiverParty =
        (orgDup as any).receiverName ||
        matchedAccount?.accountHolderName ||
        orgDup.payerName ||
        'SADA';

      const dupMessage = buildDuplicateMessage({
        ownerName,
        isoDate: orgDup.verifiedAt || orgDup.createdAt,
        amount: Number(orgDup.amount),
        receiverParty,
        transactionDate: orgDup.verifiedAt || orgDup.createdAt,
        verifiedAt: orgDup.verifiedAt || orgDup.createdAt,
      });

      return {
        status: 409,
        result: {
          ...orgDup,
          status: 'FLAGGED_DUPLICATE',
          ownerName,
          receiverParty,
          message: dupMessage,
        },
        timings: { dbMs: dbLookupMs, bankMs: 0 },
      };
    }

    // ── Early Return for Repeat Scans (Bank Bypass) ───────────────────────────
    // If this transaction was already successfully verified at this branch, skip upstream call!
    if (priorRecord && priorRecord.status === 'VERIFIED') {
      const recordedAmount = Number(priorRecord.amount);
      if (expectedAmount && Math.abs(recordedAmount - expectedAmount) > 0.01) {
        return {
          status: 400,
          result: {
            ...priorRecord,
            status: 'AMOUNT_MISMATCH',
            message: `Amount mismatch: expected ${expectedAmount} ETB but receipt is for ${recordedAmount} ETB.`,
          },
          timings: { dbMs: dbLookupMs, bankMs: 0 }
        };
      }

      const matchedAccount = (registeredAccounts || []).find((a: any) =>
        priorRecord.receivingAccount && (
          a.accountNumber === priorRecord.receivingAccount ||
          receiptAccountMatchesRegistered(priorRecord.receivingAccount, a.accountNumber)
        )
      ) || (registeredAccounts || [])[0];

      const receiverName =
        (priorRecord as any).receiverName ||
        matchedAccount?.accountHolderName ||
        undefined;

      const enrichedPrior = {
        ...priorRecord,
        receiverName,
        receiverParty: receiverName,
        to_name: receiverName,
      };

      return {
        status: 200,
        result: enrichedPrior,
        timings: { dbMs: dbLookupMs, bankMs: 0 }
      };
    }

    if (['CBE', 'TELEBIRR', 'AWASH', 'BOA'].includes(provider) && registeredAccounts.length === 0) {
      return {
        status: 422,
        result: {
          status: 'ACCOUNT_NOT_REGISTERED',
          code: 'ACCOUNT_NOT_REGISTERED',
          ...(provider === 'AWASH' ? { awashResult: 'MISMATCH', mismatchReason: 'NO_REGISTERED_ACCOUNT' } : {}),
          message: `Payment at ${provider} is not registered to your company. If this account is yours, add it in Accounts so future receipts can verify.`,
          provider,
          txnReference
        },
        timings: { dbMs: 0, bankMs: 0 }
      };
    }

    // Reserve 1 verification credit atomically BEFORE calling upstream bank API
    const orgId = options.organizationId || (branchId ? await getOrganizationIdForBranch(branchId) : null);
    if (!options.skipQuota && orgId) {
      const reservation = await reserveVerificationCredit({
        organizationId: orgId,
        userId: cashierId,
        telegramUserId: options.telegramUserId ?? null,
        idempotencyKey: options.idempotencyKey ?? null,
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
          timings: { dbMs: dbLookupMs, bankMs: 0 },
        };
      }
      reservationId = reservation.reservationId;
    }

    // Awash pre-flight tokenHash duplicate check BEFORE making any network call
    if (provider === 'AWASH' && options.tokenHash && (prisma as any).providerReceiptClaim?.findUnique) {
      const existingByToken = await (prisma as any).providerReceiptClaim.findUnique({
        where: { tokenHash: options.tokenHash },
      });
      if (existingByToken) {
        const dupPayload = await recordAwashDuplicateClaim({
          existingClaim: existingByToken,
          organizationId: orgId,
          branchId,
          userId: cashierId,
          tokenHash: options.tokenHash,
        });
        await commitVerificationCredit(reservationId, {
          verificationRecordId: existingByToken.verificationRecordId ?? null,
          provider: 'AWASH',
          txnReference: existingByToken.transactionId,
          verificationResult: 'FLAGGED_DUPLICATE',
        });
        return { status: 409, result: dupPayload, timings: { dbMs: dbLookupMs, bankMs: 0 } };
      }
    }

    const expectedReceiverAccount = registeredAccounts[0]?.accountNumber;

    const tBank0 = Date.now();
    let providerResult: Awaited<ReturnType<typeof verifier.verify>>;
    try {
      providerResult = await verifier.verify({
        ...options,
        receivingAccount: expectedReceiverAccount,
        senderAccount: options.senderAccount,
        expectedReceiverAccount,
        registeredAccounts,
      });
    } catch (verifyErr: any) {
      await releaseVerificationCredit(reservationId, `Upstream error: ${verifyErr?.message || 'unknown'}`);
      throw verifyErr;
    }
    const bankMs = Date.now() - tBank0;
    
    if (providerResult.status === 'NEEDS_INPUT') {
      await releaseVerificationCredit(reservationId, 'NEEDS_INPUT');
      return { 
        status: 422, 
        result: { 
          status: 'NEEDS_INPUT', 
          code: providerResult.code, 
          message: providerResult.message,
          provider, 
          txnReference: providerResult.reference ?? txnReference 
        },
        timings: { dbMs: dbLookupMs, bankMs }
      };
    }

    // Handle non-deductible outcomes cleanly (UNVERIFIABLE, PROVIDER_ERROR, NEEDS_REVIEW)
    if (providerResult.skipCreditDeduction) {
      await releaseVerificationCredit(
        reservationId,
        providerResult.awashResult || providerResult.code || providerResult.status
      );

      if (providerResult.awashResult === 'NEEDS_REVIEW' || providerResult.status === 'NEEDS_REVIEW') {
        return {
          status: 202,
          result: {
            status: 'NEEDS_REVIEW',
            awashResult: 'NEEDS_REVIEW',
            code: providerResult.code || 'RECEIVER_NAME_MISMATCH',
            mismatchReason: providerResult.mismatchReason,
            message: providerResult.message,
            provider,
            txnReference: providerResult.reference ?? txnReference,
            amount: providerResult.amountExtracted,
            receivingAccount: providerResult.receiverAccount || null,
            receiverName: providerResult.receiverName || null,
            payerName: providerResult.payerName || null,
            senderAccount: providerResult.senderAccount || null,
            transactionDate: providerResult.date || null,
            transactionType: providerResult.transactionType || null,
          },
          timings: { dbMs: dbLookupMs, bankMs },
        };
      }

      if (providerResult.status === 'FAILED_UPSTREAM' || providerResult.awashResult === 'PROVIDER_ERROR') {
        return {
          status: 502,
          result: {
            status: 'FAILED_UPSTREAM',
            awashResult: providerResult.awashResult || 'PROVIDER_ERROR',
            code: providerResult.code || 'PROVIDER_ERROR',
            message: providerResult.message || 'Upstream bank API error. Please retry.',
            provider,
            txnReference: providerResult.reference ?? txnReference,
          },
          timings: { dbMs: dbLookupMs, bankMs },
        };
      }

      return {
        status: 422,
        result: {
          status: 'INVALID_RECEIPT',
          awashResult: providerResult.awashResult || 'UNVERIFIABLE',
          code: providerResult.code || 'UNVERIFIABLE',
          message: providerResult.message || 'Receipt could not be parsed or verified.',
          provider,
          txnReference: providerResult.reference ?? txnReference,
        },
        timings: { dbMs: dbLookupMs, bankMs },
      };
    }

    const canonicalRef = providerResult.reference ?? txnReference;
    let finalStatus = providerResult.status;
    const finalAmount = providerResult.amountExtracted;

    // For Awash, Check 6: global duplicate check by (provider, transactionId) or tokenHash
    const claimTokenHash = providerResult.tokenHash || options.tokenHash;
    if (provider === 'AWASH' && (prisma as any).providerReceiptClaim) {
      const existingClaim = await (prisma as any).providerReceiptClaim.findFirst({
        where: {
          OR: [
            { provider: 'AWASH', transactionId: canonicalRef },
            ...(claimTokenHash ? [{ tokenHash: claimTokenHash }] : []),
          ],
        },
      });
      if (existingClaim) {
        const dupPayload = await recordAwashDuplicateClaim({
          existingClaim,
          organizationId: orgId,
          branchId,
          userId: cashierId,
          tokenHash: claimTokenHash,
        });
        await commitVerificationCredit(reservationId, {
          verificationRecordId: existingClaim.verificationRecordId ?? null,
          provider: 'AWASH',
          txnReference: canonicalRef,
          verificationResult: 'FLAGGED_DUPLICATE',
        });
        return { status: 409, result: dupPayload, timings: { dbMs: dbLookupMs, bankMs } };
      }
    }
    
    if (finalStatus === 'VERIFIED' && expectedAmount) {
      if (provider !== 'AWASH' && Math.abs(finalAmount - expectedAmount) > 0.01) {
        finalStatus = 'AMOUNT_MISMATCH';
      }
    }

    // Validate strict safety checks BEFORE creating the record
    if (finalStatus === 'VERIFIED') {
      let reservationId: string | undefined;

  try {
        if (provider === 'CBE' && options.printedDate) {
          const ftMatch = canonicalRef.match(/^FT(\d{2})(\d{3})/i);
          let refDate: Date | null = null;
          if (ftMatch) {
            const year = 2000 + parseInt(ftMatch[1], 10);
            const dayOfYear = parseInt(ftMatch[2], 10);
            refDate = new Date(year, 0);
            refDate.setDate(dayOfYear);
          }
          const targetDate = refDate || providerResult.date;

          if (targetDate) {
            const targetMidnight = new Date(targetDate);
            targetMidnight.setHours(0, 0, 0, 0);
            const printedMidnight = new Date(options.printedDate);
            printedMidnight.setHours(0, 0, 0, 0);
            const printedDaysDiff =
              Math.abs(printedMidnight.getTime() - targetMidnight.getTime()) / (1000 * 3600 * 24);
            if (printedDaysDiff > 1) {
              finalStatus = 'INVALID_RECEIPT';
              providerResult.message = 'The date printed on the receipt does not match the actual transaction date.';
            }
          }
        }
      } catch (e) {
        console.warn('Safety Check Error:', e);
      }
    }

    if (finalStatus === 'NEEDS_SUFFIX') {
      await releaseVerificationCredit(reservationId, 'NEEDS_SUFFIX');
      return {
        status: 400,
        result: {
          status: 'NEEDS_SUFFIX',
          message: providerResult.message || 'Legacy CBE FT reference requires the last 8 digits of the receiver account. Please enter manually.'
        },
        timings: { dbMs: dbLookupMs, bankMs }
      };
    }

    // FAILED_UPSTREAM: never persist — return immediately and release credit
    if (finalStatus === 'FAILED_UPSTREAM') {
      await releaseVerificationCredit(reservationId, 'FAILED_UPSTREAM');
      return {
        status: 502,
        result: {
          status: 'FAILED_UPSTREAM',
          message: providerResult.message || 'Upstream bank API error. Please retry.',
          provider,
          txnReference,
        },
        timings: { dbMs: dbLookupMs, bankMs }
      };
    }

    let dbStatus: any = finalStatus;
    if (finalStatus === 'ACCOUNT_NOT_REGISTERED' || finalStatus === 'WRONG_RECEIVER') {
      dbStatus = 'INVALID_RECEIPT';
    }
    const isSuccessful = finalStatus === 'VERIFIED';

    const storedReceiptImageUrl = isSuccessful ? receiptImageUrl : null;
    // Never store Awash receipt link/token or raw HTML in DB
    const storedReceiptUrl = provider === 'AWASH' ? null : isSuccessful ? receiptUrl : null;
    const storedRawText = provider === 'AWASH' ? null : rawText || null;
    const storedAmount = isSuccessful ? finalAmount : 0;
    const now = new Date();
    const matchedReceiver = providerResult.receiverAccount || expectedReceiverAccount || null;
    const matchedAccount = (registeredAccounts || []).find((a: any) =>
      matchedReceiver && (
        a.accountNumber === matchedReceiver ||
        receiptAccountMatchesRegistered(matchedReceiver, a.accountNumber)
      )
    ) || (registeredAccounts || [])[0];

    const resolvedReceiverName =
      providerResult.receiverName ||
      matchedAccount?.accountHolderName ||
      undefined;

    const tTx0 = Date.now();

    let awashDupRace: any = null;
    const result = await prisma.$transaction(async (tx) => {
      // Query inside transaction to prevent double-counting when racing with PayProof
      const livePrior = branchId
        ? await tx.verificationRecord.findUnique({
            where: { branchId_provider_txnReference: { branchId, provider, txnReference: canonicalRef } },
          })
        : orgId
        ? await tx.verificationRecord.findFirst({
            where: { organizationId: orgId, branchId: null, provider, txnReference: canonicalRef },
          })
        : null;
      const wasAlreadyVerified = livePrior?.status === 'VERIFIED';

      const commonFields = {
        amount: new Prisma.Decimal(storedAmount),
        expectedAmount: expectedAmount ? new Prisma.Decimal(expectedAmount) : null,
        receivingAccount: matchedReceiver,
        senderAccount: providerResult.senderAccount || senderAccount || null,
        senderName: providerResult.payerName || null,
        receiverName: resolvedReceiverName || null,
        tokenHash: claimTokenHash || null,
        resultCode: providerResult.awashResult || providerResult.code || finalStatus,
        mismatchReason: providerResult.mismatchReason || null,
        payerPhone,
        payerName: providerResult.payerName || null,
        receiptUrl: storedReceiptUrl,
        receiptImageUrl: storedReceiptImageUrl,
        status: dbStatus as any,
        rawScannedText: storedRawText,
        ...(isSuccessful ? { verifiedAt: now } : {}),
      };

      // Persist / update the verification record
      const record = branchId
        ? await tx.verificationRecord.upsert({
            where: { branchId_provider_txnReference: { branchId, provider, txnReference: canonicalRef } },
            update: commonFields,
            create: {
              branchId,
              organizationId: orgId || null,
              cashierId,
              provider,
              txnReference: canonicalRef,
              ...commonFields,
            },
          })
        : livePrior
        ? await tx.verificationRecord.update({
            where: { id: livePrior.id },
            data: commonFields,
          })
        : await tx.verificationRecord.create({
            data: {
              branchId: null,
              organizationId: orgId || null,
              cashierId,
              provider,
              txnReference: canonicalRef,
              ...commonFields,
            },
          });

      // Atomic Awash global claim lock (unique provider+transactionId and unique tokenHash)
      if (provider === 'AWASH' && isSuccessful && (tx as any).providerReceiptClaim && claimTokenHash) {
        try {
          await (tx as any).providerReceiptClaim.create({
            data: {
              provider: 'AWASH',
              transactionId: canonicalRef,
              tokenHash: claimTokenHash,
              organizationId: orgId || branchId || '',
              branchId: branchId || orgId || '',
              claimedByUserId: cashierId,
              verificationRecordId: record.id,
              amount: new Prisma.Decimal(finalAmount),
              maskedReceiver: matchedReceiver,
              receiverName: resolvedReceiverName || null,
              senderName: providerResult.payerName || null,
              transactionDate: providerResult.date || now,
            },
          });
        } catch (claimErr: any) {
          if (claimErr?.code === 'P2002') {
            awashDupRace = await (tx as any).providerReceiptClaim.findFirst({
              where: {
                OR: [
                  { provider: 'AWASH', transactionId: canonicalRef },
                  { tokenHash: claimTokenHash },
                ],
              },
            });
            return record;
          }
          throw claimErr;
        }
      }

      // Update daily ledger only for genuinely new VERIFIED transactions on an active branch
      if (branchId && finalStatus === 'VERIFIED' && !wasAlreadyVerified) {
        const today = new Date(new Date().setHours(0,0,0,0));
        await tx.dailyReport.upsert({
          where: { branchId_reportDate: { branchId, reportDate: today } },
          create: {
            branchId,
            reportDate: today,
            totalRevenue: finalAmount,
            telebirrTotal: provider === 'TELEBIRR' ? finalAmount : 0,
            cbeTotal: provider === 'CBE' || provider === 'CBE_BIRR' ? finalAmount : 0,
            cashTotal: (provider === 'AWASH' || provider === 'DASHEN' || provider === 'BOA') ? finalAmount : 0,
            totalTransactions: 1,
            duplicatesBlocked: 0
          },
          update: {
            totalRevenue: { increment: finalAmount },
            totalTransactions: { increment: 1 },
            telebirrTotal: provider === 'TELEBIRR' ? { increment: finalAmount } : undefined,
            cbeTotal: provider === 'CBE' || provider === 'CBE_BIRR' ? { increment: finalAmount } : undefined,
            cashTotal: (provider === 'AWASH' || provider === 'DASHEN' || provider === 'BOA') ? { increment: finalAmount } : undefined,
          }
        });
      }

      if (finalStatus !== 'VERIFIED') {
        if (providerResult.message) (record as any).message = providerResult.message;
        if (providerResult.amountExtracted) (record as any).amount = new Prisma.Decimal(providerResult.amountExtracted);
        if (providerResult.receiverAccount) (record as any).receivingAccount = providerResult.receiverAccount;
        if (providerResult.payerName) (record as any).payerName = providerResult.payerName;
        if (providerResult.reference) (record as any).txnReference = providerResult.reference;
        if (finalStatus === 'ACCOUNT_NOT_REGISTERED' || finalStatus === 'WRONG_RECEIVER') {
          (record as any).status = finalStatus;
          (record as any).code = finalStatus;
        }
      }

      if (providerResult.awashResult) (record as any).awashResult = providerResult.awashResult;
      if (providerResult.code) (record as any).code = providerResult.code;
      if (providerResult.mismatchReason) (record as any).mismatchReason = providerResult.mismatchReason;
      if (providerResult.shortfall !== undefined) (record as any).shortfall = providerResult.shortfall;
      if (providerResult.date) (record as any).transactionDate = providerResult.date;
      if (providerResult.senderAccount) (record as any).senderAccount = providerResult.senderAccount;
      if (providerResult.transactionType) (record as any).transactionType = providerResult.transactionType;
      if (providerResult.reason) (record as any).reason = providerResult.reason;

      if (resolvedReceiverName) {
        (record as any).receiverName = resolvedReceiverName;
        (record as any).receiverParty = resolvedReceiverName;
        (record as any).to_name = resolvedReceiverName;
      }

      return record;
    });

    const totalDbMs = dbLookupMs + (Date.now() - tTx0);

    if (awashDupRace) {
      const dupPayload = await recordAwashDuplicateClaim({
        existingClaim: awashDupRace,
        organizationId: orgId,
        branchId,
        userId: cashierId,
        tokenHash: claimTokenHash,
      });
      await commitVerificationCredit(reservationId, {
        verificationRecordId: awashDupRace.verificationRecordId ?? null,
        provider: 'AWASH',
        txnReference: canonicalRef,
        verificationResult: 'FLAGGED_DUPLICATE',
      });
      return { status: 409, result: dupPayload, timings: { dbMs: totalDbMs, bankMs } };
    }

    // Commit the reserved credit now that verification completed with a valid result
    await commitVerificationCredit(reservationId, {
      verificationRecordId: (result as any).id ?? null,
      provider,
      txnReference: canonicalRef,
      verificationResult: String((result as any).status || finalStatus),
    });

    if ((result as any).status === 'AMOUNT_MISMATCH') {
      return { status: 400, result, timings: { dbMs: totalDbMs, bankMs } };
    }
    if (
      (result as any).status === 'INVALID_RECEIPT' ||
      (result as any).status === 'FAILED_UPSTREAM' ||
      (result as any).status === 'ACCOUNT_NOT_REGISTERED' ||
      (result as any).status === 'WRONG_RECEIVER'
    ) {
      return { status: 422, result, timings: { dbMs: totalDbMs, bankMs } };
    }

    if (result.status === 'VERIFIED') {
      void notifyAdminsOnCashierVerification({
        branchId,
        cashierId,
        result,
      }).catch((err) => {
        console.error('[admin-notify] Background notification error:', err);
      });
    }

    return { status: 200, result, timings: { dbMs: totalDbMs, bankMs } };

  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const lookupRef = (error as any)._canonicalRef ?? txnReference;
      let reservationId: string | undefined;

  try {
        const existing = branchId
          ? await prisma.verificationRecord.findUnique({
              where: { branchId_provider_txnReference: { branchId, provider, txnReference: lookupRef } },
            })
          : await prisma.verificationRecord.findFirst({
              where: { organizationId: options.organizationId || null, branchId: null, provider, txnReference: lookupRef },
            });
        if (existing) {
          await commitVerificationCredit(reservationId, {
            verificationRecordId: existing.id,
            provider,
            txnReference: lookupRef,
            verificationResult: existing.status,
          });
          return { status: 200, result: existing, timings: { dbMs: 0, bankMs: 0 } };
        }
      } catch (_) { /* fall through to 500 */ }
    }
    await releaseVerificationCredit(reservationId, `Verification error: ${(error as any)?.message || 'unknown'}`);
    console.error("Verification Error:", error);
    return {
      status: 500,
      result: { status: 'INVALID_RECEIPT', message: 'Internal Server Error' },
      timings: { dbMs: 0, bankMs: 0 }
    };
  }
};
