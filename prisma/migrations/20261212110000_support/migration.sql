-- Support chat (Phase 5, D-038): the general questions customers and drivers send from
-- Help → Support chat, one request per person per app, with the messages from the person
-- and from staff; and the notification that tells the person staff replied.

-- CreateEnum
CREATE TYPE "SupportStatus" AS ENUM ('open', 'waiting', 'closed');

-- CreateEnum
CREATE TYPE "SupportSender" AS ENUM ('person', 'staff');

-- AlterEnum
ALTER TYPE "NotificationKind" ADD VALUE 'support_reply';

-- CreateTable
CREATE TABLE "support_requests" (
    "id" UUID NOT NULL,
    "reference" SERIAL NOT NULL,
    "user_id" UUID NOT NULL,
    "role" "PartyRole" NOT NULL,
    "status" "SupportStatus" NOT NULL DEFAULT 'open',
    "urgent" BOOLEAN NOT NULL DEFAULT false,
    "about" TEXT NOT NULL,
    "booking_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMPTZ(3),
    "closed_by_id" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "support_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "support_messages" (
    "id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "sender" "SupportSender" NOT NULL,
    "staff_id" UUID,
    "text" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "support_requests_reference_key" ON "support_requests"("reference");

-- CreateIndex
CREATE INDEX "support_requests_status_last_at_idx" ON "support_requests"("status", "last_at");

-- CreateIndex
CREATE INDEX "support_requests_role_status_last_at_idx" ON "support_requests"("role", "status", "last_at");

-- CreateIndex
CREATE UNIQUE INDEX "support_requests_user_id_role_key" ON "support_requests"("user_id", "role");

-- CreateIndex
CREATE INDEX "support_messages_request_id_at_idx" ON "support_messages"("request_id", "at");

-- AddForeignKey
ALTER TABLE "support_requests" ADD CONSTRAINT "support_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_requests" ADD CONSTRAINT "support_requests_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_requests" ADD CONSTRAINT "support_requests_closed_by_id_fkey" FOREIGN KEY ("closed_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "support_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_staff_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Request numbers start at 2001 so they are not mistaken for complaint numbers (1001 on).
ALTER SEQUENCE "support_requests_reference_seq" START WITH 2001 RESTART WITH 2001;
