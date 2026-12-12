-- AlterEnum
ALTER TYPE "NotificationKind" ADD VALUE 'pickup_reminder';

-- AlterTable
ALTER TABLE "notifications" ADD COLUMN     "sms_text" TEXT;
