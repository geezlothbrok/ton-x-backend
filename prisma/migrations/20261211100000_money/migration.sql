-- Money (Phase 5 step 1, D-055): weekly TON X fee statements and staff cash checks.

-- AlterEnum
ALTER TYPE "BookingEventKind" ADD VALUE 'cash_checked';

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "cash_checked_at" TIMESTAMPTZ(3),
ADD COLUMN     "cash_checked_by_id" UUID,
ADD COLUMN     "cash_checked_how" TEXT,
ADD COLUMN     "fee_statement_id" UUID;

-- CreateTable
CREATE TABLE "driver_fee_statements" (
    "id" UUID NOT NULL,
    "number" SERIAL NOT NULL,
    "driver_id" UUID NOT NULL,
    "period_start" DATE NOT NULL,
    "due_on" DATE NOT NULL,
    "trips" INTEGER NOT NULL DEFAULT 0,
    "cash_p" INTEGER NOT NULL DEFAULT 0,
    "amount_p" INTEGER NOT NULL DEFAULT 0,
    "carried_into_id" UUID,
    "reported_at" TIMESTAMPTZ(3),
    "reported_momo_id" TEXT,
    "reported_amount_p" INTEGER,
    "received_at" TIMESTAMPTZ(3),
    "received_by_id" UUID,
    "reminded_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "driver_fee_statements_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "driver_fee_statements_number_key" ON "driver_fee_statements"("number");

-- CreateIndex
CREATE INDEX "driver_fee_statements_driver_id_period_start_idx" ON "driver_fee_statements"("driver_id", "period_start");

-- CreateIndex
CREATE INDEX "driver_fee_statements_due_on_idx" ON "driver_fee_statements"("due_on");

-- CreateIndex
CREATE INDEX "bookings_status_fee_statement_id_idx" ON "bookings"("status", "fee_statement_id");

-- CreateIndex
CREATE INDEX "bookings_fee_statement_id_idx" ON "bookings"("fee_statement_id");

-- CreateIndex
CREATE INDEX "bookings_completed_at_idx" ON "bookings"("completed_at");

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_cash_checked_by_id_fkey" FOREIGN KEY ("cash_checked_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_fee_statement_id_fkey" FOREIGN KEY ("fee_statement_id") REFERENCES "driver_fee_statements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_fee_statements" ADD CONSTRAINT "driver_fee_statements_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_fee_statements" ADD CONSTRAINT "driver_fee_statements_received_by_id_fkey" FOREIGN KEY ("received_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_fee_statements" ADD CONSTRAINT "driver_fee_statements_carried_into_id_fkey" FOREIGN KEY ("carried_into_id") REFERENCES "driver_fee_statements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Only completed trips carry fees.
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_fee_statement_check"
  CHECK ("fee_statement_id" IS NULL OR "status" = 'completed');
-- A cash check says when and how; who may be gone (staff removed).
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_cash_checked_check" CHECK (
  ("cash_checked_at" IS NULL AND "cash_checked_by_id" IS NULL AND "cash_checked_how" IS NULL)
  OR ("cash_checked_at" IS NOT NULL AND length(btrim("cash_checked_how")) BETWEEN 1 AND 200)
);

ALTER TABLE "driver_fee_statements" ADD CONSTRAINT "driver_fee_statements_week_check" CHECK (
  EXTRACT(ISODOW FROM "period_start") = 1 AND "due_on" = "period_start" + 7
);
ALTER TABLE "driver_fee_statements" ADD CONSTRAINT "driver_fee_statements_counts_check"
  CHECK ("trips" >= 0 AND "cash_p" >= 0);
ALTER TABLE "driver_fee_statements" ADD CONSTRAINT "driver_fee_statements_reported_check" CHECK (
  ("reported_at" IS NULL AND "reported_momo_id" IS NULL AND "reported_amount_p" IS NULL)
  OR ("reported_at" IS NOT NULL AND "reported_momo_id" ~ '^[A-Za-z0-9]{6,20}$' AND "reported_amount_p" > 0)
);
ALTER TABLE "driver_fee_statements" ADD CONSTRAINT "driver_fee_statements_received_check"
  CHECK ("received_at" IS NOT NULL OR "received_by_id" IS NULL);
ALTER TABLE "driver_fee_statements" ADD CONSTRAINT "driver_fee_statements_carried_check"
  CHECK ("carried_into_id" IS NULL OR ("carried_into_id" <> "id" AND "amount_p" <= 0));
