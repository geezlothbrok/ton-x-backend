-- CreateEnum
CREATE TYPE "OccasionCategory" AS ENUM ('national_holiday', 'religious', 'traditional_festival', 'international', 'marketing', 'tonx_event');

-- CreateEnum
CREATE TYPE "DateRuleKind" AS ENUM ('fixed', 'easter', 'nth_weekday', 'islamic', 'months', 'announced');

-- CreateEnum
CREATE TYPE "CampaignStatus" AS ENUM ('draft', 'awaiting_approval', 'scheduled', 'sending', 'paused', 'done', 'cancelled');

-- CreateEnum
CREATE TYPE "CampaignAudience" AS ENUM ('all_customers', 'all_drivers', 'drivers_online', 'selected_customers', 'selected_drivers', 'customers_with_trips', 'customers_lapsed');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "NotificationKind" ADD VALUE 'campaign';
ALTER TYPE "NotificationKind" ADD VALUE 'birthday';

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "pickup_region" TEXT;

-- AlterTable
ALTER TABLE "customer_profiles" ADD COLUMN     "birthday_greetings" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "date_of_birth" DATE;

-- AlterTable
ALTER TABLE "driver_profiles" ADD COLUMN     "birthday_greetings" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "notifications" ADD COLUMN     "campaign_id" UUID;

-- AlterTable
ALTER TABLE "promos" ADD COLUMN     "budget_cedis" INTEGER,
ADD COLUMN     "for_birthdays" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "for_campaign_id" UUID,
ADD COLUMN     "min_fare_cedis" INTEGER;

-- CreateTable
CREATE TABLE "occasions" (
    "id" UUID NOT NULL,
    "key" TEXT,
    "name" TEXT NOT NULL,
    "category" "OccasionCategory" NOT NULL,
    "public_holiday" BOOLEAN NOT NULL DEFAULT false,
    "community" TEXT NOT NULL DEFAULT '',
    "region" TEXT NOT NULL DEFAULT '',
    "source" TEXT NOT NULL DEFAULT '',
    "notes" TEXT NOT NULL DEFAULT '',
    "rule_kind" "DateRuleKind" NOT NULL,
    "rule_month" INTEGER,
    "rule_day" INTEGER,
    "rule_offset_days" INTEGER,
    "rule_weekday" INTEGER,
    "rule_nth" INTEGER,
    "rule_islamic_month" INTEGER,
    "rule_end_month" INTEGER,
    "rule_length_days" INTEGER NOT NULL DEFAULT 1,
    "rule_usual" BOOLEAN NOT NULL DEFAULT false,
    "archived_at" TIMESTAMPTZ(3),
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "occasions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "occasion_dates" (
    "id" UUID NOT NULL,
    "occasion_id" UUID NOT NULL,
    "year" INTEGER NOT NULL,
    "starts_on" DATE NOT NULL,
    "ends_on" DATE NOT NULL,
    "observed_on" DATE,
    "note" TEXT NOT NULL DEFAULT '',
    "confirmed_by_id" UUID,
    "confirmed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "occasion_dates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaigns" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "occasion_id" UUID,
    "occasion_on" DATE,
    "audience" "CampaignAudience" NOT NULL,
    "lapsed_days" INTEGER,
    "regions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "truck_categories" "TruckCategory"[] DEFAULT ARRAY[]::"TruckCategory"[],
    "channel" "MessageChannel" NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "promo_id" UUID,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3),
    "status" "CampaignStatus" NOT NULL DEFAULT 'draft',
    "eligible_count" INTEGER NOT NULL DEFAULT 0,
    "counted_at" TIMESTAMPTZ(3),
    "approval_reasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "submitted_by_id" UUID,
    "submitted_at" TIMESTAMPTZ(3),
    "approved_by_id" UUID,
    "approved_at" TIMESTAMPTZ(3),
    "sent_back_reason" TEXT,
    "cursor_user_id" UUID,
    "launched_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "end_reason" TEXT,
    "paused_at" TIMESTAMPTZ(3),
    "cancelled_at" TIMESTAMPTZ(3),
    "cancel_reason" TEXT,
    "created_by_id" UUID NOT NULL,
    "updated_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_picks" (
    "campaign_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,

    CONSTRAINT "campaign_picks_pkey" PRIMARY KEY ("campaign_id","user_id")
);

-- CreateTable
CREATE TABLE "birthday_greetings" (
    "app" "AppKind" NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "promo_id" UUID,
    "updated_by_id" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "birthday_greetings_pkey" PRIMARY KEY ("app")
);

-- CreateIndex
CREATE UNIQUE INDEX "occasions_key_key" ON "occasions"("key");

