import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { fewAtOnce } from '../common/few-at-once.js';
import { leaseEnd, tooLateToStart } from '../common/lease.js';
import { oneRunAtATime } from '../common/one-run.js';
import { numberOf } from '../bookings/trip-number.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaService } from '../database/prisma.service.js';
import { SmsSender } from '../sms/sms.module.js';
import type { DeliveryChannel, Notification, Prisma } from '../generated/prisma/client.js';
import {
  eventIdOf,
  MAX_ATTEMPTS,
  nextTry,
  PIN_SLOT,
  pushSlotOf,
  pushStyleOf,
} from './notification.rules.js';
import { NotificationsQueue } from './notifications.queue.js';
import { PushSender, type PushMessage } from './push.js';

/**
 * Push and texts are claimed and sent apart, a few at a time, so a slow text gateway never
 * holds up pushes (new loads expire). Batches are small enough to finish within the lease.
 */
const LANES: { channel: DeliveryChannel; batch: number; atOnce: number }[] = [
  { channel: 'push', batch: 40, atOnce: 8 },
  { channel: 'sms', batch: 8, atOnce: 4 },
];

type Outcome =
  { status: 'sent' } | { status: 'skipped'; why: string } | { status: 'retry'; why: string };

/**
 * Sends the deliveries the notifications service saved (D-056): claims a batch with
 * `FOR UPDATE SKIP LOCKED` so two workers never take the same one, sends a few at a time
 * (push and texts apart, D-116), and writes the result to the delivery log. A failure is tried
 * again after 30 s, 2 min, 10 min and 1 hour, then marked failed. See `common/lease.ts` for
 * how a row is never sent twice.
 */
