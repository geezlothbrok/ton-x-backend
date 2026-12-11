-- One notification slot per trip (Phase 5 step 5, Spec §21): pushes about the same trip
-- (driver found, arrived, started, at the drop-off, delivered, cancelled) carry the trip
-- number, so the phone replaces the last one instead of piling them up. Chat messages are
-- grouped per trip with it. Nullable: fee, staff and campaign news is about no trip.

ALTER TABLE "notifications" ADD COLUMN "trip_ref" TEXT;
