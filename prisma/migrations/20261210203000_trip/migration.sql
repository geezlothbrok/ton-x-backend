-- CreateEnum
CREATE TYPE "EvidenceKind" AS ENUM ('loading_on_truck', 'loading_tied_down', 'delivery');

-- CreateEnum
CREATE TYPE "RatingDirection" AS ENUM ('customer_to_driver', 'driver_to_customer');

-- CreateEnum
CREATE TYPE "ReviewState" AS ENUM ('none', 'published', 'held');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "BookingEventKind" ADD VALUE 'arrived_pickup';
ALTER TYPE "BookingEventKind" ADD VALUE 'loading_done';
ALTER TYPE "BookingEventKind" ADD VALUE 'pin_wrong';
ALTER TYPE "BookingEventKind" ADD VALUE 'pin_locked';
ALTER TYPE "BookingEventKind" ADD VALUE 'pin_unlocked';
ALTER TYPE "BookingEventKind" ADD VALUE 'loaded';
ALTER TYPE "BookingEventKind" ADD VALUE 'arrived_dropoff';
ALTER TYPE "BookingEventKind" ADD VALUE 'delivered';
ALTER TYPE "BookingEventKind" ADD VALUE 'customer_paid';
ALTER TYPE "BookingEventKind" ADD VALUE 'completed';
ALTER TYPE "BookingEventKind" ADD VALUE 'no_pay_reported';
ALTER TYPE "BookingEventKind" ADD VALUE 'load_issue_reported';
ALTER TYPE "BookingEventKind" ADD VALUE 'receiver_shared';

-- AlterTable
ALTER TABLE "booking_events" ADD COLUMN     "flag" TEXT,
ADD COLUMN     "op_id" TEXT,
ADD COLUMN     "queued" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "arrived_dropoff_at" TIMESTAMPTZ(3),
ADD COLUMN     "arrived_pickup_at" TIMESTAMPTZ(3),
ADD COLUMN     "completed_at" TIMESTAMPTZ(3),
ADD COLUMN     "customer_paid_at" TIMESTAMPTZ(3),
ADD COLUMN     "delivered_at" TIMESTAMPTZ(3),
ADD COLUMN     "driver_closed_at" TIMESTAMPTZ(3),
ADD COLUMN     "loaded_at" TIMESTAMPTZ(3),
ADD COLUMN     "loading_done_at" TIMESTAMPTZ(3),
ADD COLUMN     "pin_locked_at" TIMESTAMPTZ(3),
ADD COLUMN     "pin_tries" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "received_by" TEXT,
ADD COLUMN     "receiver_name" TEXT,
ADD COLUMN     "receiver_phone" TEXT,
ADD COLUMN     "signature" TEXT,
ADD COLUMN     "waiting_fee_p" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "trip_evidence" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "driver_id" UUID NOT NULL,
    "kind" "EvidenceKind" NOT NULL,
    "sha256" TEXT NOT NULL,
    "taken_at" TIMESTAMPTZ(3) NOT NULL,
    "bytes" INTEGER NOT NULL,
    "storage_key" TEXT,
    "uploaded_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_evidence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ratings" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "direction" "RatingDirection" NOT NULL,
    "reviewer_id" UUID NOT NULL,
    "reviewee_id" UUID NOT NULL,
    "stars" INTEGER NOT NULL,
    "tags" TEXT[],
    "comment" TEXT NOT NULL DEFAULT '',
    "review" "ReviewState" NOT NULL DEFAULT 'none',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ratings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trip_messages" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "sender_id" UUID NOT NULL,
    "from_role" "ActorType" NOT NULL,
    "text" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "trip_evidence_booking_id_idx" ON "trip_evidence"("booking_id");

-- CreateIndex
CREATE INDEX "ratings_reviewee_id_direction_idx" ON "ratings"("reviewee_id", "direction");

-- CreateIndex
CREATE UNIQUE INDEX "ratings_booking_id_direction_key" ON "ratings"("booking_id", "direction");

