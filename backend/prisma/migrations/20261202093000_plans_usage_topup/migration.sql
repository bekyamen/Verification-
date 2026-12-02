-- AlterTable: Add anti-abuse flags and preferred language to User
ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "is_flagged_abuse" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "abuse_reason" TEXT NULL,
  ADD COLUMN IF NOT EXISTS "preferred_language" TEXT NOT NULL DEFAULT 'en';

-- CreateTable: plans
CREATE TABLE IF NOT EXISTS "plans" (
  "id" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "name_am" TEXT NOT NULL,
  "monthly_limit" INTEGER NOT NULL,
  "price_1m_etb" INTEGER NOT NULL,
  "price_3m_etb" INTEGER NULL,
  "price_12m_etb" INTEGER NULL,
  "rollover_enabled" BOOLEAN NOT NULL DEFAULT false,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "plans_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "plans_code_key" ON "plans"("code");

-- Seed default plans
INSERT INTO "plans" ("id", "code", "name", "name_am", "monthly_limit", "price_1m_etb", "price_3m_etb", "price_12m_etb", "rollover_enabled", "is_active")
VALUES
  ('plan_free', 'FREE', 'Free', 'ነፃ', 15, 0, NULL, NULL, false, true),
  ('plan_lite', 'LITE', 'Lite', 'ላይት', 200, 150, NULL, NULL, false, true),
  ('plan_basic', 'BASIC', 'Basic', 'መሰረታዊ', 400, 250, 675, 2400, false, true),
  ('plan_business', 'BUSINESS', 'Business', 'ቢዝነስ', 1000, 500, 1350, 4800, false, true)
ON CONFLICT ("code") DO NOTHING;

-- CreateTable: subscriptions
CREATE TABLE IF NOT EXISTS "subscriptions" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "owner_user_id" TEXT NULL,
  "telegram_user_id" BIGINT NULL,
  "plan_code" TEXT NOT NULL DEFAULT 'FREE',
  "billing_cycle_months" INTEGER NOT NULL DEFAULT 1,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "monthly_allowance" INTEGER NOT NULL DEFAULT 15,
  "used_in_period" INTEGER NOT NULL DEFAULT 0,
  "carried_over" INTEGER NOT NULL DEFAULT 0,
  "period_start" TIMESTAMP(3) NOT NULL,
  "period_end" TIMESTAMP(3) NOT NULL,
  "monthly_reset_at" TIMESTAMP(3) NOT NULL,
  "pending_plan_code" TEXT NULL,
  "pending_billing_cycle_months" INTEGER NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "subscriptions_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "subscriptions_organization_id_key" ON "subscriptions"("organization_id");
CREATE INDEX IF NOT EXISTS "subscriptions_monthly_reset_at_status_idx" ON "subscriptions"("monthly_reset_at", "status");
CREATE INDEX IF NOT EXISTS "subscriptions_telegram_user_id_idx" ON "subscriptions"("telegram_user_id");

-- CreateTable: credit_packs
CREATE TABLE IF NOT EXISTS "credit_packs" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "pack_code" TEXT NOT NULL,
  "total_credits" INTEGER NOT NULL,
  "remaining_credits" INTEGER NOT NULL,
  "price_etb" INTEGER NOT NULL DEFAULT 0,
  "source_payment_id" TEXT NULL,
  "purchased_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at" TIMESTAMP(3) NULL,
  "expired_at" TIMESTAMP(3) NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  CONSTRAINT "credit_packs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "credit_packs_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "credit_packs_organization_id_status_expires_at_idx" ON "credit_packs"("organization_id", "status", "expires_at");
CREATE INDEX IF NOT EXISTS "credit_packs_status_expires_at_idx" ON "credit_packs"("status", "expires_at");

-- CreateTable: usage_ledger
CREATE TABLE IF NOT EXISTS "usage_ledger" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "user_id" TEXT NULL,
  "telegram_user_id" BIGINT NULL,
  "idempotency_key" TEXT NULL,
  "entry_type" TEXT NOT NULL,
  "allowance_source" TEXT NOT NULL,
  "delta" INTEGER NOT NULL,
  "plan_delta" INTEGER NOT NULL DEFAULT 0,
  "topup_delta" INTEGER NOT NULL DEFAULT 0,
  "balance_after" INTEGER NOT NULL,
  "credit_pack_id" TEXT NULL,
  "verification_record_id" TEXT NULL,
  "provider" TEXT NULL,
  "txn_reference" TEXT NULL,
  "verification_result" TEXT NULL,
  "reason" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "usage_ledger_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "usage_ledger_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "usage_ledger_idempotency_key_key" ON "usage_ledger"("idempotency_key");
CREATE INDEX IF NOT EXISTS "usage_ledger_organization_id_created_at_idx" ON "usage_ledger"("organization_id", "created_at");
CREATE INDEX IF NOT EXISTS "usage_ledger_user_id_created_at_idx" ON "usage_ledger"("user_id", "created_at");

-- CreateTable: billing_payments
CREATE TABLE IF NOT EXISTS "billing_payments" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "target_code" TEXT NOT NULL,
  "billing_cycle_months" INTEGER NOT NULL DEFAULT 1,
  "amount_etb" INTEGER NOT NULL,
  "provider" TEXT NOT NULL,
  "txn_reference" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "rejection_reason" TEXT NULL,
  "verified_by_user_id" TEXT NULL,
  "verified_at" TIMESTAMP(3) NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "billing_payments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "billing_payments_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "billing_payments_provider_txn_reference_key" ON "billing_payments"("provider", "txn_reference");
CREATE INDEX IF NOT EXISTS "billing_payments_organization_id_created_at_idx" ON "billing_payments"("organization_id", "created_at");
CREATE INDEX IF NOT EXISTS "billing_payments_status_created_at_idx" ON "billing_payments"("status", "created_at");

-- CreateTable: audit_logs
CREATE TABLE IF NOT EXISTS "audit_logs" (
  "id" TEXT NOT NULL,
  "actor_user_id" TEXT NULL,
  "actor_telegram_id" BIGINT NULL,
  "actor_role" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "target_organization_id" TEXT NULL,
  "target_user_id" TEXT NULL,
  "metadata" JSONB NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "audit_logs_target_organization_id_created_at_idx" ON "audit_logs"("target_organization_id", "created_at");
CREATE INDEX IF NOT EXISTS "audit_logs_action_created_at_idx" ON "audit_logs"("action", "created_at");

-- CreateTable: free_tier_claims
CREATE TABLE IF NOT EXISTS "free_tier_claims" (
  "telegram_user_id" BIGINT NOT NULL,
  "first_organization_id" TEXT NOT NULL,
  "first_user_id" TEXT NOT NULL,
  "normalized_phone" TEXT NULL,
  "claimed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "free_tier_claims_pkey" PRIMARY KEY ("telegram_user_id")
);
