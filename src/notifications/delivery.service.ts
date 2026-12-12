import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { oneRunAtATime } from '../common/one-run.js';
import { numberOf } from '../bookings/trip-number.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaService } from '../database/prisma.service.js';
import { SmsSender } from '../sms/sms.module.js';
import type { Notification } from '../generated/prisma/client.js';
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

/** A claimed delivery is someone's to send for this long; then another worker may take it. */
const LEASE_S = 60;
const BATCH = 50;

type Outcome =
  { status: 'sent' } | { status: 'skipped'; why: string } | { status: 'retry'; why: string };

/**
 * Sends the deliveries the notifications service saved (D-056): claims a batch with
 * `FOR UPDATE SKIP LOCKED` so two workers never take the same one, sends each, and writes
 * the result to the delivery log. A failure is tried again after 30 s, 2 min, 10 min and
 * 1 hour, then marked failed.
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
    let handled = 0;
    for (;;) {
      const ids = await this.claim();
      if (!ids.length) return handled;
      for (const id of ids) {
        await this.deliver(id).catch((e: Error) =>
          this.logger.warn(`Delivery ${id} could not be saved: ${e.message}`),
        );
        handled += 1;
      }
    }
  }

  private async claim(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE notification_deliveries
         SET status = 'sending', locked_until = now() + make_interval(secs => ${LEASE_S}),
             attempts = attempts + 1, updated_at = now()
       WHERE id IN (
         SELECT id FROM notification_deliveries
          -- The app's clock, which wrote next_attempt_at: the database's may be a little
          -- behind and would leave a row made just now for the next sweep.
          WHERE (status = 'queued' AND next_attempt_at <= ${new Date()})
             OR (status = 'sending' AND locked_until < now())
          ORDER BY next_attempt_at
          LIMIT ${BATCH}
          FOR UPDATE SKIP LOCKED)
      RETURNING id`;
    return rows.map((r) => r.id);
  }

  private async deliver(id: string) {
    const d = await this.prisma.notificationDelivery.findUnique({
      where: { id },
      include: {
        notification: { include: { user: { select: { phone: true, deletedAt: true } } } },
      },
    });
    if (!d || d.status !== 'sending') return;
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
      await this.prisma.notificationDelivery.update({
        where: { id },
        data: { status: 'sent', sentAt: now, lockedUntil: null, lastError: null },
      });
    } else if (out.status === 'skipped') {
      await this.prisma.notificationDelivery.update({
        where: { id },
        data: { status: 'skipped', lockedUntil: null, lastError: out.why },
      });
    } else {
      const next = d.attempts >= MAX_ATTEMPTS ? null : nextTry(d.attempts, now);
      await this.prisma.notificationDelivery.update({
        where: { id },
        data: next
          ? { status: 'queued', nextAttemptAt: next, lockedUntil: null, lastError: out.why }
          : { status: 'failed', lockedUntil: null, lastError: out.why },
      });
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
