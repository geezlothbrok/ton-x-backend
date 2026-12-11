-- D-088: legal hold on a complaint (owner only), which stops the 21-day deletion.
ALTER TABLE "complaints" ADD COLUMN "held_at" TIMESTAMPTZ(3),
ADD COLUMN "held_by_id" UUID,
ADD COLUMN "hold_reason" TEXT;

ALTER TABLE "complaints" ADD CONSTRAINT "complaints_held_by_id_fkey" FOREIGN KEY ("held_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A hold always says why.
ALTER TABLE "complaints" ADD CONSTRAINT "complaints_hold_has_reason"
  CHECK ("held_at" IS NULL OR length(btrim(coalesce("hold_reason", ''))) > 0);
