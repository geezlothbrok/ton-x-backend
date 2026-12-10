-- CreateEnum
CREATE TYPE "TruckCategory" AS ENUM ('light', 'cargo', 'towing', 'container');

-- CreateEnum
CREATE TYPE "VehicleOwner" AS ENUM ('driver', 'other');

-- CreateEnum
CREATE TYPE "CargoType" AS ENUM ('general', 'building', 'food', 'cold', 'livestock', 'vehicles', 'containers');

-- CreateEnum
CREATE TYPE "JourneyType" AS ENUM ('local', 'intercity', 'interregional', 'overnight', 'multiday');

-- CreateEnum
CREATE TYPE "DriverFileKind" AS ENUM ('ghana-card-front', 'ghana-card-back', 'licence', 'roadworthy', 'insurance', 'registration', 'selfie', 'truck-front', 'truck-side', 'truck-back');

-- CreateEnum
CREATE TYPE "PaperKind" AS ENUM ('ghana-card', 'selfie', 'licence', 'roadworthy', 'insurance', 'registration');

-- CreateEnum
CREATE TYPE "PaperVerdict" AS ENUM ('unchecked', 'ok', 'redo');

-- CreateEnum
CREATE TYPE "SendBackReason" AS ENUM ('photo', 'expired', 'name', 'truck');

-- DropIndex
DROP INDEX "driver_profiles_approval_idx";

-- AlterTable
ALTER TABLE "driver_profiles" ADD COLUMN     "date_of_birth" DATE,
ADD COLUMN     "sent_back_at" TIMESTAMPTZ(3),
ADD COLUMN     "sent_back_by_id" UUID,
ADD COLUMN     "sent_back_message" TEXT,
ADD COLUMN     "sent_back_reason" "SendBackReason",
ADD COLUMN     "submitted_at" TIMESTAMPTZ(3),
ADD COLUMN     "vehicle_id" UUID;

