-- Complaints and safety (Phase 5 step 4, D-018, D-060): complaints from customers and
-- drivers with their status history, messages, team notes and photos; the categories
-- admins manage; trucks flagged for checking; blocks between customers and drivers; review
-- reports and the moderation history of reviews.


-- CreateEnum
CREATE TYPE "PartyRole" AS ENUM ('customer', 'driver');

-- CreateEnum
CREATE TYPE "ComplaintStatus" AS ENUM ('submitted', 'received', 'under_review', 'awaiting_info', 'escalated', 'resolved', 'rejected', 'closed');

-- CreateEnum
CREATE TYPE "ComplaintSender" AS ENUM ('person', 'about', 'staff');

-- CreateEnum
CREATE TYPE "ComplaintAudience" AS ENUM ('person', 'about', 'both');

-- CreateEnum
CREATE TYPE "ReviewAction" AS ENUM ('held', 'reported', 'shown', 'kept', 'hidden');

-- AlterEnum
ALTER TYPE "NotificationKind" ADD VALUE 'complaint_update';

-- AlterEnum
ALTER TYPE "ReviewState" ADD VALUE 'hidden';

-- CreateTable
CREATE TABLE "complaint_categories" (
    "id" TEXT NOT NULL,
    "role" "PartyRole" NOT NULL,
    "label" TEXT NOT NULL,
    "label_key" TEXT NOT NULL,
    "urgent" BOOLEAN NOT NULL DEFAULT false,
    "hidden" BOOLEAN NOT NULL DEFAULT false,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "complaint_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "complaints" (
    "id" UUID NOT NULL,
    "reference" SERIAL NOT NULL,
    "from_id" UUID NOT NULL,
    "from_role" "PartyRole" NOT NULL,
    "about_id" UUID,
    "about_role" "PartyRole",
    "category_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "booking_id" UUID,
    "status" "ComplaintStatus" NOT NULL DEFAULT 'submitted',
    "urgent" BOOLEAN NOT NULL DEFAULT false,
    "assignee_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "complaints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "complaint_events" (
    "id" UUID NOT NULL,
    "complaint_id" UUID NOT NULL,
    "status" "ComplaintStatus" NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "staff_id" UUID,
    "note" TEXT,
    "to_person" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "complaint_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "complaint_messages" (
    "id" UUID NOT NULL,
    "complaint_id" UUID NOT NULL,
    "sender" "ComplaintSender" NOT NULL,
    "staff_id" UUID,
    "audience" "ComplaintAudience",
    "text" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "complaint_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "complaint_notes" (
    "id" UUID NOT NULL,
    "complaint_id" UUID NOT NULL,
    "staff_id" UUID,
    "text" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "complaint_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "complaint_photos" (
    "id" UUID NOT NULL,
    "complaint_id" UUID NOT NULL,
    "message_id" UUID,
    "phone_id" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "taken_at" TIMESTAMPTZ(3) NOT NULL,
    "storage_key" TEXT,
    "uploaded_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "complaint_photos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vehicle_flags" (
    "id" UUID NOT NULL,
    "vehicle_id" UUID NOT NULL,
    "open" BOOLEAN DEFAULT true,
    "reason" TEXT NOT NULL,
    "complaint_id" UUID,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cleared_at" TIMESTAMPTZ(3),
    "cleared_by_id" UUID,

    CONSTRAINT "vehicle_flags_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_blocks" (
    "id" UUID NOT NULL,
    "blocker_id" UUID NOT NULL,
    "blocker_role" "PartyRole" NOT NULL,
    "blocked_id" UUID NOT NULL,
    "active" BOOLEAN DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lifted_at" TIMESTAMPTZ(3),

    CONSTRAINT "user_blocks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "review_reports" (
    "id" UUID NOT NULL,
    "rating_id" UUID NOT NULL,
    "reporter_id" UUID NOT NULL,
    "reporter_role" "PartyRole" NOT NULL,
    "reason" TEXT NOT NULL,
    "open" BOOLEAN DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "review_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "review_decisions" (
    "id" UUID NOT NULL,
    "rating_id" UUID NOT NULL,
    "action" "ReviewAction" NOT NULL,
    "staff_id" UUID,
    "reason" TEXT,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "review_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "complaint_categories_role_label_key_key" ON "complaint_categories"("role", "label_key");

-- CreateIndex
CREATE UNIQUE INDEX "complaints_reference_key" ON "complaints"("reference");

-- CreateIndex
CREATE INDEX "complaints_from_id_from_role_created_at_idx" ON "complaints"("from_id", "from_role", "created_at");

-- CreateIndex
CREATE INDEX "complaints_about_id_created_at_idx" ON "complaints"("about_id", "created_at");

-- CreateIndex
CREATE INDEX "complaints_status_created_at_idx" ON "complaints"("status", "created_at");

-- CreateIndex
CREATE INDEX "complaints_category_id_created_at_idx" ON "complaints"("category_id", "created_at");

-- CreateIndex
CREATE INDEX "complaint_events_complaint_id_at_idx" ON "complaint_events"("complaint_id", "at");

-- CreateIndex
CREATE INDEX "complaint_messages_complaint_id_at_idx" ON "complaint_messages"("complaint_id", "at");

-- CreateIndex
CREATE INDEX "complaint_notes_complaint_id_at_idx" ON "complaint_notes"("complaint_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "complaint_photos_complaint_id_phone_id_key" ON "complaint_photos"("complaint_id", "phone_id");

-- CreateIndex
CREATE UNIQUE INDEX "vehicle_flags_vehicle_id_open_key" ON "vehicle_flags"("vehicle_id", "open");

-- CreateIndex
CREATE INDEX "user_blocks_blocked_id_idx" ON "user_blocks"("blocked_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_blocks_blocker_id_blocked_id_active_key" ON "user_blocks"("blocker_id", "blocked_id", "active");

-- CreateIndex
CREATE UNIQUE INDEX "review_reports_rating_id_reporter_id_open_key" ON "review_reports"("rating_id", "reporter_id", "open");

-- CreateIndex
CREATE INDEX "review_decisions_rating_id_at_idx" ON "review_decisions"("rating_id", "at");

-- AddForeignKey
ALTER TABLE "complaints" ADD CONSTRAINT "complaints_from_id_fkey" FOREIGN KEY ("from_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaints" ADD CONSTRAINT "complaints_about_id_fkey" FOREIGN KEY ("about_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaints" ADD CONSTRAINT "complaints_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "complaint_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaints" ADD CONSTRAINT "complaints_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaints" ADD CONSTRAINT "complaints_assignee_id_fkey" FOREIGN KEY ("assignee_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaint_events" ADD CONSTRAINT "complaint_events_complaint_id_fkey" FOREIGN KEY ("complaint_id") REFERENCES "complaints"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaint_events" ADD CONSTRAINT "complaint_events_staff_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaint_messages" ADD CONSTRAINT "complaint_messages_complaint_id_fkey" FOREIGN KEY ("complaint_id") REFERENCES "complaints"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaint_messages" ADD CONSTRAINT "complaint_messages_staff_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaint_notes" ADD CONSTRAINT "complaint_notes_complaint_id_fkey" FOREIGN KEY ("complaint_id") REFERENCES "complaints"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaint_notes" ADD CONSTRAINT "complaint_notes_staff_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaint_photos" ADD CONSTRAINT "complaint_photos_complaint_id_fkey" FOREIGN KEY ("complaint_id") REFERENCES "complaints"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaint_photos" ADD CONSTRAINT "complaint_photos_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "complaint_messages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicle_flags" ADD CONSTRAINT "vehicle_flags_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicle_flags" ADD CONSTRAINT "vehicle_flags_complaint_id_fkey" FOREIGN KEY ("complaint_id") REFERENCES "complaints"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicle_flags" ADD CONSTRAINT "vehicle_flags_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicle_flags" ADD CONSTRAINT "vehicle_flags_cleared_by_id_fkey" FOREIGN KEY ("cleared_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_blocks" ADD CONSTRAINT "user_blocks_blocker_id_fkey" FOREIGN KEY ("blocker_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_blocks" ADD CONSTRAINT "user_blocks_blocked_id_fkey" FOREIGN KEY ("blocked_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "review_reports" ADD CONSTRAINT "review_reports_rating_id_fkey" FOREIGN KEY ("rating_id") REFERENCES "ratings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "review_reports" ADD CONSTRAINT "review_reports_reporter_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "review_decisions" ADD CONSTRAINT "review_decisions_rating_id_fkey" FOREIGN KEY ("rating_id") REFERENCES "ratings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "review_decisions" ADD CONSTRAINT "review_decisions_staff_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Complaint numbers start at 1001, also after the test database restarts its counters.
ALTER SEQUENCE "complaints_reference_seq" START WITH 1001 RESTART WITH 1001;

-- The starting categories (Spec §19 C), the same ids as the apps and the admin dashboard.
-- "Something else" is last for each role and cannot be hidden.
INSERT INTO "complaint_categories" ("id", "role", "label", "label_key", "urgent", "sort_order", "updated_at") VALUES
  ('missing-goods', 'customer', 'Missing goods', 'missing goods', true, 10, now()),
  ('cargo-damage', 'customer', 'Damaged goods', 'damaged goods', false, 20, now()),
  ('payment', 'customer', 'Price or payment', 'price or payment', false, 30, now()),
  ('driver-conduct', 'customer', 'Driver conduct', 'driver conduct', false, 40, now()),
  ('unsafe-driving', 'customer', 'Unsafe driving', 'unsafe driving', true, 50, now()),
  ('late-pickup', 'customer', 'Late pickup', 'late pickup', false, 60, now()),
  ('late-delivery', 'customer', 'Late delivery', 'late delivery', false, 70, now()),
  ('wrong-vehicle', 'customer', 'Wrong truck came', 'wrong truck came', false, 80, now()),
  ('harassment', 'customer', 'Harassment or threats', 'harassment or threats', true, 90, now()),
  ('fraud', 'customer', 'Suspected fraud', 'suspected fraud', true, 100, now()),
  ('item-left', 'customer', 'Left something in the truck', 'left something in the truck', false, 110, now()),
  ('other', 'customer', 'Something else', 'something else', false, 100000, now()),
  ('d-wrong-cargo', 'driver', 'Wrong cargo information', 'wrong cargo information', false, 10, now()),
  ('d-prohibited', 'driver', 'Unsafe or prohibited goods', 'unsafe or prohibited goods', true, 20, now()),
  ('d-customer-conduct', 'driver', 'Customer conduct', 'customer conduct', false, 30, now()),
  ('d-harassment', 'driver', 'Harassment or threats', 'harassment or threats', true, 40, now()),
  ('d-wrong-pickup', 'driver', 'Wrong pickup details', 'wrong pickup details', false, 50, now()),
  ('d-customer-unavailable', 'driver', 'Customer not there', 'customer not there', false, 60, now()),
  ('d-payment', 'driver', 'Payment problem', 'payment problem', false, 70, now()),
  ('d-unsafe-loading', 'driver', 'Unsafe loading', 'unsafe loading', true, 80, now()),
  ('d-truck-road', 'driver', 'Truck or road problem', 'truck or road problem', false, 90, now()),
  ('d-other', 'driver', 'Something else', 'something else', false, 100000, now());