-- CreateIndex
CREATE INDEX "trip_messages_booking_id_at_idx" ON "trip_messages"("booking_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "booking_events_booking_id_op_id_key" ON "booking_events"("booking_id", "op_id");

-- AddForeignKey
ALTER TABLE "trip_evidence" ADD CONSTRAINT "trip_evidence_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ratings" ADD CONSTRAINT "ratings_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_messages" ADD CONSTRAINT "trip_messages_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Prisma does not manage CHECK constraints, so they stay as written (D-053).

-- The cash now includes any waiting past the free loading time.
ALTER TABLE "bookings" DROP CONSTRAINT "bookings_total_after_discount";
ALTER TABLE "bookings"
  ADD CONSTRAINT "bookings_total_after_discount"
    CHECK ("total_p" = "subtotal_p" + "waiting_fee_p" - "discount_p"),
  ADD CONSTRAINT "bookings_waiting_fee_not_negative" CHECK ("waiting_fee_p" >= 0),
  ADD CONSTRAINT "bookings_pin_tries_range" CHECK ("pin_tries" BETWEEN 0 AND 3),
  ADD CONSTRAINT "bookings_pin_locked_after_three"
    CHECK ("pin_locked_at" IS NULL OR "pin_tries" = 3),
  ADD CONSTRAINT "bookings_received_by_length"
    CHECK ("received_by" IS NULL OR char_length("received_by") BETWEEN 2 AND 60),
  ADD CONSTRAINT "bookings_signature_length"
    CHECK ("signature" IS NULL OR char_length("signature") BETWEEN 1 AND 20000),
  ADD CONSTRAINT "bookings_receiver_phone_format"
    CHECK ("receiver_phone" IS NULL OR "receiver_phone" ~ '^\+233[2-5][0-9]{8}$'),
  -- Each stage of the trip has the time it was reached (D-006).
  ADD CONSTRAINT "bookings_trip_times" CHECK (
    (status NOT IN ('arrived_pickup', 'in_transit', 'arrived_dropoff', 'delivered', 'completed')
      OR arrived_pickup_at IS NOT NULL)
    AND (status NOT IN ('in_transit', 'arrived_dropoff', 'delivered', 'completed')
      OR loaded_at IS NOT NULL)
    AND (status NOT IN ('arrived_dropoff', 'delivered', 'completed')
      OR arrived_dropoff_at IS NOT NULL)
    AND (status NOT IN ('delivered', 'completed')
      OR (delivered_at IS NOT NULL AND received_by IS NOT NULL AND signature IS NOT NULL))
    AND (status <> 'completed' OR completed_at IS NOT NULL)
  );

ALTER TABLE "booking_events"
  ADD CONSTRAINT "booking_events_op_id_format"
    CHECK ("op_id" IS NULL OR "op_id" ~ '^[A-Za-z0-9_-]{6,64}$'),
  ADD CONSTRAINT "booking_events_flag_length" CHECK (char_length("flag") <= 200);

ALTER TABLE "trip_evidence"
  ADD CONSTRAINT "trip_evidence_sha256_format" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "trip_evidence_bytes_range" CHECK ("bytes" BETWEEN 1 AND 10485760),
  ADD CONSTRAINT "trip_evidence_uploaded"
    CHECK (("storage_key" IS NULL) = ("uploaded_at" IS NULL));

ALTER TABLE "ratings"
  ADD CONSTRAINT "ratings_stars_range" CHECK ("stars" BETWEEN 1 AND 5),
  ADD CONSTRAINT "ratings_comment_length" CHECK (char_length("comment") <= 500),
  ADD CONSTRAINT "ratings_tags_count" CHECK (cardinality("tags") <= 10),
  ADD CONSTRAINT "ratings_not_yourself" CHECK ("reviewer_id" <> "reviewee_id"),
  ADD CONSTRAINT "ratings_review_state"
    CHECK (("comment" = '') = ("review" = 'none'));

ALTER TABLE "trip_messages"
  ADD CONSTRAINT "trip_messages_text_length" CHECK (char_length("text") BETWEEN 1 AND 500),
  ADD CONSTRAINT "trip_messages_from_role" CHECK ("from_role" IN ('customer', 'driver'));
