-- Small gaps after D-070: the missing notifications and three settings still fixed in code.

-- Staff blocked or unblocked a driver; lowered a driver's fee; recorded a cash refund; closed
-- the customer's trip as not paid.
ALTER TYPE "NotificationKind" ADD VALUE 'driver_blocked';
ALTER TYPE "NotificationKind" ADD VALUE 'driver_unblocked';
ALTER TYPE "NotificationKind" ADD VALUE 'fee_lowered';
ALTER TYPE "NotificationKind" ADD VALUE 'cash_refund';
ALTER TYPE "NotificationKind" ADD VALUE 'trip_unpaid';

-- Settings for the completed target, the pickup-wait target and the second-admin limit; the
-- starting values are the ones the server used until now.
ALTER TABLE "app_settings"
  ADD COLUMN "completed_target_pct" INTEGER NOT NULL DEFAULT 90,
  ADD COLUMN "pickup_target_min" INTEGER NOT NULL DEFAULT 15,
  ADD COLUMN "second_admin_over_p" INTEGER NOT NULL DEFAULT 50000;
