-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('CUSTOMER', 'AGENT', 'SUPPORT', 'ADMIN');

-- CreateEnum
CREATE TYPE "VerificationLevel" AS ENUM ('BASIC', 'VERIFIED');

-- CreateEnum
CREATE TYPE "AccountStatus" AS ENUM ('ACTIVE', 'BLOCKED');

-- CreateEnum
CREATE TYPE "WalletStatus" AS ENUM ('ACTIVE', 'FROZEN');

-- CreateEnum
CREATE TYPE "TopUpMethod" AS ENUM ('CARD_SIMULATED', 'AGENT_CASH');

-- CreateEnum
CREATE TYPE "TopUpStatus" AS ENUM ('COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "LedgerEntryType" AS ENUM ('TOPUP_CREDIT', 'HOLD_RESERVE', 'HOLD_RELEASE', 'CHARGE_CAPTURE', 'REFUND_CREDIT', 'COMMISSION_CREDIT');

-- CreateEnum
CREATE TYPE "BalanceType" AS ENUM ('AVAILABLE', 'HELD');

-- CreateEnum
CREATE TYPE "BillerProtocol" AS ENUM ('REST_JSON', 'SOAP_XML');

-- CreateEnum
CREATE TYPE "CatalogStatus" AS ENUM ('ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "RuleScope" AS ENUM ('DEFAULT', 'BILLER', 'SERVICE', 'PROMOTION');

-- CreateEnum
CREATE TYPE "FeeType" AS ENUM ('FIXED', 'PERCENTAGE', 'TIERED');

-- CreateEnum
CREATE TYPE "InquiryStatus" AS ENUM ('RETRIEVED', 'EXPIRED', 'CONSUMED', 'FAILED');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('INITIATED', 'FUNDS_HELD', 'SENT_TO_BILLER', 'COMPLETED', 'FAILED', 'UNKNOWN', 'REJECTED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "HoldStatus" AS ENUM ('HELD', 'RELEASED', 'CAPTURED');

-- CreateEnum
CREATE TYPE "CommissionStatus" AS ENUM ('CREDITED', 'REVERSED');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'PROCESSED');

-- CreateEnum
CREATE TYPE "NotificationChannel" AS ENUM ('SMS', 'EMAIL', 'PUSH');

-- CreateEnum
CREATE TYPE "NotificationStatus" AS ENUM ('PENDING', 'SENT', 'RETRYING', 'UNDELIVERED');

-- CreateEnum
CREATE TYPE "SettlementFileStatus" AS ENUM ('UPLOADED', 'PROCESSED', 'FAILED');

-- CreateEnum
CREATE TYPE "MatchStatus" AS ENUM ('MATCHED', 'AMOUNT_MISMATCH', 'STATUS_MISMATCH', 'MISSING_IN_PAYLINK', 'MISSING_IN_BILLER');

-- CreateTable
CREATE TABLE "payment_policies" (
    "id" BIGSERIAL NOT NULL,
    "verification_level" "VerificationLevel" NOT NULL,
    "daily_limit" DECIMAL(18,2) NOT NULL,
    "min_payment" DECIMAL(18,2) NOT NULL,
    "max_payment" DECIMAL(18,2) NOT NULL,
    "velocity_limit" INTEGER NOT NULL DEFAULT 5,
    "velocity_window_sec" INTEGER NOT NULL DEFAULT 60,
    "block_duration_sec" INTEGER NOT NULL DEFAULT 600,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" BIGSERIAL NOT NULL,
    "full_name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "role" "UserRole" NOT NULL DEFAULT 'CUSTOMER',
    "verification_level" "VerificationLevel" NOT NULL DEFAULT 'BASIC',
    "account_status" "AccountStatus" NOT NULL DEFAULT 'ACTIVE',
    "blocked_until" TIMESTAMP(3),
    "block_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wallets" (
    "id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'EGP',
    "status" "WalletStatus" NOT NULL DEFAULT 'ACTIVE',
    "available_balance" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "held_balance" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "wallets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wallet_topups" (
    "id" BIGSERIAL NOT NULL,
    "wallet_id" BIGINT NOT NULL,
    "initiated_by" BIGINT NOT NULL,
    "method" "TopUpMethod" NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "status" "TopUpStatus" NOT NULL DEFAULT 'COMPLETED',
    "external_reference" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wallet_topups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_entries" (
    "id" BIGSERIAL NOT NULL,
    "wallet_id" BIGINT NOT NULL,
    "payment_id" BIGINT,
    "topup_id" BIGINT,
    "refund_id" BIGINT,
    "entry_type" "LedgerEntryType" NOT NULL,
    "balance_type" "BalanceType" NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "balance_after" DECIMAL(18,2) NOT NULL,
    "reference" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billers" (
    "id" BIGSERIAL NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "protocol" "BillerProtocol" NOT NULL,
    "status" "CatalogStatus" NOT NULL DEFAULT 'ACTIVE',
    "callback_url" TEXT,
    "adapter_config" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "billers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "services" (
    "id" BIGSERIAL NOT NULL,
    "biller_id" BIGINT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "min_amount" DECIMAL(18,2) NOT NULL,
    "max_amount" DECIMAL(18,2) NOT NULL,
    "status" "CatalogStatus" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "services_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_input_fields" (
    "id" BIGSERIAL NOT NULL,
    "service_id" BIGINT NOT NULL,
    "field_name" TEXT NOT NULL,
    "field_type" TEXT NOT NULL,
    "is_required" BOOLEAN NOT NULL DEFAULT true,
    "validation_rule" TEXT,

    CONSTRAINT "service_input_fields_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fee_rules" (
    "id" BIGSERIAL NOT NULL,
    "service_id" BIGINT,
    "biller_id" BIGINT,
    "rule_scope" "RuleScope" NOT NULL,
    "fee_type" "FeeType" NOT NULL,
    "fee_value" DECIMAL(18,4) NOT NULL,
    "tiers_json" JSONB,
    "minimum_fee" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "min_amount" DECIMAL(18,2),
    "max_amount" DECIMAL(18,2),
    "start_date" DATE,
    "end_date" DATE,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fee_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bill_inquiries" (
    "id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "service_id" BIGINT NOT NULL,
    "customer_reference" TEXT NOT NULL,
    "input_payload" JSONB,
    "bill_amount" DECIMAL(18,2) NOT NULL,
    "calculated_fee" DECIMAL(18,2) NOT NULL,
    "total_amount" DECIMAL(18,2) NOT NULL,
    "status" "InquiryStatus" NOT NULL DEFAULT 'RETRIEVED',
    "external_ref" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bill_inquiries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" BIGSERIAL NOT NULL,
    "reference_no" TEXT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "agent_id" BIGINT,
    "service_id" BIGINT NOT NULL,
    "inquiry_id" BIGINT,
    "idempotency_key" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "biller_reference" TEXT,
    "customer_reference" TEXT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "fee" DECIMAL(18,2) NOT NULL,
    "total" DECIMAL(18,2) NOT NULL,
    "status" "PaymentStatus" NOT NULL DEFAULT 'INITIATED',
    "failure_reason" TEXT,
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "next_retry_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_holds" (
    "id" BIGSERIAL NOT NULL,
    "payment_id" BIGINT NOT NULL,
    "wallet_id" BIGINT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "status" "HoldStatus" NOT NULL DEFAULT 'HELD',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "released_at" TIMESTAMP(3),

    CONSTRAINT "payment_holds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "commissions" (
    "id" BIGSERIAL NOT NULL,
    "payment_id" BIGINT NOT NULL,
    "agent_id" BIGINT NOT NULL,
    "commission_rate" DECIMAL(5,4) NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "status" "CommissionStatus" NOT NULL DEFAULT 'CREDITED',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "commissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refund_requests" (
    "id" BIGSERIAL NOT NULL,
    "payment_id" BIGINT NOT NULL,
    "customer_id" BIGINT NOT NULL,
    "reviewed_by" BIGINT,
    "amount" DECIMAL(18,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'PENDING',
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewed_at" TIMESTAMP(3),

    CONSTRAINT "refund_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "callback_events" (
    "id" BIGSERIAL NOT NULL,
    "payment_id" BIGINT NOT NULL,
    "external_reference" TEXT NOT NULL,
    "event_key" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "event_status" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "callback_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" BIGSERIAL NOT NULL,
    "payment_id" BIGINT,
    "user_id" BIGINT NOT NULL,
    "channel" "NotificationChannel" NOT NULL,
    "template_key" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "status" "NotificationStatus" NOT NULL DEFAULT 'PENDING',
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMP(3),

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "settlement_files" (
    "id" BIGSERIAL NOT NULL,
    "biller_id" BIGINT NOT NULL,
    "file_name" TEXT NOT NULL,
    "file_status" "SettlementFileStatus" NOT NULL DEFAULT 'UPLOADED',
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "settlement_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "settlement_records" (
    "id" BIGSERIAL NOT NULL,
    "settlement_id" BIGINT NOT NULL,
    "payment_id" BIGINT,
    "external_reference" TEXT NOT NULL,
    "payment_reference" TEXT,
    "amount" DECIMAL(18,2) NOT NULL,
    "payment_status" TEXT NOT NULL,
    "match_status" "MatchStatus" NOT NULL,
    "discrepancy_note" TEXT,

    CONSTRAINT "settlement_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reconciliation_reports" (
    "id" BIGSERIAL NOT NULL,
    "settlement_id" BIGINT NOT NULL,
    "report_date" DATE NOT NULL,
    "matched_count" INTEGER NOT NULL,
    "unmatched_count" INTEGER NOT NULL,
    "total_difference" DECIMAL(18,2) NOT NULL,
    "report_status" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reconciliation_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" BIGSERIAL NOT NULL,
    "actor_user_id" BIGINT,
    "action" TEXT NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_reference" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" BIGSERIAL NOT NULL,
    "event_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "aggregate_id" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "published_at" TIMESTAMP(3),
    "retry_count" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payment_policies_verification_level_key" ON "payment_policies"("verification_level");

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "users_phone_key" ON "users"("phone");

-- CreateIndex
CREATE INDEX "users_account_status_blocked_until_idx" ON "users"("account_status", "blocked_until");

-- CreateIndex
CREATE UNIQUE INDEX "wallets_user_id_key" ON "wallets"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "wallet_topups_external_reference_key" ON "wallet_topups"("external_reference");

-- CreateIndex
CREATE INDEX "wallet_topups_wallet_id_created_at_idx" ON "wallet_topups"("wallet_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_entries_reference_key" ON "ledger_entries"("reference");

-- CreateIndex
CREATE INDEX "ledger_entries_wallet_id_created_at_idx" ON "ledger_entries"("wallet_id", "created_at");

-- CreateIndex
CREATE INDEX "ledger_entries_payment_id_idx" ON "ledger_entries"("payment_id");

-- CreateIndex
CREATE INDEX "ledger_entries_topup_id_idx" ON "ledger_entries"("topup_id");

-- CreateIndex
CREATE INDEX "ledger_entries_refund_id_idx" ON "ledger_entries"("refund_id");

-- CreateIndex
CREATE UNIQUE INDEX "billers_code_key" ON "billers"("code");

-- CreateIndex
CREATE UNIQUE INDEX "services_biller_id_code_key" ON "services"("biller_id", "code");

-- CreateIndex
CREATE UNIQUE INDEX "service_input_fields_service_id_field_name_key" ON "service_input_fields"("service_id", "field_name");

-- CreateIndex
CREATE INDEX "fee_rules_is_active_rule_scope_biller_id_service_id_idx" ON "fee_rules"("is_active", "rule_scope", "biller_id", "service_id");

-- CreateIndex
CREATE INDEX "bill_inquiries_user_id_created_at_idx" ON "bill_inquiries"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "payments_reference_no_key" ON "payments"("reference_no");

-- CreateIndex
CREATE UNIQUE INDEX "payments_inquiry_id_key" ON "payments"("inquiry_id");

-- CreateIndex
CREATE INDEX "payments_user_id_created_at_idx" ON "payments"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "payments_status_next_retry_at_idx" ON "payments"("status", "next_retry_at");

-- CreateIndex
CREATE INDEX "payments_biller_reference_idx" ON "payments"("biller_reference");

-- CreateIndex
CREATE INDEX "payments_service_id_created_at_idx" ON "payments"("service_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "payments_user_id_idempotency_key_key" ON "payments"("user_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "payment_holds_payment_id_key" ON "payment_holds"("payment_id");

-- CreateIndex
CREATE INDEX "payment_holds_wallet_id_status_idx" ON "payment_holds"("wallet_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "commissions_payment_id_key" ON "commissions"("payment_id");

-- CreateIndex
CREATE INDEX "commissions_agent_id_created_at_idx" ON "commissions"("agent_id", "created_at");

-- CreateIndex
CREATE INDEX "refund_requests_payment_id_status_idx" ON "refund_requests"("payment_id", "status");

-- CreateIndex
CREATE INDEX "refund_requests_status_requested_at_idx" ON "refund_requests"("status", "requested_at");

-- CreateIndex
CREATE UNIQUE INDEX "callback_events_event_key_key" ON "callback_events"("event_key");

-- CreateIndex
CREATE INDEX "callback_events_payment_id_received_at_idx" ON "callback_events"("payment_id", "received_at");

-- CreateIndex
CREATE INDEX "callback_events_external_reference_idx" ON "callback_events"("external_reference");

-- CreateIndex
CREATE INDEX "notifications_status_retry_count_idx" ON "notifications"("status", "retry_count");

-- CreateIndex
CREATE INDEX "notifications_user_id_created_at_idx" ON "notifications"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "notifications_payment_id_idx" ON "notifications"("payment_id");

-- CreateIndex
CREATE INDEX "settlement_files_biller_id_received_at_idx" ON "settlement_files"("biller_id", "received_at");

-- CreateIndex
CREATE INDEX "settlement_records_settlement_id_match_status_idx" ON "settlement_records"("settlement_id", "match_status");

-- CreateIndex
CREATE INDEX "settlement_records_external_reference_idx" ON "settlement_records"("external_reference");

-- CreateIndex
CREATE INDEX "reconciliation_reports_settlement_id_idx" ON "reconciliation_reports"("settlement_id");

-- CreateIndex
CREATE INDEX "reconciliation_reports_report_date_idx" ON "reconciliation_reports"("report_date");

-- CreateIndex
CREATE INDEX "audit_logs_entity_type_entity_reference_idx" ON "audit_logs"("entity_type", "entity_reference");

-- CreateIndex
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_event_id_key" ON "outbox_events"("event_id");

-- CreateIndex
CREATE INDEX "outbox_events_published_at_created_at_idx" ON "outbox_events"("published_at", "created_at");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_verification_level_fkey" FOREIGN KEY ("verification_level") REFERENCES "payment_policies"("verification_level") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_topups" ADD CONSTRAINT "wallet_topups_wallet_id_fkey" FOREIGN KEY ("wallet_id") REFERENCES "wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_topups" ADD CONSTRAINT "wallet_topups_initiated_by_fkey" FOREIGN KEY ("initiated_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_wallet_id_fkey" FOREIGN KEY ("wallet_id") REFERENCES "wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_topup_id_fkey" FOREIGN KEY ("topup_id") REFERENCES "wallet_topups"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_refund_id_fkey" FOREIGN KEY ("refund_id") REFERENCES "refund_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "services" ADD CONSTRAINT "services_biller_id_fkey" FOREIGN KEY ("biller_id") REFERENCES "billers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_input_fields" ADD CONSTRAINT "service_input_fields_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_rules" ADD CONSTRAINT "fee_rules_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fee_rules" ADD CONSTRAINT "fee_rules_biller_id_fkey" FOREIGN KEY ("biller_id") REFERENCES "billers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bill_inquiries" ADD CONSTRAINT "bill_inquiries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bill_inquiries" ADD CONSTRAINT "bill_inquiries_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_inquiry_id_fkey" FOREIGN KEY ("inquiry_id") REFERENCES "bill_inquiries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_holds" ADD CONSTRAINT "payment_holds_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_holds" ADD CONSTRAINT "payment_holds_wallet_id_fkey" FOREIGN KEY ("wallet_id") REFERENCES "wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commissions" ADD CONSTRAINT "commissions_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commissions" ADD CONSTRAINT "commissions_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refund_requests" ADD CONSTRAINT "refund_requests_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refund_requests" ADD CONSTRAINT "refund_requests_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refund_requests" ADD CONSTRAINT "refund_requests_reviewed_by_fkey" FOREIGN KEY ("reviewed_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "callback_events" ADD CONSTRAINT "callback_events_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlement_files" ADD CONSTRAINT "settlement_files_biller_id_fkey" FOREIGN KEY ("biller_id") REFERENCES "billers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlement_records" ADD CONSTRAINT "settlement_records_settlement_id_fkey" FOREIGN KEY ("settlement_id") REFERENCES "settlement_files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlement_records" ADD CONSTRAINT "settlement_records_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reconciliation_reports" ADD CONSTRAINT "reconciliation_reports_settlement_id_fkey" FOREIGN KEY ("settlement_id") REFERENCES "settlement_files"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ============================================================================
-- Custom PostgreSQL Integrity Constraints & Partial Unique Indexes
-- ============================================================================

-- Non-negative wallet balances & monetary invariants
ALTER TABLE "wallets"
  ADD CONSTRAINT "chk_wallets_available_non_negative" CHECK ("available_balance" >= 0),
  ADD CONSTRAINT "chk_wallets_held_non_negative" CHECK ("held_balance" >= 0);

ALTER TABLE "wallet_topups"
  ADD CONSTRAINT "chk_wallet_topups_amount_positive" CHECK ("amount" > 0);

ALTER TABLE "payment_holds"
  ADD CONSTRAINT "chk_payment_holds_amount_positive" CHECK ("amount" > 0);

ALTER TABLE "payments"
  ADD CONSTRAINT "chk_payments_amounts_valid" CHECK ("amount" > 0 AND "fee" >= 0 AND "total" = "amount" + "fee");

ALTER TABLE "refund_requests"
  ADD CONSTRAINT "chk_refund_requests_amount_positive" CHECK ("amount" > 0);

ALTER TABLE "commissions"
  ADD CONSTRAINT "chk_commissions_valid" CHECK ("amount" >= 0 AND "commission_rate" >= 0 AND "commission_rate" <= 1);

ALTER TABLE "ledger_entries"
  ADD CONSTRAINT "chk_ledger_entries_amount_nonzero" CHECK ("amount" <> 0),
  ADD CONSTRAINT "chk_ledger_entries_balance_after_non_negative" CHECK ("balance_after" >= 0);

-- Prevent duplicate ledger postings for the same operation without blocking
-- legitimate multi-entry double-entry rows (e.g., HOLD_RESERVE on AVAILABLE + HELD)
CREATE UNIQUE INDEX "uq_ledger_payment_op"
  ON "ledger_entries" ("wallet_id", "payment_id", "entry_type", "balance_type")
  WHERE "payment_id" IS NOT NULL;

CREATE UNIQUE INDEX "uq_ledger_topup_op"
  ON "ledger_entries" ("wallet_id", "topup_id", "entry_type", "balance_type")
  WHERE "topup_id" IS NOT NULL;

CREATE UNIQUE INDEX "uq_ledger_refund_op"
  ON "ledger_entries" ("wallet_id", "refund_id", "entry_type", "balance_type")
  WHERE "refund_id" IS NOT NULL;

-- Prevent duplicate active or processed refunds for the same payment
CREATE UNIQUE INDEX "uq_refund_active_per_payment"
  ON "refund_requests" ("payment_id")
  WHERE "status" IN ('PENDING', 'APPROVED', 'PROCESSED');
