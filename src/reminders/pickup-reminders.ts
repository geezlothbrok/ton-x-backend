import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import { pickupReminder } from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { tripPeople } from '../notifications/trip-people.js';

/** A later trip's customer is reminded when its pickup is this close (D-098). */
export const PICKUP_REMINDER_MIN = 60;

/**
 * D-098: reminds the customer of a later trip that a driver has, within the hour before the
 * pickup: by the app, and by text when they are not signed in to it (a caller booked by
 * phone). Once per trip and driver; run by the reminder sweep every 15 minutes.
 */
@Injectable()
export class PickupReminders {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  async remind(now = new Date()): Promise<number> {
    const due = await this.prisma.booking.findMany({
      where: {
        status: 'accepted',
        driverId: { not: null },
        pickupAt: { gt: now, lte: new Date(now.getTime() + PICKUP_REMINDER_MIN * 60_000) },
      },
      select: { id: true, customerId: true, driverId: true, pickupAt: true },
      take: 200,
    });
    let sent = 0;
    for (const b of due) {
      const p = await tripPeople(this.prisma, b.id);
      const id = await this.notifications.notify(this.prisma, {
        userId: b.customerId,
        app: 'customer',
        draft: pickupReminder({ ...p, pickupAt: b.pickupAt! }),
        dedupeKey: `pickup_reminder:${b.id}:${b.driverId}`,
        expiresAt: b.pickupAt!,
      });
      if (id) sent += 1;
    }
    if (sent) this.notifications.kick();
    return sent;
  }
}
