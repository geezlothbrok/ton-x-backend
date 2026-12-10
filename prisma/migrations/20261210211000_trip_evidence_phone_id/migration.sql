-- Photo ids come from the phone ("ev-…"), so they are kept apart from the row's own id (D-053).
-- DropIndex
DROP INDEX "trip_evidence_booking_id_idx";

-- AlterTable
ALTER TABLE "trip_evidence" ADD COLUMN     "phone_id" TEXT NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "trip_evidence_booking_id_phone_id_key" ON "trip_evidence"("booking_id", "phone_id");


ALTER TABLE "trip_evidence" ADD CONSTRAINT "trip_evidence_phone_id_format" CHECK ("phone_id" ~ '^[A-Za-z0-9_-]{6,64}$');
