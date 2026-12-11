-- AlterEnum
ALTER TYPE "NotificationKind" ADD VALUE 'road_rule';

-- CreateTable
CREATE TABLE "road_rules" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "what_to_do" TEXT NOT NULL,
    "applies_to" TEXT NOT NULL,
    "in_force_from" DATE,
    "penalty" TEXT NOT NULL,
    "source_url" TEXT,
    "icon" TEXT NOT NULL DEFAULT 'road',
    "draft" BOOLEAN NOT NULL DEFAULT false,
    "must_confirm" BOOLEAN NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "confirm_version" INTEGER NOT NULL DEFAULT 1,
    "confirm_from" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by_id" UUID,
    "updated_by_name" TEXT,

    CONSTRAINT "road_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "road_rule_reads" (
    "rule_id" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "read_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "road_rule_reads_pkey" PRIMARY KEY ("rule_id","user_id")
);

-- CreateTable
CREATE TABLE "app_settings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "regions_off" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "first_search_km" INTEGER NOT NULL,
    "accept_seconds" INTEGER NOT NULL,
    "widest_search_km" INTEGER NOT NULL,
    "fees_due_day" INTEGER NOT NULL,
    "max_discount_p" INTEGER NOT NULL,
    "support_phone" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by_id" UUID,
    "updated_by_name" TEXT,

    CONSTRAINT "app_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "road_rule_reads_user_id_idx" ON "road_rule_reads"("user_id");

-- AddForeignKey
ALTER TABLE "road_rule_reads" ADD CONSTRAINT "road_rule_reads_rule_id_fkey" FOREIGN KEY ("rule_id") REFERENCES "road_rules"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "road_rule_reads" ADD CONSTRAINT "road_rule_reads_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One row only.
ALTER TABLE "app_settings" ADD CONSTRAINT "app_settings_one_row" CHECK ("id" = 1);

-- The starting settings: the values the server used before Settings were stored (dispatch
-- D-049: 10 and 25 km, 20 seconds; fees due on Monday, D-055; at most GH₵ 500 off one trip,
-- D-033). Every region is on, as bookings were taken everywhere.
INSERT INTO "app_settings" ("id", "first_search_km", "accept_seconds", "widest_search_km",
  "fees_due_day", "max_discount_p")
VALUES (1, 10, 20, 25, 1, 50000);

-- The seven rules the driver app shows, with stand-in wording until staff publish the
-- official text (D-026, D-037). Drivers are not asked to confirm stand-in wording.
INSERT INTO "road_rules" ("id", "title", "summary", "what_to_do", "applies_to", "penalty",
  "icon", "draft", "must_confirm", "created_at", "updated_at")
SELECT r.id, r.title,
  'The official wording for this rule is being prepared with DVLA. Until it is here, follow the DVLA rules you were trained on.',
  'Ask support if you are not sure about this rule before your next trip.',
  'All goods vehicles', 'To be confirmed', r.icon, true, false,
  now() - make_interval(mins => r.n), now() - make_interval(mins => r.n)
FROM (VALUES
  ('night-loading', 'Loading and parking at night', 'alert', 0),
  ('axle-load', 'Weight and axle load', 'truck', 1),
  ('securing', 'Securing your load', 'box', 2),
  ('speed', 'Speed limits', 'road', 3),
  ('licence-classes', 'Licence classes', 'card', 4),
  ('papers', 'Papers to carry', 'doc', 5),
  ('rest', 'Rest and driving hours', 'clock', 6)
) AS r(id, title, icon, n);

-- Settings "Driver fees due" (D-037): a week's fees are due on the chosen weekday after the
-- week ends, so 7 to 13 days after its Monday (7 = the Monday after, as before).
ALTER TABLE "driver_fee_statements" DROP CONSTRAINT "driver_fee_statements_week_check";
ALTER TABLE "driver_fee_statements" ADD CONSTRAINT "driver_fee_statements_week_check" CHECK (
  EXTRACT(ISODOW FROM "period_start") = 1
  AND "due_on" BETWEEN "period_start" + 7 AND "period_start" + 13
);
