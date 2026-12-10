-- CreateEnum
CREATE TYPE "OfferStatus" AS ENUM ('pending', 'accepted', 'declined', 'expired', 'withdrawn');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "BookingEventKind" ADD VALUE 'offered';
ALTER TYPE "BookingEventKind" ADD VALUE 'offer_declined';
ALTER TYPE "BookingEventKind" ADD VALUE 'offer_expired';
ALTER TYPE "BookingEventKind" ADD VALUE 'accepted';
ALTER TYPE "BookingEventKind" ADD VALUE 'taken_ahead';
ALTER TYPE "BookingEventKind" ADD VALUE 'given_back';
ALTER TYPE "BookingEventKind" ADD VALUE 'assigned';
ALTER TYPE "BookingEventKind" ADD VALUE 'driver_changed';
ALTER TYPE "BookingEventKind" ADD VALUE 'driver_cancelled';

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "accepted_at" TIMESTAMPTZ(3),
ADD COLUMN     "assigned_by_id" UUID,
ADD COLUMN     "driver_id" UUID,
ADD COLUMN     "pin_enc" BYTEA,
ADD COLUMN     "search_ends_at" TIMESTAMPTZ(3),
ADD COLUMN     "vehicle_id" UUID;

-- CreateTable
CREATE TABLE "booking_offers" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "driver_id" UUID NOT NULL,
    "vehicle_id" UUID NOT NULL,
    "round" TIMESTAMPTZ(3) NOT NULL,
    "status" "OfferStatus" NOT NULL DEFAULT 'pending',
    "distance_m" INTEGER NOT NULL,
    "sent_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "answered_at" TIMESTAMPTZ(3),

    CONSTRAINT "booking_offers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "driver_presence" (
    "driver_id" UUID NOT NULL,
    "online" BOOLEAN NOT NULL DEFAULT false,
    "online_since" TIMESTAMPTZ(3),
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "location" extensions.geography(Point, 4326),
    "accuracy_m" INTEGER,
    "heading" INTEGER,
    "speed_kmh" INTEGER,
    "located_at" TIMESTAMPTZ(3),
    "received_at" TIMESTAMPTZ(3),
    "refused_points" INTEGER NOT NULL DEFAULT 0,
    "last_refused_at" TIMESTAMPTZ(3),
    "last_refused_why" TEXT,
    "offer_id" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "driver_presence_pkey" PRIMARY KEY ("driver_id")
);

-- CreateTable
CREATE TABLE "driver_location_points" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "driver_id" UUID NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "accuracy_m" INTEGER NOT NULL,
    "heading" INTEGER,
    "speed_kmh" INTEGER,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "driver_location_points_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "booking_offers_booking_id_round_idx" ON "booking_offers"("booking_id", "round");

-- CreateIndex
CREATE INDEX "booking_offers_driver_id_sent_at_idx" ON "booking_offers"("driver_id", "sent_at");

-- CreateIndex
CREATE UNIQUE INDEX "driver_presence_offer_id_key" ON "driver_presence"("offer_id");

-- CreateIndex
CREATE INDEX "driver_presence_location_idx" ON "driver_presence" USING GIST ("location");

-- CreateIndex
CREATE INDEX "driver_presence_online_idx" ON "driver_presence"("online");

-- CreateIndex
CREATE INDEX "driver_location_points_booking_id_recorded_at_idx" ON "driver_location_points"("booking_id", "recorded_at");

-- CreateIndex
CREATE INDEX "bookings_driver_id_status_idx" ON "bookings"("driver_id", "status");

-- CreateIndex
CREATE INDEX "bookings_status_pickup_at_idx" ON "bookings"("status", "pickup_at");

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "driver_profiles"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_assigned_by_id_fkey" FOREIGN KEY ("assigned_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_offers" ADD CONSTRAINT "booking_offers_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_offers" ADD CONSTRAINT "booking_offers_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "driver_profiles"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_offers" ADD CONSTRAINT "booking_offers_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_presence" ADD CONSTRAINT "driver_presence_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "driver_profiles"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_location_points" ADD CONSTRAINT "driver_location_points_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ——— Rules the database keeps (D-051) ———

-- A position is all or nothing, inside the world, and kept only while online.
ALTER TABLE "driver_presence" ADD CONSTRAINT "driver_presence_position_check" CHECK (
  (lat IS NULL) = (lng IS NULL) AND (lat IS NULL) = (location IS NULL)
  AND (lat IS NULL OR (lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180))
  AND (online OR lat IS NULL)
);
ALTER TABLE "driver_presence" ADD CONSTRAINT "driver_presence_online_check" CHECK (
  NOT online OR (online_since IS NOT NULL AND lat IS NOT NULL)
);
ALTER TABLE "driver_presence" ADD CONSTRAINT "driver_presence_numbers_check" CHECK (
  (accuracy_m IS NULL OR accuracy_m >= 0)
  AND (heading IS NULL OR heading BETWEEN 0 AND 359)
  AND (speed_kmh IS NULL OR speed_kmh BETWEEN 0 AND 250)
  AND refused_points >= 0
);
-- An offer to answer only while online.
ALTER TABLE "driver_presence" ADD CONSTRAINT "driver_presence_offer_check" CHECK (
  offer_id IS NULL OR online
);

ALTER TABLE "driver_location_points" ADD CONSTRAINT "driver_location_points_check" CHECK (
  lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180 AND accuracy_m >= 0
  AND (heading IS NULL OR heading BETWEEN 0 AND 359)
  AND (speed_kmh IS NULL OR speed_kmh BETWEEN 0 AND 250)
);

ALTER TABLE "booking_offers" ADD CONSTRAINT "booking_offers_check" CHECK (
  expires_at > sent_at AND distance_m >= 0
  AND ((status = 'pending') = (answered_at IS NULL))
);

-- No driver before a driver takes the load; a driver, truck, time and PIN from then on.
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_driver_check" CHECK (
  (status NOT IN ('requested', 'offered', 'no_driver_found')
    OR (driver_id IS NULL AND vehicle_id IS NULL AND accepted_at IS NULL))
  AND (status NOT IN ('accepted', 'arrived_pickup', 'in_transit', 'arrived_dropoff', 'delivered', 'completed', 'disputed')
    OR (driver_id IS NOT NULL AND vehicle_id IS NOT NULL AND accepted_at IS NOT NULL AND pin_enc IS NOT NULL))
);

-- Searches already running when this migration is applied keep their step 2 window.
UPDATE "bookings" SET "search_ends_at" = "search_started_at" + interval '120 seconds'
  WHERE status IN ('requested', 'offered') AND pickup_at IS NULL;
UPDATE "bookings" SET "search_ends_at" = "pickup_at"
  WHERE status IN ('requested', 'offered') AND pickup_at IS NOT NULL AND pickup_at < now() + interval '30 minutes';
