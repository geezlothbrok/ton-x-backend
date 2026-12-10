-- CreateEnum
CREATE TYPE "BookingStatus" AS ENUM ('requested', 'offered', 'accepted', 'arrived_pickup', 'in_transit', 'arrived_dropoff', 'delivered', 'completed', 'cancelled_by_customer', 'cancelled_by_driver', 'no_driver_found', 'disputed');

-- CreateEnum
CREATE TYPE "GoodsKind" AS ENUM ('spare-parts', 'furniture', 'food', 'building', 'vehicle', 'container');

-- CreateEnum
CREATE TYPE "WeightBand" AS ENUM ('under-1t', '1-5t', 'over-5t');

-- CreateEnum
CREATE TYPE "StopKind" AS ENUM ('pickup', 'stop', 'dropoff');

-- CreateEnum
CREATE TYPE "BookingEventKind" AS ENUM ('created', 'search_started', 'no_driver_found', 'rescheduled', 'cancelled');

-- CreateEnum
CREATE TYPE "PromoKind" AS ENUM ('cedis', 'percent');

-- CreateEnum
CREATE TYPE "PromoScope" AS ENUM ('all', 'light', 'cargo', 'towing', 'container');

-- CreateTable
CREATE TABLE "bookings" (
    "id" UUID NOT NULL,
    "number" SERIAL NOT NULL,
    "customer_id" UUID NOT NULL,
    "truck_type_id" UUID NOT NULL,
    "status" "BookingStatus" NOT NULL DEFAULT 'requested',
    "pickup_at" TIMESTAMPTZ(3),
    "search_started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "goods_kind" "GoodsKind" NOT NULL,
    "weight" "WeightBand" NOT NULL,
    "helpers" INTEGER NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "distance_m" INTEGER NOT NULL,
    "duration_s" INTEGER NOT NULL,
    "estimate" BOOLEAN NOT NULL,
    "base_fare_p" INTEGER NOT NULL,
    "distance_fare_p" INTEGER NOT NULL,
    "helpers_fare_p" INTEGER NOT NULL,
    "subtotal_p" INTEGER NOT NULL,
    "discount_p" INTEGER NOT NULL DEFAULT 0,
    "total_p" INTEGER NOT NULL,
    "fee_basis_points" INTEGER NOT NULL,
    "promo_id" UUID,
    "idempotency_key" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "cancelled_at" TIMESTAMPTZ(3),
    "cancel_reason" TEXT,
    "cancel_text" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "bookings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_stops" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "kind" "StopKind" NOT NULL,
    "title" TEXT NOT NULL,
    "subtitle" TEXT NOT NULL,
    "area" TEXT,
    "note" TEXT NOT NULL DEFAULT '',
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "booking_stops_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_events" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "kind" "BookingEventKind" NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actor_type" "ActorType" NOT NULL,
    "actor_id" UUID,
    "data" JSONB,

    CONSTRAINT "booking_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "promos" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "kind" "PromoKind" NOT NULL,
    "amount" INTEGER NOT NULL,
    "works_on" "PromoScope" NOT NULL,
    "first_trip_only" BOOLEAN NOT NULL DEFAULT false,
    "max_uses" INTEGER NOT NULL,
    "last_day" DATE NOT NULL,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stopped_at" TIMESTAMPTZ(3),
    "stopped_by_id" UUID,
    "stop_reason" TEXT,

    CONSTRAINT "promos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "promo_redemptions" (
    "id" UUID NOT NULL,
    "promo_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "discount_p" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "promo_redemptions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "bookings_number_key" ON "bookings"("number");

-- CreateIndex
CREATE INDEX "bookings_customer_id_created_at_idx" ON "bookings"("customer_id", "created_at");

-- CreateIndex
CREATE INDEX "bookings_status_created_at_idx" ON "bookings"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "bookings_customer_id_idempotency_key_key" ON "bookings"("customer_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "booking_stops_booking_id_seq_key" ON "booking_stops"("booking_id", "seq");

-- CreateIndex
CREATE INDEX "booking_events_booking_id_at_idx" ON "booking_events"("booking_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "promos_code_key" ON "promos"("code");

-- CreateIndex
CREATE UNIQUE INDEX "promo_redemptions_booking_id_key" ON "promo_redemptions"("booking_id");

-- CreateIndex
CREATE UNIQUE INDEX "promo_redemptions_promo_id_customer_id_key" ON "promo_redemptions"("promo_id", "customer_id");

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_truck_type_id_fkey" FOREIGN KEY ("truck_type_id") REFERENCES "truck_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_promo_id_fkey" FOREIGN KEY ("promo_id") REFERENCES "promos"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_stops" ADD CONSTRAINT "booking_stops_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_events" ADD CONSTRAINT "booking_events_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "promos" ADD CONSTRAINT "promos_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "promos" ADD CONSTRAINT "promos_stopped_by_id_fkey" FOREIGN KEY ("stopped_by_id") REFERENCES "staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "promo_redemptions" ADD CONSTRAINT "promo_redemptions_promo_id_fkey" FOREIGN KEY ("promo_id") REFERENCES "promos"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "promo_redemptions" ADD CONSTRAINT "promo_redemptions_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "promo_redemptions" ADD CONSTRAINT "promo_redemptions_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ——— Rules the database keeps, whatever the code does (D-050) ———

-- Trip numbers start after the ones used in the designs and mocks (TX-20418 …).
ALTER SEQUENCE "bookings_number_seq" RESTART WITH 20501;

ALTER TABLE "bookings"
  ADD CONSTRAINT "bookings_helpers_range" CHECK ("helpers" BETWEEN 0 AND 4),
  ADD CONSTRAINT "bookings_note_length" CHECK (char_length("note") <= 300),
  ADD CONSTRAINT "bookings_route_positive" CHECK ("distance_m" > 0 AND "duration_s" > 0),
  ADD CONSTRAINT "bookings_money_not_negative" CHECK (
    "base_fare_p" >= 0 AND "distance_fare_p" >= 0 AND "helpers_fare_p" >= 0
    AND "subtotal_p" > 0 AND "discount_p" >= 0 AND "discount_p" <= "subtotal_p"),
  ADD CONSTRAINT "bookings_total_after_discount" CHECK ("total_p" = "subtotal_p" - "discount_p"),
  ADD CONSTRAINT "bookings_discount_has_promo" CHECK ("discount_p" = 0 OR "promo_id" IS NOT NULL),
  ADD CONSTRAINT "bookings_fee_range" CHECK ("fee_basis_points" BETWEEN 0 AND 3000),
  ADD CONSTRAINT "bookings_idempotency_key_format" CHECK ("idempotency_key" ~ '^[A-Za-z0-9_-]{8,64}$'),
  ADD CONSTRAINT "bookings_cancelled_when" CHECK (
    ("status" IN ('cancelled_by_customer', 'cancelled_by_driver')) = ("cancelled_at" IS NOT NULL)),
  ADD CONSTRAINT "bookings_cancel_text_length" CHECK (char_length("cancel_text") <= 300);

ALTER TABLE "booking_stops"
  ADD CONSTRAINT "booking_stops_in_ghana" CHECK (
    "lat" BETWEEN 4.5 AND 11.3 AND "lng" BETWEEN -3.4 AND 1.3),
  ADD CONSTRAINT "booking_stops_order" CHECK (
    ("kind" = 'pickup') = ("seq" = 0) AND "seq" BETWEEN 0 AND 4),
  ADD CONSTRAINT "booking_stops_note_length" CHECK (char_length("note") <= 200);

ALTER TABLE "promos"
  ADD CONSTRAINT "promos_code_format" CHECK ("code" ~ '^[A-Z0-9]{4,12}$'),
  ADD CONSTRAINT "promos_amount_range" CHECK (
    "amount" >= 1 AND "amount" <= CASE "kind" WHEN 'cedis' THEN 200 ELSE 50 END),
  ADD CONSTRAINT "promos_max_uses_range" CHECK ("max_uses" BETWEEN 1 AND 100000),
  ADD CONSTRAINT "promos_stopped_with_reason" CHECK (
    ("stopped_at" IS NULL) = ("stopped_by_id" IS NULL)
    AND ("stopped_at" IS NULL) = ("stop_reason" IS NULL));

ALTER TABLE "promo_redemptions"
  ADD CONSTRAINT "promo_redemptions_discount_positive" CHECK ("discount_p" > 0);

-- Booking history is append-only for the app's database user, like the audit log.
CREATE FUNCTION booking_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'booking_events cannot be changed';
END $$;
CREATE TRIGGER booking_events_no_update BEFORE UPDATE ON "booking_events"
  FOR EACH ROW EXECUTE FUNCTION booking_events_append_only();
