-- Purchase intents & enhanced manual/auto payment verification

CREATE TABLE IF NOT EXISTS "purchase_intents" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "target_code" TEXT NOT NULL,
    "billing_cycle_months" INTEGER NOT NULL DEFAULT 1,
    "required_amount_etb" INTEGER NOT NULL,
    "paid_amount_etb" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "purchase_intents_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "billing_payments"
    ADD COLUMN IF NOT EXISTS "purchase_intent_id" TEXT,
    ADD COLUMN IF NOT EXISTS "purchase_started_at" TIMESTAMP(3),
    ADD COLUMN IF NOT EXISTS "required_amount_etb" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "receiver_account" TEXT,
    ADD COLUMN IF NOT EXISTS "verification_result" TEXT,
    ADD COLUMN IF NOT EXISTS "raw_response_sanitized" JSONB,
    ADD COLUMN IF NOT EXISTS "retry_count" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS "next_retry_at" TIMESTAMP(3),
    ADD COLUMN IF NOT EXISTS "escalated_at" TIMESTAMP(3),
    ADD COLUMN IF NOT EXISTS "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX IF NOT EXISTS "purchase_intents_organization_id_status_created_at_idx"
    ON "purchase_intents"("organization_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "purchase_intents_user_id_status_created_at_idx"
    ON "purchase_intents"("user_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "billing_payments_status_next_retry_at_idx"
    ON "billing_payments"("status", "next_retry_at");
CREATE INDEX IF NOT EXISTS "billing_payments_purchase_intent_id_idx"
    ON "billing_payments"("purchase_intent_id");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'purchase_intents_organization_id_fkey') THEN
        ALTER TABLE "purchase_intents"
            ADD CONSTRAINT "purchase_intents_organization_id_fkey"
            FOREIGN KEY ("organization_id") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'billing_payments_purchase_intent_id_fkey') THEN
        ALTER TABLE "billing_payments"
            ADD CONSTRAINT "billing_payments_purchase_intent_id_fkey"
            FOREIGN KEY ("purchase_intent_id") REFERENCES "purchase_intents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
