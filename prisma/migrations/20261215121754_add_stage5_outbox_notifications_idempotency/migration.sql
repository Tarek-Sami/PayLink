-- DropIndex
DROP INDEX "notifications_status_retry_count_idx";

-- AlterTable
ALTER TABLE "notifications" ADD COLUMN     "event_id" TEXT,
ADD COLUMN     "next_retry_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "settlement_files" ADD COLUMN     "file_format" TEXT NOT NULL DEFAULT 'CSV',
ADD COLUMN     "raw_content" TEXT;

-- CreateTable
CREATE TABLE "consumed_events" (
    "id" BIGSERIAL NOT NULL,
    "consumer_name" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "processed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consumed_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "consumed_events_event_type_processed_at_idx" ON "consumed_events"("event_type", "processed_at");

-- CreateIndex
CREATE UNIQUE INDEX "consumed_events_consumer_name_event_id_key" ON "consumed_events"("consumer_name", "event_id");

-- CreateIndex
CREATE INDEX "notifications_status_next_retry_at_retry_count_idx" ON "notifications"("status", "next_retry_at", "retry_count");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_event_id_channel_key" ON "notifications"("event_id", "channel");
