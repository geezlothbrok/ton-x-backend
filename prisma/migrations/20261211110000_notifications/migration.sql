-- Notifications (Phase 5 step 2, D-056): the in-app list and outbox, the delivery log,
-- push tokens tied to sessions, and staff messages.

-- CreateEnum
CREATE TYPE "NotificationKind" AS ENUM ('trip_accepted', 'trip_delivered', 'fee_reminder', 'fee_received', 'staff_message');

-- CreateEnum
CREATE TYPE "NotificationTopic" AS ENUM ('essential', 'trip', 'general', 'promotions');

-- CreateEnum
CREATE TYPE "DeliveryChannel" AS ENUM ('push', 'sms');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('queued', 'sending', 'sent', 'failed', 'skipped');

-- CreateEnum
CREATE TYPE "PushPlatform" AS ENUM ('ios', 'android');

-- CreateEnum
CREATE TYPE "MessageAudience" AS ENUM ('drivers_online', 'all_drivers', 'all_customers', 'one');

-- CreateEnum
CREATE TYPE "MessageChannel" AS ENUM ('app', 'sms', 'both');

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "app" "AppKind" NOT NULL,
    "kind" "NotificationKind" NOT NULL,
    "topic" "NotificationTopic" NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "icon" TEXT NOT NULL,
    "link" JSONB,
    "dedupe_key" TEXT,
    "message_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_deliveries" (
    "id" UUID NOT NULL,
    "notification_id" UUID NOT NULL,
    "channel" "DeliveryChannel" NOT NULL,
    "status" "DeliveryStatus" NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_until" TIMESTAMPTZ(3),
    "sent_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "push_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "app" "AppKind" NOT NULL,
    "session_id" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "platform" "PushPlatform" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "push_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_messages" (
    "id" UUID NOT NULL,
    "audience" "MessageAudience" NOT NULL,
    "to_user_id" UUID,
    "label" TEXT NOT NULL,
    "channel" "MessageChannel" NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "sent_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "notifications_user_id_app_created_at_idx" ON "notifications"("user_id", "app", "created_at");

-- CreateIndex
CREATE INDEX "notifications_message_id_idx" ON "notifications"("message_id");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_user_id_app_dedupe_key_key" ON "notifications"("user_id", "app", "dedupe_key");

-- CreateIndex
CREATE INDEX "notification_deliveries_status_next_attempt_at_idx" ON "notification_deliveries"("status", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "notification_deliveries_notification_id_channel_key" ON "notification_deliveries"("notification_id", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "push_tokens_token_key" ON "push_tokens"("token");

-- CreateIndex
CREATE INDEX "push_tokens_user_id_app_idx" ON "push_tokens"("user_id", "app");

-- CreateIndex
CREATE INDEX "push_tokens_session_id_idx" ON "push_tokens"("session_id");

-- CreateIndex
CREATE INDEX "staff_messages_created_at_idx" ON "staff_messages"("created_at");

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "staff_messages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_notification_id_fkey" FOREIGN KEY ("notification_id") REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_tokens" ADD CONSTRAINT "push_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_tokens" ADD CONSTRAINT "push_tokens_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_messages" ADD CONSTRAINT "staff_messages_sent_by_id_fkey" FOREIGN KEY ("sent_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;


ALTER TABLE "notifications" ADD CONSTRAINT "notifications_app_check" CHECK ("app" IN ('customer', 'driver'));
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_text_check"
  CHECK (length("title") BETWEEN 1 AND 80 AND length("body") BETWEEN 1 AND 500);
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_attempts_check"
  CHECK ("attempts" >= 0);
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_sent_check"
  CHECK (("status" = 'sent') = ("sent_at" IS NOT NULL));
ALTER TABLE "push_tokens" ADD CONSTRAINT "push_tokens_app_check" CHECK ("app" IN ('customer', 'driver'));
ALTER TABLE "push_tokens" ADD CONSTRAINT "push_tokens_token_check"
  CHECK (length("token") BETWEEN 10 AND 4096);
ALTER TABLE "staff_messages" ADD CONSTRAINT "staff_messages_one_check"
  CHECK (("audience" = 'one') = ("to_user_id" IS NOT NULL));
ALTER TABLE "staff_messages" ADD CONSTRAINT "staff_messages_text_check"
  CHECK (length("title") BETWEEN 1 AND 50 AND length("body") BETWEEN 1 AND 500 AND "count" >= 0);

-- A new notification reaches the person's app over the live channel (D-054), with the same
-- id a push for it will carry.
CREATE OR REPLACE FUNCTION live_notify() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  payload jsonb;
BEGIN
  IF TG_TABLE_NAME = 'booking_events' THEN
    payload := jsonb_build_object(
      't', 'booking', 'id', NEW.id, 'b', NEW.booking_id, 'k', NEW.kind,
      'actor', CASE WHEN NEW.actor_type = 'driver' THEN NEW.actor_id END,
      'from', NEW.data ->> 'from');
  ELSIF TG_TABLE_NAME = 'booking_offers' THEN
    IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
      RETURN NULL;
    END IF;
    payload := jsonb_build_object(
      't', 'offer', 'id', NEW.id, 'b', NEW.booking_id, 'd', NEW.driver_id, 's', NEW.status);
  ELSIF TG_TABLE_NAME = 'trip_messages' THEN
    payload := jsonb_build_object('t', 'chat', 'id', NEW.id, 'b', NEW.booking_id);
  ELSIF TG_TABLE_NAME = 'driver_presence' THEN
    -- Only a new accepted position or going on/offline; offer bookkeeping is not news.
    IF TG_OP = 'UPDATE'
       AND NEW.online IS NOT DISTINCT FROM OLD.online
       AND NEW.received_at IS NOT DISTINCT FROM OLD.received_at THEN
      RETURN NULL;
    END IF;
    payload := jsonb_build_object(
      't', 'pos', 'd', NEW.driver_id, 'on', NEW.online,
      'was', CASE WHEN TG_OP = 'UPDATE' THEN OLD.online ELSE false END,
      'lat', NEW.lat, 'lng', NEW.lng, 'h', NEW.heading, 'at', NEW.received_at);
  ELSIF TG_TABLE_NAME = 'notifications' THEN
    payload := jsonb_build_object(
      't', 'note', 'id', NEW.id, 'u', NEW.user_id, 'a', NEW.app, 'k', NEW.kind);
  ELSIF TG_TABLE_NAME = 'sessions' THEN
    IF NEW.revoked_at IS NULL OR OLD.revoked_at IS NOT NULL THEN
      RETURN NULL;
    END IF;
    payload := jsonb_build_object('t', 'session', 's', NEW.id);
  ELSE
    RETURN NULL;
  END IF;
  PERFORM pg_notify('tonx_live', payload::text);
  RETURN NULL;
END;
$$;

CREATE TRIGGER notifications_live AFTER INSERT ON "notifications"
  FOR EACH ROW EXECUTE FUNCTION live_notify();
