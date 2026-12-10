-- CreateTable
CREATE TABLE "pricing_rules" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "fee_basis_points" INTEGER NOT NULL,
    "free_loading_min" INTEGER NOT NULL,
    "waiting_per_min_p" INTEGER NOT NULL,
    "helper_each_p" INTEGER NOT NULL,
    "late_cancel_p" INTEGER NOT NULL,
    "busy_max_hundredths" INTEGER NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by_id" UUID,

    CONSTRAINT "pricing_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "truck_prices" (
    "truck_type_id" UUID NOT NULL,
    "base_p" INTEGER NOT NULL,
    "per_km_p" INTEGER NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "truck_prices_pkey" PRIMARY KEY ("truck_type_id")
);

-- AddForeignKey
ALTER TABLE "pricing_rules" ADD CONSTRAINT "pricing_rules_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "truck_prices" ADD CONSTRAINT "truck_prices_truck_type_id_fkey" FOREIGN KEY ("truck_type_id") REFERENCES "truck_types"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Rules Prisma cannot describe (D-033 ranges, D-049)
ALTER TABLE "pricing_rules"
  ADD CONSTRAINT "pricing_rules_one_row" CHECK ("id" = 1),
  ADD CONSTRAINT "pricing_rules_fee_check" CHECK ("fee_basis_points" BETWEEN 0 AND 3000),
  ADD CONSTRAINT "pricing_rules_loading_check" CHECK ("free_loading_min" BETWEEN 0 AND 180),
  ADD CONSTRAINT "pricing_rules_waiting_check" CHECK ("waiting_per_min_p" BETWEEN 0 AND 2000),
  ADD CONSTRAINT "pricing_rules_helper_check" CHECK ("helper_each_p" BETWEEN 0 AND 50000),
  ADD CONSTRAINT "pricing_rules_cancel_check" CHECK ("late_cancel_p" BETWEEN 0 AND 50000),
  ADD CONSTRAINT "pricing_rules_busy_check" CHECK ("busy_max_hundredths" BETWEEN 100 AND 300);
ALTER TABLE "truck_prices"
  ADD CONSTRAINT "truck_prices_base_check" CHECK ("base_p" BETWEEN 100 AND 1000000),
  ADD CONSTRAINT "truck_prices_per_km_check" CHECK ("per_km_p" BETWEEN 100 AND 50000);

-- Starting values: the design's numbers (APricing, CTrucks*). The owner sets the real
-- prices on the Pricing page before launch (D-049).
INSERT INTO "pricing_rules" ("id", "fee_basis_points", "free_loading_min", "waiting_per_min_p", "helper_each_p", "late_cancel_p", "busy_max_hundredths")
VALUES (1, 1500, 30, 100, 5000, 4000, 150);

INSERT INTO "truck_prices" ("truck_type_id", "base_p", "per_km_p")
SELECT t."id", p.base * 100, p.per_km * 100
FROM "truck_types" t
JOIN (VALUES
  ('abossey okai macho', 70, 8),
  ('mini truck', 50, 6),
  ('kia bongo', 80, 9),
  ('kia mighty', 120, 12),
  ('rhino', 220, 17),
  ('covered truck', 240, 18),
  ('freezer truck', 320, 22),
  ('food and livestock truck', 230, 18),
  ('tipper truck', 260, 20),
  ('flatbed tow truck', 200, 14),
  ('hook tow truck', 160, 12),
  ('low bed', 900, 38),
  ('20ft container truck', 600, 28),
  ('40ft container truck', 850, 35),
  ('flat body trailer', 780, 33)
) AS p(name_key, base, per_km) ON p.name_key = t."name_key";
