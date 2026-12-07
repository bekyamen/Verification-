-- Branch Management: user ownership, rich branch metadata, soft-delete archive, and optional branchId on VerificationRecord

ALTER TABLE "Branch"
  ADD COLUMN IF NOT EXISTS "user_id" TEXT,
  ADD COLUMN IF NOT EXISTS "location" TEXT,
  ADD COLUMN IF NOT EXISTS "phone" TEXT,
  ADD COLUMN IF NOT EXISTS "email" TEXT,
  ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS "archived_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "declared_branch_count" INTEGER;

-- Preserve declared branch count on existing users
UPDATE "User"
SET "declared_branch_count" = "branch_count"
WHERE "declared_branch_count" IS NULL AND "branch_count" IS NOT NULL;

-- Backfill ownership on legacy branches to the organization's primary non-cashier user
UPDATE "Branch" b
SET "user_id" = u.id
FROM (
  SELECT DISTINCT ON ("organizationId") id, "organizationId"
  FROM "User"
  WHERE "role" <> 'CASHIER'
  ORDER BY "organizationId", "createdAt" ASC
) u
WHERE b."organizationId" = u."organizationId"
  AND b."user_id" IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'Branch_user_id_fkey'
  ) THEN
    ALTER TABLE "Branch"
      ADD CONSTRAINT "Branch_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "Branch_organizationId_archived_at_idx" ON "Branch"("organizationId", "archived_at");
CREATE INDEX IF NOT EXISTS "Branch_user_id_archived_at_idx" ON "Branch"("user_id", "archived_at");
CREATE UNIQUE INDEX IF NOT EXISTS "Branch_org_name_active_key"
  ON "Branch"("organizationId", LOWER("name"))
  WHERE "archived_at" IS NULL;

-- Allow VerificationRecord to store records for organizations before branches are set up
ALTER TABLE "VerificationRecord"
  ADD COLUMN IF NOT EXISTS "organization_id" TEXT,
  ALTER COLUMN "branchId" DROP NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'VerificationRecord_branchId_fkey'
  ) THEN
    ALTER TABLE "VerificationRecord" DROP CONSTRAINT "VerificationRecord_branchId_fkey";
  END IF;
  ALTER TABLE "VerificationRecord"
    ADD CONSTRAINT "VerificationRecord_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;
END $$;

CREATE INDEX IF NOT EXISTS "VerificationRecord_organization_id_provider_txnReference_idx"
  ON "VerificationRecord"("organization_id", "provider", "txnReference");
