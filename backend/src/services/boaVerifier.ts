import { ProviderVerifier, VerificationRequest, ProviderVerificationResult } from './verificationEngine';
import {
  AbyssiniaFetchDeps,
  parseBoaReferenceAndSuffix,
  verifyAbyssinia,
} from './verifyAbyssinia';
import { isLikelyPersonOrBusinessName, receiptAccountMatchesRegistered } from './cbeVerifier';
import logger from '../utils/logger';

function namesShareWord(a: string, b: string): boolean {
  if (!a || !b) return false;
  const wordsA = a.toUpperCase().split(/\s+/).filter((w) => w.length > 2);
  const wordsB = b.toUpperCase().split(/\s+/).filter((w) => w.length > 2);
  return wordsA.some((w) => wordsB.includes(w)) || wordsB.some((w) => wordsA.includes(w));
}

export class BoaVerifier implements ProviderVerifier {
  private readonly defaultDeps: AbyssiniaFetchDeps;

  constructor(deps: AbyssiniaFetchDeps = {}) {
    this.defaultDeps = deps;
  }

  async verify(
    payload: VerificationRequest,
    overrideDeps?: AbyssiniaFetchDeps
  ): Promise<ProviderVerificationResult> {
    const deps = { ...this.defaultDeps, ...overrideDeps };
    const registeredAccounts = payload.registeredAccounts || [];

    if (registeredAccounts.length === 0) {
      return {
        status: 'ACCOUNT_NOT_REGISTERED',
        code: 'ACCOUNT_NOT_REGISTERED',
        amountExtracted: 0,
        skipCreditDeduction: true,
        message: 'No registered Bank of Abyssinia (BOA) accounts found for this business. Add your BOA account first.',
      };
    }

    const { reference, suffix } = parseBoaReferenceAndSuffix({
      txnReference: payload.txnReference,
      receiptUrl: payload.receiptUrl,
      senderAccount: payload.senderAccount,
      rawText: payload.rawText,
    });

    if (!reference) {
      return {
        status: 'INVALID_RECEIPT',
        amountExtracted: payload.amount || 0,
        message: 'Invalid Bank of Abyssinia reference format (expected e.g. FT262597FRJ6).',
      };
    }

    if (!suffix) {
      return {
        status: 'NEEDS_INPUT',
        code: 'NEEDS_SENDER_SUFFIX',
        amountExtracted: 0,
        reference,
        skipCreditDeduction: true,
        message:
          'Bank of Abyssinia requires the last 5 digits of the sender\'s BOA account number (enter e.g. ' +
          `${reference}12345 or the full BOA slip link).`,
      };
    }

    const res = await verifyAbyssinia(reference, suffix, deps);
    if (!res.success) {
      if (res.statusCode === 404 || res.statusCode === 400) {
        return {
          status: 'INVALID_RECEIPT',
          amountExtracted: 0,
          reference,
          message: res.error || 'Bank of Abyssinia receipt not found.',
        };
      }
      return {
        status: 'FAILED_UPSTREAM',
        amountExtracted: 0,
        reference,
        skipCreditDeduction: true,
        message: res.error || 'Bank of Abyssinia verification service is temporarily unreachable.',
      };
    }

    const receiverAccount = (res.receiverAccount ?? '').trim();
    const matchedAccount = receiverAccount
      ? registeredAccounts.find((acc) => receiptAccountMatchesRegistered(receiverAccount, acc.accountNumber))
      : undefined;

    if (!matchedAccount) {
      const receiverInfo = receiverAccount
        ? `${receiverAccount}${res.receiver ? ` (${res.receiver})` : ''}`
        : res.receiver || 'another account';
      const regAcctsStr = registeredAccounts.map((a) => a.accountNumber).join(', ');
      logger.warn(
        `[BoaVerifier] Receiver account mismatch: got "${receiverAccount}", expected one of [${regAcctsStr}]`
      );
      return {
        status: 'WRONG_RECEIVER',
        code: 'WRONG_RECEIVER',
        amountExtracted: res.amount || 0,
        reference: res.reference || reference,
        receiverAccount: receiverInfo,
        receiverName: res.receiver,
        payerName: res.payer,
        senderAccount: res.payerAccount,
        date: res.date,
        transactionType: res.transactionType,
        charge: res.serviceCharge !== undefined ? String(res.serviceCharge) : undefined,
        reason: res.reason ?? undefined,
        message: `Wrong Receiver: Payment was sent to ${receiverInfo}, not to your registered BOA account (${regAcctsStr}).`,
      };
    }

    let warningMessage: string | undefined;
    if (res.receiver && matchedAccount.accountHolderName && !namesShareWord(res.receiver, matchedAccount.accountHolderName)) {
      warningMessage = `Warning: Receiver name on receipt ("${res.receiver}") does not closely match registered account holder ("${matchedAccount.accountHolderName}").`;
      logger.warn(`[BoaVerifier] ${warningMessage}`);
    }

    const resolvedReceiverName =
      (isLikelyPersonOrBusinessName(res.receiver) ? res.receiver?.trim() : undefined) ||
      (isLikelyPersonOrBusinessName(matchedAccount.accountHolderName) ? matchedAccount.accountHolderName.trim() : undefined);

    return {
      status: 'VERIFIED',
      amountExtracted: res.amount || payload.amount || 0,
      payerName: res.payer || undefined,
      senderAccount: res.payerAccount || undefined,
      receiverAccount: receiverAccount || undefined,
      receiverName: resolvedReceiverName,
      date: res.date || undefined,
      reference: res.reference || reference,
      transactionType: res.transactionType,
      charge: res.serviceCharge !== undefined ? String(res.serviceCharge) : undefined,
      reason: res.reason ?? undefined,
      message: warningMessage,
    };
  }
}
