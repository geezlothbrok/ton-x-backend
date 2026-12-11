-- Trip steps and chat by push (D-058).
ALTER TYPE "NotificationKind" ADD VALUE 'driver_arrived';
ALTER TYPE "NotificationKind" ADD VALUE 'trip_started';
ALTER TYPE "NotificationKind" ADD VALUE 'chat_message';
ALTER TYPE "NotificationKind" ADD VALUE 'driver_cancelled';
ALTER TYPE "NotificationKind" ADD VALUE 'no_driver';
ALTER TYPE "NotificationKind" ADD VALUE 'customer_cancelled';
ALTER TYPE "NotificationKind" ADD VALUE 'trip_assigned';
ALTER TYPE "NotificationKind" ADD VALUE 'trip_removed';
