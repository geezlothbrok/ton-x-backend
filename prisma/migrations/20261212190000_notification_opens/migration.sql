-- Campaign opens (D-075): the apps report when a person taps a campaign's app alert, and
-- the first tap is kept on the notification. Campaign results count these; nothing is
-- estimated. The live trigger stays on INSERT only, so an open is not live news.

-- AlterTable
ALTER TABLE "notifications" ADD COLUMN "opened_at" TIMESTAMPTZ(3);
