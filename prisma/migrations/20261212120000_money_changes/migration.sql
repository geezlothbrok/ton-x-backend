-- CreateEnum
CREATE TYPE "AdjustmentKind" AS ENUM ('discount', 'lower_fee', 'cash_refund');

-- CreateEnum
CREATE TYPE "AdjustmentStatus" AS ENUM ('done', 'waiting_approval', 'declined');

-- AlterEnum
ALTER TYPE "BookingEventKind" ADD VALUE IF NOT EXISTS 'money_adjusted';
ALTER TYPE "BookingEventKind" ADD VALUE IF NOT EXISTS 'adjustment_requested';
ALTER TYPE "BookingEventKind" ADD VALUE IF NOT EXISTS 'adjustment_approved';
ALTER TYPE "BookingEventKind" ADD VALUE IF NOT EXISTS 'adjustment_declined';
ALTER TYPE "NotificationKind" ADD VALUE IF NOT EXISTS 'discount_given';

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "fee_relief_p" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "staff_discount_p" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "customer_discounts" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "amount_p" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "given_by_id" UUID NOT NULL,
    "adjustment_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "used_on_id" UUID,
    "used_at" TIMESTAMPTZ(3),
    "removed_at" TIMESTAMPTZ(3),
    "removed_by_id" UUID,

    CONSTRAINT "customer_discounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_adjustments" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "kind" "AdjustmentKind" NOT NULL,
    "amount_p" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "AdjustmentStatus" NOT NULL,
    "requested_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by_id" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "applied_at" TIMESTAMPTZ(3),
    "fee_statement_id" UUID,

    CONSTRAINT "booking_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "customer_discounts_adjustment_id_key" ON "customer_discounts"("adjustment_id");

-- CreateIndex
CREATE INDEX "customer_discounts_customer_id_created_at_idx" ON "customer_discounts"("customer_id", "created_at");

-- CreateIndex
CREATE INDEX "customer_discounts_used_on_id_idx" ON "customer_discounts"("used_on_id");

-- CreateIndex
CREATE INDEX "booking_adjustments_booking_id_created_at_idx" ON "booking_adjustments"("booking_id", "created_at");

-- CreateIndex
CREATE INDEX "booking_adjustments_status_idx" ON "booking_adjustments"("status");

-- CreateIndex
CREATE INDEX "booking_adjustments_fee_statement_id_idx" ON "booking_adjustments"("fee_statement_id");

-- AddForeignKey
ALTER TABLE "customer_discounts" ADD CONSTRAINT "customer_discounts_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_discounts" ADD CONSTRAINT "customer_discounts_given_by_id_fkey" FOREIGN KEY ("given_by_id") REFERENCES "staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_discounts" ADD CONSTRAINT "customer_discounts_removed_by_id_fkey" FOREIGN KEY ("removed_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_discounts" ADD CONSTRAINT "customer_discounts_used_on_id_fkey" FOREIGN KEY ("used_on_id") REFERENCES "bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_discounts" ADD CONSTRAINT "customer_discounts_adjustment_id_fkey" FOREIGN KEY ("adjustment_id") REFERENCES "booking_adjustments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_adjustments" ADD CONSTRAINT "booking_adjustments_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_adjustments" ADD CONSTRAINT "booking_adjustments_requested_by_id_fkey" FOREIGN KEY ("requested_by_id") REFERENCES "staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_adjustments" ADD CONSTRAINT "booking_adjustments_decided_by_id_fkey" FOREIGN KEY ("decided_by_id") REFERENCES "staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_adjustments" ADD CONSTRAINT "booking_adjustments_fee_statement_id_fkey" FOREIGN KEY ("fee_statement_id") REFERENCES "driver_fee_statements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Prisma does not manage CHECK constraints, so they stay as written (D-053).

-- A discount comes from a promo code or from the customer's staff discounts (D-033).
ALTER TABLE "bookings" DROP CONSTRAINT "bookings_discount_has_promo";
ALTER TABLE "bookings"
  ADD CONSTRAINT "bookings_discount_has_source"
    CHECK ("discount_p" - "staff_discount_p" = 0 OR "promo_id" IS NOT NULL),
  ADD CONSTRAINT "bookings_staff_discount_range"
    CHECK ("staff_discount_p" >= 0 AND "staff_discount_p" <= "discount_p"),
  ADD CONSTRAINT "bookings_fee_relief_not_negative" CHECK ("fee_relief_p" >= 0);

ALTER TABLE "customer_discounts"
  ADD CONSTRAINT "customer_discounts_amount_positive" CHECK ("amount_p" > 0),
  ADD CONSTRAINT "customer_discounts_label_length"
    CHECK (char_length(btrim("label")) BETWEEN 1 AND 40),
  ADD CONSTRAINT "customer_discounts_used_when"
    CHECK (("used_on_id" IS NULL) = ("used_at" IS NULL)),
  ADD CONSTRAINT "customer_discounts_used_or_removed"
    CHECK ("used_on_id" IS NULL OR "removed_at" IS NULL);

ALTER TABLE "booking_adjustments"
  ADD CONSTRAINT "booking_adjustments_amount_positive" CHECK ("amount_p" > 0),
  ADD CONSTRAINT "booking_adjustments_reason_length"
    CHECK (char_length(btrim("reason")) BETWEEN 1 AND 300),
  -- Waiting changes nothing; declined never changed anything; done changed the money.
  ADD CONSTRAINT "booking_adjustments_status_times" CHECK (
    ("status" = 'waiting_approval' AND "decided_at" IS NULL AND "applied_at" IS NULL)
    OR ("status" = 'declined' AND "decided_at" IS NOT NULL AND "applied_at" IS NULL)
    OR ("status" = 'done' AND "applied_at" IS NOT NULL)),
  ADD CONSTRAINT "booking_adjustments_decided_by_set"
    CHECK (("decided_at" IS NULL) = ("decided_by_id" IS NULL)),
  -- The person who asked can never be the one who decides (D-032).
  ADD CONSTRAINT "booking_adjustments_second_person"
    CHECK ("decided_by_id" IS NULL OR "decided_by_id" <> "requested_by_id"),
  ADD CONSTRAINT "booking_adjustments_statement_for_fees"
    CHECK ("fee_statement_id" IS NULL OR ("kind" = 'lower_fee' AND "status" = 'done'));
