-- D-089: stretches of time online, for "Hours online" on the driver's Earnings.
CREATE TABLE "driver_online_spans" (
    "id" UUID NOT NULL,
    "driver_id" UUID NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "ended_at" TIMESTAMPTZ(3),

    CONSTRAINT "driver_online_spans_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "driver_online_spans_driver_id_started_at_idx" ON "driver_online_spans"("driver_id", "started_at");

ALTER TABLE "driver_online_spans" ADD CONSTRAINT "driver_online_spans_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "driver_profiles"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Hand-written: rules Prisma's schema language cannot express.
ALTER TABLE "driver_online_spans"
  ADD CONSTRAINT "driver_online_spans_ends_after_start" CHECK ("ended_at" IS NULL OR "ended_at" >= "started_at");

-- At most one open stretch per driver.
CREATE UNIQUE INDEX "driver_online_spans_one_open" ON "driver_online_spans"("driver_id") WHERE "ended_at" IS NULL;

-- Every change of driver_presence.online opens or closes a stretch, whichever code made it
-- ("Go online", "Go offline", staff blocking, the sweep for silent phones).
CREATE FUNCTION "driver_online_spans_track"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.online AND (TG_OP = 'INSERT' OR NOT OLD.online) THEN
    INSERT INTO "driver_online_spans" ("id", "driver_id", "started_at")
    VALUES (gen_random_uuid(), NEW.driver_id, coalesce(NEW.online_since, now()))
    ON CONFLICT DO NOTHING;
  ELSIF TG_OP = 'UPDATE' AND OLD.online AND NOT NEW.online THEN
    -- A phone that went quiet was online only until its last position, not until the
    -- sweep noticed 30 minutes later.
    UPDATE "driver_online_spans" s
    SET "ended_at" = GREATEST(s."started_at", CASE
      WHEN OLD.received_at IS NOT NULL AND OLD.received_at < now() - interval '5 minutes'
        THEN OLD.received_at
      ELSE now() END)
    WHERE s."driver_id" = NEW.driver_id AND s."ended_at" IS NULL;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "driver_online_spans_track" AFTER INSERT OR UPDATE OF "online" ON "driver_presence"
  FOR EACH ROW EXECUTE FUNCTION "driver_online_spans_track"();

-- Drivers online right now start a stretch from when they went online.
INSERT INTO "driver_online_spans" ("id", "driver_id", "started_at")
SELECT gen_random_uuid(), p.driver_id, coalesce(p.online_since, now())
FROM "driver_presence" p WHERE p.online;
