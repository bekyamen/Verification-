-- AlterTable: Add isActive and deletedAt to User
ALTER TABLE "User" 
  ADD COLUMN IF NOT EXISTS "isActive" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3) NULL;
