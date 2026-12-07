import { z } from 'zod';

const optionalTrimmed = (maxLen: number) =>
  z.preprocess(
    (val) => {
      if (val === undefined) return undefined;
      if (val === null) return null;
      const trimmed = String(val).trim();
      return trimmed === '' ? null : trimmed;
    },
    z.string().max(maxLen).nullable().optional()
  );

const optionalEmail = z.preprocess(
  (val) => {
    if (val === undefined) return undefined;
    if (val === null) return null;
    const trimmed = String(val).trim();
    return trimmed === '' ? null : trimmed;
  },
  z.string().email('Please enter a valid email address').max(120).nullable().optional()
);

const branchStatusSchema = z.preprocess(
  (val) => (typeof val === 'string' ? val.trim().toUpperCase() : val),
  z.enum(['ACTIVE', 'INACTIVE'])
);

export const createBranchSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Branch name must be at least 2 characters')
    .max(80, 'Branch name must not exceed 80 characters'),
  location: optionalTrimmed(160),
  phone: optionalTrimmed(30),
  email: optionalEmail,
  status: branchStatusSchema.optional().default('ACTIVE'),
});

export const updateBranchSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Branch name must be at least 2 characters')
      .max(80, 'Branch name must not exceed 80 characters')
      .optional(),
    location: optionalTrimmed(160),
    phone: optionalTrimmed(30),
    email: optionalEmail,
    status: branchStatusSchema.optional(),
  })
  .refine(
    (d) =>
      d.name !== undefined ||
      d.location !== undefined ||
      d.phone !== undefined ||
      d.email !== undefined ||
      d.status !== undefined,
    { message: 'Provide at least one field to update' }
  );

export const deleteBranchSchema = z.object({
  confirmArchive: z.boolean().optional().default(false),
  reassignToBranchId: z.string().trim().min(1).optional(),
});
