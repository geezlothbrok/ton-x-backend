-- CreateEnum
CREATE TYPE "PlaceKind" AS ENUM ('home', 'work', 'shop', 'saved');

-- CreateTable
CREATE TABLE "customer_places" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "kind" "PlaceKind" NOT NULL,
    "title" TEXT NOT NULL,
    "subtitle" TEXT NOT NULL,
    "area" TEXT,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "customer_places_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "customer_places_customer_id_idx" ON "customer_places"("customer_id");

-- AddForeignKey
ALTER TABLE "customer_places" ADD CONSTRAINT "customer_places_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customer_profiles"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Hand-written: coordinates must be real places on Earth.
ALTER TABLE "customer_places"
  ADD CONSTRAINT "customer_places_lat_range" CHECK ("lat" BETWEEN -90 AND 90),
  ADD CONSTRAINT "customer_places_lng_range" CHECK ("lng" BETWEEN -180 AND 180);