@Injectable()
export class DeliveryService implements OnModuleInit {
  private readonly logger = new Logger('Notifications');
  private readonly runner = oneRunAtATime(() => this.drain());

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: NotificationsQueue,
    private readonly push: PushSender,
    private readonly sms: SmsSender,
    private readonly crypto: CryptoService,
  ) {}

  onModuleInit() {
    this.queue.on(async () => {
      await this.run();
    });
  }

  /**
   * Sends everything due now; answers how many were handled. One run at a time per copy; a
   * call during a run gets one more run after it.
   */
  run(): Promise<number> {
    return this.runner();
  }

  private async drain() {
    const counts = await Promise.all(LANES.map((lane) => this.drainLane(lane)));
    return counts.reduce((a, b) => a + b, 0);
  }

  private async drainLane(lane: (typeof LANES)[number]) {
    let handled = 0;
    for (;;) {
      const lease = leaseEnd();
      const ids = await this.claim(lane, lease);
      if (!ids.length) return handled;
      await fewAtOnce(ids, lane.atOnce, (id) =>
        this.deliver(id, lease).catch((e: Error) =>
          this.logger.warn(`Delivery ${id} could not be saved: ${e.message}`),
        ),
      );
      handled += ids.length;
    }
  }

  private async claim(lane: (typeof LANES)[number], lease: Date): Promise<string[]> {
    // The app's clock throughout, which wrote next_attempt_at and the leases: the database's
    // may be a little behind and would leave a row made just now for the next sweep.
    const now = new Date();
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE notification_deliveries
         SET status = 'sending', locked_until = ${lease}, attempts = attempts + 1,
             updated_at = now()
       WHERE id IN (
         SELECT id FROM notification_deliveries
          WHERE channel::text = ${lane.channel}
            AND ((status = 'queued' AND next_attempt_at <= ${now})
                 OR (status = 'sending' AND locked_until < ${now}))
          ORDER BY next_attempt_at
          LIMIT ${lane.batch}
          FOR UPDATE SKIP LOCKED)
      RETURNING id`;
    return rows.map((r) => r.id);
  }

  /** Writes a result only while the row is still this worker's (same lease end). */
  private async settle(
    id: string,
    lease: Date,
    data: Prisma.NotificationDeliveryUpdateManyMutationInput,
  ) {
    const { count } = await this.prisma.notificationDelivery.updateMany({
      where: { id, status: 'sending', lockedUntil: lease },
      data,
    });
    if (!count) this.logger.warn(`Delivery ${id} was taken over before its result was saved`);
  }

  private async deliver(id: string, lease: Date) {
    const d = await this.prisma.notificationDelivery.findUnique({
      where: { id },
      include: {
        notification: { include: { user: { select: { phone: true, deletedAt: true } } } },
      },
    });
    if (!d || d.status !== 'sending' || d.lockedUntil?.getTime() !== lease.getTime()) return;
    if (tooLateToStart(lease)) {
      // Not started in time: give it back untouched for the next run.
      await this.settle(id, lease, {
        status: 'queued',
        lockedUntil: null,
        attempts: { decrement: 1 },
      });
      return;
    }
    const now = new Date();
    let out: Outcome;
    try {
      out =
        d.channel === 'push'
          ? await this.sendPush(d.notification, now)
          : await this.sendSms(d.notification, now);
    } catch (e) {
      out = { status: 'retry', why: (e as Error).message.slice(0, 200) };
    }
    if (out.status === 'sent') {
      await this.settle(id, lease, {
        status: 'sent',
        sentAt: now,
        lockedUntil: null,
        lastError: null,
      });
    } else if (out.status === 'skipped') {
      await this.settle(id, lease, { status: 'skipped', lockedUntil: null, lastError: out.why });
    } else {
      const next = d.attempts >= MAX_ATTEMPTS ? null : nextTry(d.attempts, now);
      await this.settle(
        id,
        lease,
        next
          ? { status: 'queued', nextAttemptAt: next, lockedUntil: null, lastError: out.why }
          : { status: 'failed', lockedUntil: null, lastError: out.why },
      );
    }
  }

  /** Every phone signed in to that app with a live session; a removed app's token is forgotten. */
  private async sendPush(n: Notification, now: Date): Promise<Outcome> {
    if (n.expiresAt && n.expiresAt <= now) return { status: 'skipped', why: 'expired' };
    const app = n.app as 'customer' | 'driver';
    const devices = await this.prisma.pushToken.findMany({
      where: { userId: n.userId, app, session: { revokedAt: null, expiresAt: { gt: now } } },
    });
    if (!devices.length) return { status: 'skipped', why: 'no_device' };
    const message: PushMessage = {
      title: n.title,
      body: n.body,
      eventId: eventIdOf(n.id),
      data: {
        eventId: eventIdOf(n.id),
        kind: n.kind,
        // The open app shows its own banner with the list's icon (D-084).
        icon: n.icon,
        ...(n.link ? { link: JSON.stringify(n.link) } : {}),
      },
      ...pushStyleOf(n.kind, await this.feel(n.userId, app)),
      expiresAt: n.expiresAt,
      // One slot per trip: the trip's newest step replaces the last one on the phone.
      ...pushSlotOf(n.kind, n.tripRef, n.dedupeKey),
    };
    let sent = 0;
    let errors = 0;
    let lastError = '';
    for (const device of devices) {
      try {
        const r = await this.push.send(
          { token: device.token, platform: device.platform, app },
          message,
        );
        if (r === 'sent') sent += 1;
        else
          await this.prisma.pushToken.delete({ where: { id: device.id } }).catch(() => undefined);
      } catch (e) {
        errors += 1;
        lastError = (e as Error).message.slice(0, 200);
      }
    }
    if (sent) return { status: 'sent' };
    if (errors) return { status: 'retry', why: lastError };
    return { status: 'skipped', why: 'no_device' };
  }

  /** The person's Sound and Vibration switches (Spec §21 E); on when unknown. */
  private async feel(userId: string, app: 'customer' | 'driver') {
    const where = { where: { userId }, select: { sound: true, vibration: true } } as const;
    const p =
      app === 'customer'
        ? await this.prisma.customerProfile.findUnique(where)
        : await this.prisma.driverProfile.findUnique(where);
    return p ?? { sound: true, vibration: true };
  }

  private async sendSms(
    n: Notification & { user: { phone: string | null; deletedAt: Date | null } },
    now: Date,
  ): Promise<Outcome> {
    if (!n.user.phone || n.user.deletedAt) return { status: 'skipped', why: 'no_phone' };
    if (n.expiresAt && n.expiresAt <= now) return { status: 'skipped', why: 'expired' };
    let text = n.smsText ?? n.body;
    if (text.includes(PIN_SLOT)) {
      const pin = await this.pinWhileAtPickup(n);
      if (!pin) return { status: 'skipped', why: 'trip_moved_on' };
      text = text.replace(PIN_SLOT, pin);
    }
    await this.sms.send(n.user.phone, text);
    return { status: 'sent' };
  }

  /**
   * D-098: the loading PIN for a caller's "driver is at your pickup" text, read when the
   * text is sent (it is never saved in the text). Null once the trip has moved on.
   */
  private async pinWhileAtPickup(n: Notification) {
    if (!n.tripRef) return null;
    const b = await this.prisma.booking.findFirst({
      where: { number: numberOf(n.tripRef), customerId: n.userId, status: 'arrived_pickup' },
      select: { pinEnc: true },
    });
    return b?.pinEnc ? this.crypto.decrypt(b.pinEnc).toString() : null;
  }
}
