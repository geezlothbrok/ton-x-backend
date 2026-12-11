-- D-090: staff take back a reported fee payment they could not find, with a reason.
ALTER TYPE "NotificationKind" ADD VALUE 'fee_not_found';

ALTER TABLE "driver_fee_statements" ADD COLUMN "not_found_at" TIMESTAMPTZ(3),
ADD COLUMN "not_found_momo_id" TEXT,
ADD COLUMN "not_found_reason" TEXT;

ALTER TABLE "driver_fee_statements" ADD CONSTRAINT "driver_fee_statements_not_found_whole"
  CHECK (("not_found_at" IS NULL) = ("not_found_momo_id" IS NULL)
    AND ("not_found_at" IS NULL) = ("not_found_reason" IS NULL));
