-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "late_fee_p" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "late_cancel_fees" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "driver_id" UUID NOT NULL,
    "amount_p" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "charged_booking_id" UUID,
    "credit_statement_id" UUID,
    "removed_at" TIMESTAMPTZ(3),
    "removed_by_id" UUID,
    "removed_reason" TEXT,

    CONSTRAINT "late_cancel_fees_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "late_cancel_fees_booking_id_key" ON "late_cancel_fees"("booking_id");

-- CreateIndex
CREATE INDEX "late_cancel_fees_customer_id_idx" ON "late_cancel_fees"("customer_id");

-- CreateIndex
CREATE INDEX "late_cancel_fees_driver_id_idx" ON "late_cancel_fees"("driver_id");

-- CreateIndex
CREATE INDEX "late_cancel_fees_charged_booking_id_idx" ON "late_cancel_fees"("charged_booking_id");

-- CreateIndex
CREATE INDEX "late_cancel_fees_credit_statement_id_idx" ON "late_cancel_fees"("credit_statement_id");

-- AddForeignKey
ALTER TABLE "late_cancel_fees" ADD CONSTRAINT "late_cancel_fees_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "late_cancel_fees" ADD CONSTRAINT "late_cancel_fees_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "late_cancel_fees" ADD CONSTRAINT "late_cancel_fees_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "late_cancel_fees" ADD CONSTRAINT "late_cancel_fees_charged_booking_id_fkey" FOREIGN KEY ("charged_booking_id") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "late_cancel_fees" ADD CONSTRAINT "late_cancel_fees_credit_statement_id_fkey" FOREIGN KEY ("credit_statement_id") REFERENCES "driver_fee_statements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "late_cancel_fees" ADD CONSTRAINT "late_cancel_fees_removed_by_id_fkey" FOREIGN KEY ("removed_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Prisma does not manage CHECK constraints, so they stay as written (D-096).

-- The cash now also carries late cancel fees from earlier trips.
ALTER TABLE "bookings" DROP CONSTRAINT "bookings_total_after_discount";
ALTER TABLE "bookings"
  ADD CONSTRAINT "bookings_total_after_discount"
    CHECK ("total_p" = "subtotal_p" + "waiting_fee_p" + "late_fee_p" - "discount_p"),
  ADD CONSTRAINT "bookings_late_fee_not_negative" CHECK ("late_fee_p" >= 0);

ALTER TABLE "late_cancel_fees"
  ADD CONSTRAINT "late_cancel_fees_amount_positive" CHECK ("amount_p" > 0),
  ADD CONSTRAINT "late_cancel_fees_not_on_itself" CHECK ("charged_booking_id" <> "booking_id"),
  -- Taken off the driver's fees only once a later trip carried it.
  ADD CONSTRAINT "late_cancel_fees_credit_after_charge"
    CHECK ("credit_statement_id" IS NULL OR "charged_booking_id" IS NOT NULL),
  -- Removed by staff: with a reason, and never also credited or carried.
  ADD CONSTRAINT "late_cancel_fees_removed_with_reason"
    CHECK (("removed_at" IS NULL) = ("removed_reason" IS NULL)),
  ADD CONSTRAINT "late_cancel_fees_removed_reason_length"
    CHECK ("removed_reason" IS NULL OR char_length("removed_reason") BETWEEN 2 AND 300),
  ADD CONSTRAINT "late_cancel_fees_removed_not_used"
    CHECK ("removed_at" IS NULL OR ("charged_booking_id" IS NULL AND "credit_statement_id" IS NULL));
