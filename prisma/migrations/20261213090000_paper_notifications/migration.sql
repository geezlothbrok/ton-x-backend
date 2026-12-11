-- D-087: paper reminders and renewal answers in the driver's notifications.
ALTER TYPE "NotificationKind" ADD VALUE 'paper_ending';
ALTER TYPE "NotificationKind" ADD VALUE 'paper_checked';
