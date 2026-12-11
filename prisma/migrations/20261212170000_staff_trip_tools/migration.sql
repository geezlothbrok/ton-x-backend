-- Staff trip tools and the public tracking link (D-053 follow-ups).

-- Staff close a delivered trip the customer did not pay for (DISPUTED).
ALTER TYPE "BookingEventKind" ADD VALUE 'closed_unpaid';

-- Staff cancelled a trip; staff closed the driver's delivered trip.
ALTER TYPE "NotificationKind" ADD VALUE 'trip_cancelled';
ALTER TYPE "NotificationKind" ADD VALUE 'trip_closed';

-- The receiver's tracking link (CShare).
CREATE TABLE "trip_tracking_links" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "token_enc" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "trip_tracking_links_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "trip_tracking_links_token_hash_key" ON "trip_tracking_links"("token_hash");
CREATE INDEX "trip_tracking_links_booking_id_idx" ON "trip_tracking_links"("booking_id");

ALTER TABLE "trip_tracking_links" ADD CONSTRAINT "trip_tracking_links_booking_id_fkey"
  FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One live link per trip: sharing again gives the same link until it is stopped.
CREATE UNIQUE INDEX "trip_tracking_links_one_live" ON "trip_tracking_links"("booking_id")
  WHERE "revoked_at" IS NULL;
ALTER TABLE "trip_tracking_links" ADD CONSTRAINT "trip_tracking_links_revoked_after"
  CHECK ("revoked_at" IS NULL OR "revoked_at" >= "created_at");
