-- CreateEnum
CREATE TYPE "EmailKind" AS ENUM ('staff_invite', 'staff_reset', 'receipt');

-- AlterTable
ALTER TABLE "customer_profiles" ADD COLUMN     "email_receipts" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "email_outbox" (
    "id" UUID NOT NULL,
    "kind" "EmailKind" NOT NULL,
    "to" TEXT,
    "subject" TEXT,
    "text_enc" BYTEA,
    "booking_id" UUID,
    "status" "DeliveryStatus" NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_until" TIMESTAMPTZ(3),
    "sent_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "email_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "email_outbox_status_next_attempt_at_idx" ON "email_outbox"("status", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "email_outbox_kind_booking_id_key" ON "email_outbox"("kind", "booking_id");
