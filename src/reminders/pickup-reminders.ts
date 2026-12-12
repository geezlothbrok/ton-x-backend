import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import {
  driverEveningReminder,
  driverPickupReminder,
  pickupReminder,
} from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { tripPeople } from '../notifications/trip-people.js';

/** A later trip's customer is reminded when its pickup is this close (D-098). */
export const PICKUP_REMINDER_MIN = 60;
/** The evening reminder goes from 18:00 until before 22:00 Ghana time (UTC), the day before. */
export const EVENING_FROM_HOUR = 18;
export const EVENING_UNTIL_HOUR = 22;

/**
 * D-098: reminds the customer of a later trip that a driver has, within the hour before the
 * pickup: by the app, and by text when they are not signed in to it (a caller booked by
 * phone); and the driver, in the driver app. Once per trip and driver; run by the reminder
 * sweep every 15 minutes. Answers how many customers were reminded.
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
      // The driver too (owner, 2026-12-12).
      await this.notifications.notify(this.prisma, {
        userId: b.driverId!,
        app: 'driver',
        draft: driverPickupReminder({ ...p, pickupAt: b.pickupAt! }),
        dedupeKey: `pickup_reminder:${b.id}:${b.driverId}`,
        expiresAt: b.pickupAt!,
      });
    }
    if (sent) this.notifications.kick();
    return sent;
  }

  /**
   * D-105: the evening before, each driver with a later trip picked up tomorrow is reminded
   * in the driver app, once per trip and driver (the "Booked ahead" card promises it). A load
   * taken after 22:00 only gets the hour-before reminder.
   */
  async eveningBefore(now = new Date()): Promise<number> {
    const hour = now.getUTCHours();
    if (hour < EVENING_FROM_HOUR || hour >= EVENING_UNTIL_HOUR) return 0;
    const tomorrow = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    const due = await this.prisma.booking.findMany({
      where: {
        status: 'accepted',
        driverId: { not: null },
        pickupAt: { gte: new Date(tomorrow), lt: new Date(tomorrow + 86_400_000) },
      },
      select: { id: true, driverId: true, pickupAt: true },
      take: 500,
    });
    let sent = 0;
    for (const b of due) {
      const p = await tripPeople(this.prisma, b.id);
      const id = await this.notifications.notify(this.prisma, {
        userId: b.driverId!,
        app: 'driver',
        draft: driverEveningReminder({ ...p, pickupAt: b.pickupAt! }),
        dedupeKey: `pickup_evening:${b.id}:${b.driverId}`,
        expiresAt: b.pickupAt!,
      });
      if (id) sent += 1;
    }
    if (sent) this.notifications.kick();
    return sent;
  }
}
