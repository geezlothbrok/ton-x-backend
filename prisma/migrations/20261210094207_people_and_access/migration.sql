-- CreateEnum
CREATE TYPE "AppKind" AS ENUM ('customer', 'driver', 'admin');

-- CreateEnum
CREATE TYPE "SocialProvider" AS ENUM ('google', 'apple');

-- CreateEnum
CREATE TYPE "BookingFor" AS ENUM ('personal', 'business');

-- CreateEnum
CREATE TYPE "DriverApproval" AS ENUM ('registering', 'pending', 'needs_fix', 'approved');

-- CreateEnum
CREATE TYPE "BlockScope" AS ENUM ('customer', 'driver');

-- CreateEnum
CREATE TYPE "BlockLength" AS ENUM ('7d', '30d', 'review');

-- CreateEnum
CREATE TYPE "StaffRole" AS ENUM ('owner', 'dispatcher', 'support', 'finance');

-- CreateEnum
CREATE TYPE "StaffStatus" AS ENUM ('invited', 'active', 'off');

-- CreateEnum
CREATE TYPE "StaffTokenPurpose" AS ENUM ('invite', 'password_reset');

-- CreateEnum
CREATE TYPE "PhoneCodePurpose" AS ENUM ('sign_in', 'change_phone');

-- CreateEnum
CREATE TYPE "ActorType" AS ENUM ('customer', 'driver', 'admin', 'system');

-- CreateEnum
CREATE TYPE "AuditCategory" AS ENUM ('authentication', 'account', 'booking', 'trip', 'payment', 'vehicle', 'complaint', 'support', 'administration', 'security', 'system');

-- CreateEnum
CREATE TYPE "AuditOutcome" AS ENUM ('success', 'failure', 'denied', 'partial');