-- CreateTable
CREATE TABLE "truck_types" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "name_key" TEXT NOT NULL,
    "category" "TruckCategory" NOT NULL,
    "can_carry" TEXT NOT NULL,
    "good_for" TEXT NOT NULL,
    "licence_class" TEXT NOT NULL DEFAULT '',
    "art" TEXT,
    "max_kg" INTEGER,
    "hidden" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "truck_types_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vehicles" (
    "id" UUID NOT NULL,
    "truck_type_id" UUID NOT NULL,
    "plate" TEXT NOT NULL,
    "active_plate" TEXT,
    "year" INTEGER NOT NULL,
    "colour" TEXT NOT NULL,
    "max_load_kg" INTEGER NOT NULL,
    "owner" "VehicleOwner" NOT NULL,
    "owner_name" TEXT,
    "owner_phone" TEXT,
    "max_distance_km" INTEGER,
    "cargo_types" "CargoType"[],
    "restrictions" TEXT NOT NULL DEFAULT '',
    "capabilities_verified_at" TIMESTAMPTZ(3),
    "capabilities_verified_by_id" UUID,
    "retired_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "vehicles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "driver_journey_prefs" (
    "user_id" UUID NOT NULL,
    "max_distance_km" INTEGER,
    "max_hours" INTEGER NOT NULL,
    "journey_types" "JourneyType"[],
    "regions" TEXT[],
    "routes" TEXT NOT NULL DEFAULT '',
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "driver_journey_prefs_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "driver_files" (
    "id" UUID NOT NULL,
    "driver_id" UUID NOT NULL,
    "kind" "DriverFileKind" NOT NULL,
    "vehicle_id" UUID,
    "storage_key" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "driver_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "driver_papers" (
    "driver_id" UUID NOT NULL,
    "paper" "PaperKind" NOT NULL,
    "vehicle_id" UUID,
    "verdict" "PaperVerdict" NOT NULL DEFAULT 'unchecked',
    "ends_on" DATE,
    "checked_at" TIMESTAMPTZ(3),
    "checked_by_id" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "driver_papers_pkey" PRIMARY KEY ("driver_id","paper")
);

-- CreateIndex
CREATE UNIQUE INDEX "truck_types_name_key_key" ON "truck_types"("name_key");

-- CreateIndex
CREATE UNIQUE INDEX "vehicles_active_plate_key" ON "vehicles"("active_plate");

-- CreateIndex
CREATE INDEX "vehicles_truck_type_id_idx" ON "vehicles"("truck_type_id");

-- CreateIndex
CREATE UNIQUE INDEX "driver_files_storage_key_key" ON "driver_files"("storage_key");

-- CreateIndex
CREATE UNIQUE INDEX "driver_files_driver_id_kind_key" ON "driver_files"("driver_id", "kind");

-- CreateIndex
CREATE INDEX "driver_papers_ends_on_idx" ON "driver_papers"("ends_on");

-- CreateIndex
CREATE UNIQUE INDEX "driver_profiles_vehicle_id_key" ON "driver_profiles"("vehicle_id");

-- CreateIndex
CREATE INDEX "driver_profiles_approval_submitted_at_idx" ON "driver_profiles"("approval", "submitted_at");

-- AddForeignKey
ALTER TABLE "driver_profiles" ADD CONSTRAINT "driver_profiles_sent_back_by_id_fkey" FOREIGN KEY ("sent_back_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_profiles" ADD CONSTRAINT "driver_profiles_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_truck_type_id_fkey" FOREIGN KEY ("truck_type_id") REFERENCES "truck_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_capabilities_verified_by_id_fkey" FOREIGN KEY ("capabilities_verified_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_journey_prefs" ADD CONSTRAINT "driver_journey_prefs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "driver_profiles"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_files" ADD CONSTRAINT "driver_files_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "driver_profiles"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_files" ADD CONSTRAINT "driver_files_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_papers" ADD CONSTRAINT "driver_papers_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "driver_profiles"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_papers" ADD CONSTRAINT "driver_papers_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_papers" ADD CONSTRAINT "driver_papers_checked_by_id_fkey" FOREIGN KEY ("checked_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ——— Written by hand (Prisma does not manage CHECK constraints or data) ———

-- A truck type's lookup key is always its trimmed, lower-case name.
ALTER TABLE "truck_types"
  ADD CONSTRAINT "truck_types_name_key_check" CHECK ("name_key" = lower(btrim("name")) AND "name_key" <> ''),
  ADD CONSTRAINT "truck_types_max_kg_check" CHECK ("max_kg" IS NULL OR "max_kg" > 0);

ALTER TABLE "vehicles"
  ADD CONSTRAINT "vehicles_year_check" CHECK ("year" BETWEEN 1970 AND 2100),
  ADD CONSTRAINT "vehicles_max_load_check" CHECK ("max_load_kg" BETWEEN 1 AND 60000),
  ADD CONSTRAINT "vehicles_max_distance_check" CHECK ("max_distance_km" IS NULL OR "max_distance_km" IN (50, 100, 300, 600)),
  -- Someone else's truck needs the owner's name and phone.
  ADD CONSTRAINT "vehicles_owner_check" CHECK ("owner" = 'driver' OR ("owner_name" IS NOT NULL AND "owner_phone" IS NOT NULL)),
  -- In use (with its plate held) exactly when not retired.
  ADD CONSTRAINT "vehicles_active_plate_check" CHECK (("active_plate" IS NULL) = ("retired_at" IS NOT NULL));

ALTER TABLE "driver_journey_prefs"
  ADD CONSTRAINT "driver_journey_prefs_max_hours_check" CHECK ("max_hours" IN (4, 8, 24, 72)),
  ADD CONSTRAINT "driver_journey_prefs_max_distance_check" CHECK ("max_distance_km" IS NULL OR "max_distance_km" IN (50, 100, 300, 600));

-- Photos only: JPEG or PNG, up to 10 MB, with their SHA-256.
ALTER TABLE "driver_files"
  ADD CONSTRAINT "driver_files_type_check" CHECK ("content_type" IN ('image/jpeg', 'image/png')),
  ADD CONSTRAINT "driver_files_size_check" CHECK ("size_bytes" BETWEEN 1 AND 10485760),
  ADD CONSTRAINT "driver_files_sha256_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$');

-- Only the licence, roadworthy and insurance have an end date.
ALTER TABLE "driver_papers"
  ADD CONSTRAINT "driver_papers_ends_on_check" CHECK ("ends_on" IS NULL OR "paper" IN ('licence', 'roadworthy', 'insurance'));

-- A driver past "Send for approval" has the date sent and was 18 or older on it.
ALTER TABLE "driver_profiles"
  ADD CONSTRAINT "driver_profiles_submitted_check" CHECK ("approval" = 'registering' OR "submitted_at" IS NOT NULL),
  ADD CONSTRAINT "driver_profiles_age_check" CHECK ("date_of_birth" IS NULL OR "submitted_at" IS NULL OR "date_of_birth" <= ("submitted_at" AT TIME ZONE 'Africa/Accra')::date - INTERVAL '18 years'),
  ADD CONSTRAINT "driver_profiles_sent_back_check" CHECK ("sent_back_at" IS NULL OR ("sent_back_reason" IS NOT NULL AND "sent_back_message" IS NOT NULL));

-- The truck types from the designs (DVehicleType, ATrucks), in the designed order. Wording
-- for "can carry" and "good for" is a starting point the admin can change.
INSERT INTO "truck_types" ("id", "name", "name_key", "category", "can_carry", "good_for", "art", "max_kg", "hidden", "sort_order", "updated_at") VALUES
  (gen_random_uuid(), 'Abossey Okai Macho', 'abossey okai macho', 'light', 'Up to 1.5 tonnes', 'Spare parts, market goods', 'light-abossey-okai-macho', 1500, false, 1, now()),
  (gen_random_uuid(), 'Mini truck', 'mini truck', 'light', 'Up to 800 kg', 'Small moves, shop deliveries', 'light-mini-truck', 800, false, 2, now()),
  (gen_random_uuid(), 'Kia Bongo', 'kia bongo', 'light', 'Up to 1.2 tonnes', 'Home moves, furniture', 'light-kia-bongo', 1200, false, 3, now()),
  (gen_random_uuid(), 'Kia Mighty', 'kia mighty', 'light', 'Up to 3.5 tonnes', 'Bags of rice, cement, bigger moves', 'light-kia-mighty', 3500, false, 4, now()),
  (gen_random_uuid(), 'Rhino', 'rhino', 'cargo', 'Up to 10 tonnes', 'Building materials, roofing sheets', 'cargo-rhino', 10000, false, 5, now()),
  (gen_random_uuid(), 'Covered truck', 'covered truck', 'cargo', 'Up to 8 tonnes', 'Goods that must stay dry', 'cargo-covered-truck', 8000, false, 6, now()),
  (gen_random_uuid(), 'Freezer truck', 'freezer truck', 'cargo', 'Up to 5 tonnes, chilled', 'Fish, meat, frozen food', 'cargo-freezer-truck', 5000, false, 7, now()),
  (gen_random_uuid(), 'Food and livestock truck', 'food and livestock truck', 'cargo', 'Up to 7 tonnes', 'Yams, plantain, goats and sheep', 'cargo-food-livestock-truck', 7000, false, 8, now()),
  (gen_random_uuid(), 'Tipper truck', 'tipper truck', 'cargo', 'Up to 15 cubic metres', 'Sand, gravel, stones', 'cargo-tipper-truck', NULL, false, 9, now()),
  (gen_random_uuid(), 'Flatbed tow truck', 'flatbed tow truck', 'towing', 'Cars and SUVs', 'Broken-down or new cars', 'towing-flatbed-tow-truck', NULL, false, 10, now()),
  (gen_random_uuid(), 'Hook tow truck', 'hook tow truck', 'towing', 'Cars and small vans', 'Short tows in town', 'towing-hook-tow-truck', NULL, false, 11, now()),
  (gen_random_uuid(), 'Low bed', 'low bed', 'towing', 'Up to 40 tonnes', 'Excavators, generators, heavy machines', 'towing-low-bed', 40000, false, 12, now()),
  (gen_random_uuid(), '20ft container truck', '20ft container truck', 'container', 'One 20ft container', 'Port and warehouse runs', 'container-container-20ft', NULL, false, 13, now()),
  (gen_random_uuid(), '40ft container truck', '40ft container truck', 'container', 'One 40ft or two 20ft', 'Port runs, long distance', 'container-container-40ft', NULL, false, 14, now()),
  (gen_random_uuid(), 'Flat body trailer', 'flat body trailer', 'container', 'Up to 30 tonnes', 'Steel, timber, long loads', 'container-flat-body-trailer', 30000, false, 15, now());
