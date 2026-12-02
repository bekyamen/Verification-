-- Add Awash/provider receipt claim table (unique provider + transactionId, unique tokenHash)
-- and supporting metadata columns on VerificationRecord

ALTER TABLE "VerificationRecord"
    ADD COLUMN IF NOT EXISTS "sender_name" TEXT,
    ADD COLUMN IF NOT EXISTS "receiver_name" TEXT,
    ADD COLUMN IF NOT EXISTS "token_hash" TEXT,
    ADD COLUMN IF NOT EXISTS "result_code" TEXT,
    ADD COLUMN IF NOT EXISTS "mismatch_reason" TEXT;

CREATE INDEX IF NOT EXISTS "VerificationRecord_token_hash_idx"
    ON "VerificationRecord"("token_hash");

CREATE TABLE IF NOT EXISTS "provider_receipt_claims" (
    "id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "transaction_id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "branch_id" TEXT NOT NULL,
    "claimed_by_user_id" TEXT NOT NULL,
    "verification_record_id" TEXT,
    "amount" DECIMAL(12,2) NOT NULL,
    "masked_receiver" TEXT,
    "receiver_name" TEXT,
    "sender_name" TEXT,
    "transaction_date" TIMESTAMP(3),
    "flagged_duplicate_attempts" INTEGER NOT NULL DEFAULT 0,
    "last_flagged_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_receipt_claims_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "provider_receipt_claims_token_hash_key"
    ON "provider_receipt_claims"("token_hash");

CREATE UNIQUE INDEX IF NOT EXISTS "provider_receipt_claims_provider_transaction_id_key"
    ON "provider_receipt_claims"("provider", "transaction_id");

CREATE INDEX IF NOT EXISTS "provider_receipt_claims_organization_id_created_at_idx"
    ON "provider_receipt_claims"("organization_id", "created_at");