-- CreateEnum
CREATE TYPE "AuditSource" AS ENUM ('customer-app', 'driver-app', 'admin-dashboard', 'api', 'background-job', 'integration');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "phone" TEXT,
    "phone_verified_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_identities" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "provider" "SocialProvider" NOT NULL,
    "subject" TEXT NOT NULL,
    "email" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_identities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_profiles" (
    "user_id" UUID NOT NULL,
    "full_name" TEXT,
    "email" TEXT,
    "booking_for" "BookingFor",
    "business_name" TEXT,
    "photo_key" TEXT,
    "trip_alerts" BOOLEAN NOT NULL DEFAULT true,
    "text_messages" BOOLEAN NOT NULL DEFAULT true,
    "offers" BOOLEAN NOT NULL DEFAULT false,
    "general" BOOLEAN NOT NULL DEFAULT true,
    "sound" BOOLEAN NOT NULL DEFAULT true,
    "vibration" BOOLEAN NOT NULL DEFAULT true,
    "language" TEXT NOT NULL DEFAULT 'en',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "customer_profiles_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "driver_profiles" (
    "user_id" UUID NOT NULL,
    "full_name" TEXT,
    "city" TEXT,
    "approval" "DriverApproval" NOT NULL DEFAULT 'registering',
    "approved_at" TIMESTAMPTZ(3),
    "approved_by_id" UUID,
    "welcomed_at" TIMESTAMPTZ(3),
    "emergency_name" TEXT,
    "emergency_phone" TEXT,
    "loud_ring" BOOLEAN NOT NULL DEFAULT true,
    "voice_directions" BOOLEAN NOT NULL DEFAULT true,
    "long_trips" BOOLEAN NOT NULL DEFAULT true,
    "sound" BOOLEAN NOT NULL DEFAULT true,
    "vibration" BOOLEAN NOT NULL DEFAULT true,
    "trip_updates" BOOLEAN NOT NULL DEFAULT true,
    "general" BOOLEAN NOT NULL DEFAULT true,
    "promotions" BOOLEAN NOT NULL DEFAULT false,
    "language" TEXT NOT NULL DEFAULT 'en',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "driver_profiles_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "account_blocks" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "scope" "BlockScope" NOT NULL,
    "length" "BlockLength" NOT NULL,
    "reason" TEXT NOT NULL,
    "until" TIMESTAMPTZ(3),
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lifted_at" TIMESTAMPTZ(3),
    "lifted_by_id" UUID,

    CONSTRAINT "account_blocks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "role" "StaffRole" NOT NULL,
    "permissions" TEXT[],
    "status" "StaffStatus" NOT NULL DEFAULT 'invited',
    "password_hash" TEXT,
    "totp_secret" BYTEA,
    "totp_enabled_at" TIMESTAMPTZ(3),
    "failed_logins" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMPTZ(3),
    "last_seen_at" TIMESTAMPTZ(3),
    "invited_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "staff_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff_tokens" (
    "id" UUID NOT NULL,
    "staff_id" UUID NOT NULL,
    "purpose" "StaffTokenPurpose" NOT NULL,
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staff_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" UUID NOT NULL,
    "app" "AppKind" NOT NULL,
    "user_id" UUID,
    "staff_id" UUID,
    "token_hash" TEXT,
    "device" TEXT,
    "ip" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "revoke_reason" TEXT,

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refresh_tokens" (
    "id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),
    "replaced_by_id" UUID,

    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "phone_codes" (
    "id" UUID NOT NULL,
    "phone" TEXT NOT NULL,
    "app" "AppKind" NOT NULL,
    "purpose" "PhoneCodePurpose" NOT NULL,
    "code_hash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 5,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "consumed_at" TIMESTAMPTZ(3),
    "ip" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "phone_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "policy_acceptances" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "app" "AppKind" NOT NULL,
    "policy_id" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "accepted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ip" TEXT,

    CONSTRAINT "policy_acceptances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_events" (
    "id" UUID NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actor_type" "ActorType" NOT NULL,
    "actor_id" UUID,
    "actor_role" TEXT NOT NULL,
    "actor_name" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "category" "AuditCategory" NOT NULL,
    "resource_type" TEXT NOT NULL,
    "resource_id" TEXT NOT NULL,
    "resource_name" TEXT,
    "outcome" "AuditOutcome" NOT NULL,
    "reason" TEXT,
    "changes" JSONB NOT NULL DEFAULT '[]',
    "security" BOOLEAN NOT NULL DEFAULT false,
    "source" "AuditSource" NOT NULL,
    "request_id" TEXT,
    "correlation_id" TEXT,
    "booking_id" TEXT,
    "trip_id" TEXT,
    "customer_id" UUID,
    "driver_id" UUID,
    "vehicle_id" TEXT,
    "staff_id" UUID,
    "ip" TEXT,
    "device" TEXT,
    "prev_hash" TEXT NOT NULL DEFAULT '',
    "hash" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_phone_key" ON "users"("phone");

-- CreateIndex
CREATE INDEX "user_identities_user_id_idx" ON "user_identities"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_identities_provider_subject_key" ON "user_identities"("provider", "subject");

-- CreateIndex
CREATE INDEX "driver_profiles_approval_idx" ON "driver_profiles"("approval");

-- CreateIndex
CREATE INDEX "account_blocks_user_id_scope_idx" ON "account_blocks"("user_id", "scope");

-- CreateIndex
CREATE UNIQUE INDEX "staff_email_key" ON "staff"("email");

-- CreateIndex
CREATE UNIQUE INDEX "staff_tokens_token_hash_key" ON "staff_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "staff_tokens_staff_id_idx" ON "staff_tokens"("staff_id");

-- CreateIndex
CREATE UNIQUE INDEX "sessions_token_hash_key" ON "sessions"("token_hash");

-- CreateIndex
CREATE INDEX "sessions_user_id_idx" ON "sessions"("user_id");

-- CreateIndex
CREATE INDEX "sessions_staff_id_idx" ON "sessions"("staff_id");

-- CreateIndex
CREATE UNIQUE INDEX "refresh_tokens_token_hash_key" ON "refresh_tokens"("token_hash");

-- CreateIndex
CREATE UNIQUE INDEX "refresh_tokens_replaced_by_id_key" ON "refresh_tokens"("replaced_by_id");

-- CreateIndex
CREATE INDEX "refresh_tokens_session_id_idx" ON "refresh_tokens"("session_id");

-- CreateIndex
CREATE INDEX "phone_codes_phone_app_created_at_idx" ON "phone_codes"("phone", "app", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "policy_acceptances_user_id_app_policy_id_version_key" ON "policy_acceptances"("user_id", "app", "policy_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "audit_events_seq_key" ON "audit_events"("seq");

-- CreateIndex
CREATE UNIQUE INDEX "audit_events_prev_hash_key" ON "audit_events"("prev_hash");

-- CreateIndex
CREATE UNIQUE INDEX "audit_events_hash_key" ON "audit_events"("hash");

-- CreateIndex
CREATE INDEX "audit_events_occurred_at_idx" ON "audit_events"("occurred_at" DESC);

-- CreateIndex
CREATE INDEX "audit_events_category_occurred_at_idx" ON "audit_events"("category", "occurred_at" DESC);

-- CreateIndex
CREATE INDEX "audit_events_action_idx" ON "audit_events"("action");

-- CreateIndex
CREATE INDEX "audit_events_actor_id_idx" ON "audit_events"("actor_id");

-- CreateIndex
CREATE INDEX "audit_events_customer_id_idx" ON "audit_events"("customer_id");

-- CreateIndex
CREATE INDEX "audit_events_driver_id_idx" ON "audit_events"("driver_id");

-- CreateIndex
CREATE INDEX "audit_events_staff_id_idx" ON "audit_events"("staff_id");

-- CreateIndex
CREATE INDEX "audit_events_booking_id_idx" ON "audit_events"("booking_id");

-- CreateIndex
CREATE INDEX "audit_events_correlation_id_idx" ON "audit_events"("correlation_id");

-- AddForeignKey
ALTER TABLE "user_identities" ADD CONSTRAINT "user_identities_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_profiles" ADD CONSTRAINT "customer_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_profiles" ADD CONSTRAINT "driver_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "driver_profiles" ADD CONSTRAINT "driver_profiles_approved_by_id_fkey" FOREIGN KEY ("approved_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "account_blocks" ADD CONSTRAINT "account_blocks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "account_blocks" ADD CONSTRAINT "account_blocks_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "account_blocks" ADD CONSTRAINT "account_blocks_lifted_by_id_fkey" FOREIGN KEY ("lifted_by_id") REFERENCES "staff"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff" ADD CONSTRAINT "staff_invited_by_id_fkey" FOREIGN KEY ("invited_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_tokens" ADD CONSTRAINT "staff_tokens_staff_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "staff"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_staff_id_fkey" FOREIGN KEY ("staff_id") REFERENCES "staff"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_replaced_by_id_fkey" FOREIGN KEY ("replaced_by_id") REFERENCES "refresh_tokens"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "policy_acceptances" ADD CONSTRAINT "policy_acceptances_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ————————————————————————————————————————————————————————————————————————————
-- Hand-written below this line: rules Prisma's schema language cannot express.
-- Prisma does not manage CHECK constraints, functions or triggers, so they stay as written.
-- ————————————————————————————————————————————————————————————————————————————

-- People
ALTER TABLE "users"
  ADD CONSTRAINT "users_phone_e164" CHECK ("phone" IS NULL OR "phone" ~ '^\+[1-9][0-9]{7,14}$'),
  ADD CONSTRAINT "users_deleted_has_no_phone" CHECK ("deleted_at" IS NULL OR "phone" IS NULL);

ALTER TABLE "customer_profiles"
  ADD CONSTRAINT "customer_profiles_email_lower" CHECK ("email" IS NULL OR "email" = lower("email"));

ALTER TABLE "driver_profiles"
  ADD CONSTRAINT "driver_profiles_approved_has_date" CHECK ("approval" <> 'approved' OR "approved_at" IS NOT NULL),
  ADD CONSTRAINT "driver_profiles_emergency_phone_e164" CHECK ("emergency_phone" IS NULL OR "emergency_phone" ~ '^\+[1-9][0-9]{7,14}$');

ALTER TABLE "account_blocks"
  -- "Until someone reviews it" has no end date; 7 and 30 day blocks always do.
  ADD CONSTRAINT "account_blocks_until_matches_length" CHECK (("length" = 'review') = ("until" IS NULL)),
  ADD CONSTRAINT "account_blocks_reason_given" CHECK (length(btrim("reason")) > 0);

-- Staff: every working account has a password and an authenticator app (D-007).
ALTER TABLE "staff"
  ADD CONSTRAINT "staff_email_lower" CHECK ("email" = lower("email")),
  ADD CONSTRAINT "staff_active_is_secured" CHECK (
    "status" <> 'active'
    OR ("password_hash" IS NOT NULL AND "totp_secret" IS NOT NULL AND "totp_enabled_at" IS NOT NULL)
  ),
  ADD CONSTRAINT "staff_failed_logins_non_negative" CHECK ("failed_logins" >= 0);

-- Sessions belong to exactly one person: staff for the admin dashboard, a user for the apps.
ALTER TABLE "sessions"
  ADD CONSTRAINT "sessions_one_owner" CHECK (("user_id" IS NULL) <> ("staff_id" IS NULL)),
  ADD CONSTRAINT "sessions_admin_is_staff" CHECK (("app" = 'admin') = ("staff_id" IS NOT NULL));

ALTER TABLE "phone_codes"
  ADD CONSTRAINT "phone_codes_phone_e164" CHECK ("phone" ~ '^\+[1-9][0-9]{7,14}$'),
  ADD CONSTRAINT "phone_codes_attempts_in_range" CHECK ("attempts" >= 0 AND "attempts" <= "max_attempts"),
  ADD CONSTRAINT "phone_codes_not_admin" CHECK ("app" <> 'admin');

ALTER TABLE "policy_acceptances"
  ADD CONSTRAINT "policy_acceptances_not_admin" CHECK ("app" <> 'admin');

-- ————————————————————————————————————————————————————————————————————————————
-- Audit log: append-only, hash-chained (Spec §22, D-035)
-- ————————————————————————————————————————————————————————————————————————————

-- The SHA-256 of one record, over a fixed JSON form of every field plus the previous hash.
-- Used when writing (trigger below) and when checking the chain (audit_chain_breaks).
CREATE FUNCTION "audit_event_hash"(e "audit_events") RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(jsonb_build_object(
    'id', e.id,
    'seq', e.seq,
    'occurredAt', to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'actor', jsonb_build_object('type', e.actor_type, 'id', e.actor_id, 'role', e.actor_role, 'name', e.actor_name),
    'action', e.action,
    'category', e.category,
    'resource', jsonb_build_object('type', e.resource_type, 'id', e.resource_id, 'name', e.resource_name),
    'outcome', e.outcome,
    'reason', e.reason,
    'changes', e.changes,
    'security', e.security,
    'source', e.source,
    'requestId', e.request_id,
    'correlationId', e.correlation_id,
    'related', jsonb_build_object(
      'booking', e.booking_id, 'trip', e.trip_id, 'customer', e.customer_id,
      'driver', e.driver_id, 'vehicle', e.vehicle_id, 'staff', e.staff_id),
    'ip', e.ip,
    'device', e.device,
    'prevHash', e.prev_hash
  )::text, 'UTF8')), 'hex')
$$;

-- On every insert the database, not the caller, sets the time, the position in the chain,
-- the previous hash and the hash. Whatever the caller sent for those is ignored.
CREATE FUNCTION "audit_events_chain"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  prev text;
BEGIN
  -- One writer at a time (until commit), so each record links to the one before it.
  PERFORM pg_advisory_xact_lock(hashtext('tonx.audit_events.chain'));
  NEW.occurred_at := date_trunc('milliseconds', now());
  NEW.seq := nextval(pg_get_serial_sequence('audit_events', 'seq'));
  SELECT a.hash INTO prev FROM "audit_events" a ORDER BY a.seq DESC LIMIT 1;
  NEW.prev_hash := coalesce(prev, repeat('0', 64));
  NEW.hash := "audit_event_hash"(NEW);
  RETURN NEW;
END $$;

CREATE TRIGGER "audit_events_chain" BEFORE INSERT ON "audit_events"
  FOR EACH ROW EXECUTE FUNCTION "audit_events_chain"();

-- Records are never changed, and are deleted only after the 90 days the owner set (D-035),
-- by the retention job. Emptying the table is allowed only in a *_test database.
CREATE FUNCTION "audit_events_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'audit records cannot be changed' USING ERRCODE = 'insufficient_privilege';
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.occurred_at > now() - interval '90 days' THEN
      RAISE EXCEPTION 'audit records are kept for 90 days' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN OLD;
  ELSIF current_database() NOT LIKE '%\_test' THEN
    RAISE EXCEPTION 'the audit log cannot be emptied' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER "audit_events_no_change" BEFORE UPDATE OR DELETE ON "audit_events"
  FOR EACH ROW EXECUTE FUNCTION "audit_events_guard"();
CREATE TRIGGER "audit_events_no_truncate" BEFORE TRUNCATE ON "audit_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "audit_events_guard"();

ALTER TABLE "audit_events"
  ADD CONSTRAINT "audit_events_hash_format" CHECK ("hash" ~ '^[0-9a-f]{64}$' AND "prev_hash" ~ '^[0-9a-f]{64}$');

-- Tamper check: records whose content no longer matches their hash ("changed"), or whose
-- link to the record before them is broken ("gap": a record was removed or altered).
CREATE FUNCTION "audit_chain_breaks"(from_seq bigint DEFAULT 0, max_rows int DEFAULT 10000)
RETURNS TABLE (break_seq bigint, break_id uuid, problem text)
LANGUAGE sql STABLE AS $$
  WITH s AS (
    SELECT a AS e FROM "audit_events" a WHERE a.seq >= from_seq ORDER BY a.seq LIMIT max_rows
  ), r AS (
    SELECT (s.e).seq AS seq, (s.e).id AS id, (s.e).hash AS hash, (s.e).prev_hash AS prev_hash,
           "audit_event_hash"(s.e) AS expected,
           lag((s.e).hash) OVER (ORDER BY (s.e).seq) AS prev_actual
    FROM s
  )
  SELECT r.seq, r.id, CASE WHEN r.hash <> r.expected THEN 'changed' ELSE 'gap' END
  FROM r
  WHERE r.hash <> r.expected OR (r.prev_actual IS NOT NULL AND r.prev_hash <> r.prev_actual)
  ORDER BY r.seq
$$;
