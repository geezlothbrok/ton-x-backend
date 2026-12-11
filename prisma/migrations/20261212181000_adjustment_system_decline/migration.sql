-- A trip's "Discount on next trip" still waiting for a second admin ends when the customer
-- deletes their account (D-065 follow-up): declined by the system, so nobody decided it.
-- Every decision a person makes still records who made it.
ALTER TABLE "booking_adjustments" DROP CONSTRAINT "booking_adjustments_decided_by_set";
ALTER TABLE "booking_adjustments" ADD CONSTRAINT "booking_adjustments_decided_by_set" CHECK (
  ("decided_at" IS NULL AND "decided_by_id" IS NULL)
  OR ("decided_at" IS NOT NULL AND ("decided_by_id" IS NOT NULL OR "status" = 'declined'))
);
