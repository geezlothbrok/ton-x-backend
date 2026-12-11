-- AlterTable
ALTER TABLE "customer_profiles" ADD COLUMN     "invite_code" TEXT;

-- CreateTable
CREATE TABLE "referrals" (
    "id" UUID NOT NULL,
    "invitee_id" UUID NOT NULL,
    "inviter_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referrals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "referrals_invitee_id_key" ON "referrals"("invitee_id");

-- CreateIndex
CREATE INDEX "referrals_inviter_id_idx" ON "referrals"("inviter_id");

-- CreateIndex
CREATE UNIQUE INDEX "customer_profiles_invite_code_key" ON "customer_profiles"("invite_code");

-- AddForeignKey
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_invitee_id_fkey" FOREIGN KEY ("invitee_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_inviter_id_fkey" FOREIGN KEY ("inviter_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ——— Written by hand (Prisma does not manage CHECK constraints) ———

-- Nobody is credited for their own code.
ALTER TABLE "referrals"
  ADD CONSTRAINT "referrals_not_self" CHECK ("invitee_id" <> "inviter_id");

-- Invite codes are 8 upper-case letters and digits without look-alikes (0, O, 1, I, L).
ALTER TABLE "customer_profiles"
  ADD CONSTRAINT "customer_profiles_invite_code_check"
  CHECK ("invite_code" IS NULL OR "invite_code" ~ '^[2-9A-HJKMNP-Z]{8}$');
