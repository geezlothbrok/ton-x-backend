-- CreateEnum
CREATE TYPE "RenewalStatus" AS ENUM ('waiting', 'accepted', 'redo');

-- CreateTable
CREATE TABLE "paper_renewals" (
    "id" UUID NOT NULL,
    "driver_id" UUID NOT NULL,
    "paper" "PaperKind" NOT NULL,
    "status" "RenewalStatus" NOT NULL DEFAULT 'waiting',
    "open" BOOLEAN DEFAULT true,
    "ends_on" DATE NOT NULL,
    "storage_key" TEXT,
    "content_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "sent_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_at" TIMESTAMPTZ(3),
    "decided_by_id" UUID,
    "message" TEXT,

    CONSTRAINT "paper_renewals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "paper_renewals_storage_key_key" ON "paper_renewals"("storage_key");

-- CreateIndex
CREATE INDEX "paper_renewals_status_sent_at_idx" ON "paper_renewals"("status", "sent_at");

-- CreateIndex
CREATE UNIQUE INDEX "paper_renewals_driver_id_paper_open_key" ON "paper_renewals"("driver_id", "paper", "open");

-- AddForeignKey
ALTER TABLE "paper_renewals" ADD CONSTRAINT "paper_renewals_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "driver_profiles"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "paper_renewals" ADD CONSTRAINT "paper_renewals_driver_id_paper_fkey" FOREIGN KEY ("driver_id", "paper") REFERENCES "driver_papers"("driver_id", "paper") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "paper_renewals" ADD CONSTRAINT "paper_renewals_decided_by_id_fkey" FOREIGN KEY ("decided_by_id") REFERENCES "staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Rules Prisma cannot describe (D-047)
-- Only the dated papers are renewed in the app; the others go through support.
ALTER TABLE "paper_renewals"
  ADD CONSTRAINT "paper_renewals_dated_paper_check" CHECK ("paper" IN ('licence', 'roadworthy', 'insurance'));
-- "open" marks the one waiting renewal per paper, and is empty once decided.
ALTER TABLE "paper_renewals"
  ADD CONSTRAINT "paper_renewals_open_check" CHECK (("open" IS TRUE) = ("status" = 'waiting') AND ("open" IS NULL OR "open"));
-- A decision has a time; the photo is handed over or deleted once decided.
ALTER TABLE "paper_renewals"
  ADD CONSTRAINT "paper_renewals_decided_check" CHECK (("status" = 'waiting') = ("decided_at" IS NULL));
ALTER TABLE "paper_renewals"
  ADD CONSTRAINT "paper_renewals_photo_check" CHECK (("status" = 'waiting') = ("storage_key" IS NOT NULL));
