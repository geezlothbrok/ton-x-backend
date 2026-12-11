-- D-084: read and unread notifications (the bell counts the unread ones).
ALTER TABLE "notifications" ADD COLUMN "read_at" TIMESTAMPTZ(3);
