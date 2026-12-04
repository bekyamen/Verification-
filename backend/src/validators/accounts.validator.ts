import { z } from 'zod';
import { BankName } from '@prisma/client';

export const registerAccountSchema = z.object({
  bankName: z.preprocess(
    (val) => (typeof val === 'string' ? val.trim().toUpperCase() : val),
    z.nativeEnum(BankName, { message: "Bank must be CBE, TELEBIRR, AWASH, BOA, DASHEN, or CBE_BIRR" })
  ),
  accountNumber: z.string().trim().min(5, "Account number is required"),
  accountHolderName: z.string().trim().min(2, "Account holder name must be at least 2 characters"),
}).superRefine((data, ctx) => {
  const digits = data.accountNumber.replace(/[^0-9]/g, '');

  if (data.bankName === 'CBE') {
    if (digits.length !== 13) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['accountNumber'],
        message: 'CBE requires a 13-digit receiving account number (e.g. 1000123456789).',
      });
    }
  }

  if (data.bankName === 'AWASH') {
    if (digits.length < 10 || digits.length > 16) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['accountNumber'],
        message: 'Awash Bank requires a 10 to 16-digit receiving account number (e.g. 01320123456500).',
      });
    }
  }

  if (data.bankName === 'DASHEN') {
    const raw = data.accountNumber.trim().replace(/[\s\-()]/g, '');
    const isValidPhone = /^(09|07)\d{8}$/.test(raw) || /^\+251(9|7)\d{8}$/.test(raw);
    if (!isValidPhone && (digits.length < 10 || digits.length > 16)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['accountNumber'],
        message: 'Dashen Bank requires a 10 to 16-digit account number or Ethiopian mobile number.',
      });
    }
  }

  if (data.bankName === 'BOA') {
    if (digits.length < 6 || digits.length > 16) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['accountNumber'],
        message: 'Bank of Abyssinia requires a 6 to 16-digit receiving account number.',
      });
    }
  }

  if (data.bankName === 'TELEBIRR' || data.bankName === 'CBE_BIRR') {
    const raw = data.accountNumber.trim().replace(/[\s\-()]/g, '');
    const isValidPhone = /^(09|07)\d{8}$/.test(raw) || /^\+251(9|7)\d{8}$/.test(raw);
    const isCbeBirrShortCode = data.bankName === 'CBE_BIRR' && digits.length >= 5 && digits.length <= 16;
    if (!isValidPhone && !isCbeBirrShortCode) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['accountNumber'],
        message:
          data.bankName === 'CBE_BIRR'
            ? 'CBE Birr requires a valid Ethiopian phone number or merchant/account number.'
            : 'Telebirr account must be a valid Ethiopian phone number (e.g. 0912345678 or +251912345678).',
      });
    }
  }
});

export const updateAccountSchema = z.object({
  accountHolderName: z.string().trim().min(2, "Account holder name must be at least 2 characters").optional(),
  isActive: z.boolean().optional(),
}).refine((data) => data.accountHolderName !== undefined || data.isActive !== undefined, {
  message: "Provide either accountHolderName or isActive to update",
});