-- CreateIndex
CREATE INDEX "occasions_category_idx" ON "occasions"("category");

-- CreateIndex
CREATE INDEX "occasion_dates_occasion_id_year_idx" ON "occasion_dates"("occasion_id", "year");

-- CreateIndex
CREATE INDEX "occasion_dates_starts_on_idx" ON "occasion_dates"("starts_on");

-- CreateIndex
CREATE UNIQUE INDEX "occasion_dates_occasion_id_starts_on_key" ON "occasion_dates"("occasion_id", "starts_on");

-- CreateIndex
CREATE INDEX "campaigns_status_starts_at_idx" ON "campaigns"("status", "starts_at");

-- CreateIndex
CREATE INDEX "campaigns_created_at_idx" ON "campaigns"("created_at");

-- CreateIndex
CREATE INDEX "bookings_pickup_region_idx" ON "bookings"("pickup_region");

-- CreateIndex
CREATE INDEX "bookings_created_at_idx" ON "bookings"("created_at");

-- CreateIndex
CREATE INDEX "notifications_campaign_id_idx" ON "notifications"("campaign_id");

-- AddForeignKey
ALTER TABLE "promos" ADD CONSTRAINT "promos_for_campaign_id_fkey" FOREIGN KEY ("for_campaign_id") REFERENCES "campaigns"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "campaigns"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "occasions" ADD CONSTRAINT "occasions_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "occasion_dates" ADD CONSTRAINT "occasion_dates_occasion_id_fkey" FOREIGN KEY ("occasion_id") REFERENCES "occasions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "occasion_dates" ADD CONSTRAINT "occasion_dates_confirmed_by_id_fkey" FOREIGN KEY ("confirmed_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_occasion_id_fkey" FOREIGN KEY ("occasion_id") REFERENCES "occasions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_promo_id_fkey" FOREIGN KEY ("promo_id") REFERENCES "promos"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_approved_by_id_fkey" FOREIGN KEY ("approved_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_picks" ADD CONSTRAINT "campaign_picks_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_picks" ADD CONSTRAINT "campaign_picks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "birthday_greetings" ADD CONSTRAINT "birthday_greetings_promo_id_fkey" FOREIGN KEY ("promo_id") REFERENCES "promos"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "birthday_greetings" ADD CONSTRAINT "birthday_greetings_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ——— Checks (D-062) ———
ALTER TABLE "occasion_dates" ADD CONSTRAINT "occasion_dates_order_check" CHECK ("ends_on" >= "starts_on");
ALTER TABLE "occasions" ADD CONSTRAINT "occasions_length_check" CHECK ("rule_length_days" BETWEEN 1 AND 45);
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_window_check" CHECK ("ends_at" IS NULL OR "ends_at" > "starts_at");
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_lapsed_days_check" CHECK ("lapsed_days" IS NULL OR "lapsed_days" BETWEEN 7 AND 730);
ALTER TABLE "promos" ADD CONSTRAINT "promos_min_fare_check" CHECK ("min_fare_cedis" IS NULL OR "min_fare_cedis" >= 1);
ALTER TABLE "promos" ADD CONSTRAINT "promos_budget_check" CHECK ("budget_cedis" IS NULL OR "budget_cedis" >= 1);

-- ——— Pickup regions for bookings made before this (nearest regional capital; same rule as
-- src/campaigns/campaign.rules.ts regionOf) ———
UPDATE "bookings" b
SET "pickup_region" = (
  SELECT c.region
  FROM (VALUES
    ('Greater Accra', 5.6037, -0.187), ('Ashanti', 6.6885, -1.6244), ('Central', 5.1053, -1.2466),
    ('Eastern', 6.0941, -0.2591), ('Western', 4.934, -1.7137), ('Western North', 6.2069, -2.4894),
    ('Volta', 6.6008, 0.4713), ('Oti', 8.0667, 0.1833), ('Bono', 7.3349, -2.3123),
    ('Bono East', 7.5862, -1.9381), ('Ahafo', 6.8036, -2.5172), ('Northern', 9.4008, -0.8393),
    ('Savannah', 9.0833, -1.8167), ('North East', 10.5275, -0.3675), ('Upper East', 10.7856, -0.8514),
    ('Upper West', 10.0601, -2.5099)
  ) AS c(region, lat, lng)
  ORDER BY power(c.lat - s.lat, 2) + power((c.lng - s.lng) * cos(radians(s.lat)), 2)
  LIMIT 1
)
FROM "booking_stops" s
WHERE s.booking_id = b.id AND s.seq = 0 AND b.pickup_region IS NULL;
