-- AlterEnum
ALTER TYPE "NotificationKind" ADD VALUE 'new_load';

-- AlterTable
ALTER TABLE "notifications" ADD COLUMN     "expires_at" TIMESTAMPTZ(3);
