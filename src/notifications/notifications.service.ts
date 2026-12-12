import { Injectable } from '@nestjs/common';
import { apiError } from '../common/api-error.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { NotificationsQueue } from './notifications.queue.js';
import {
  PUSH_ONLY,
  TOPIC_OF,
  wants,
  wantsTexts,
  type CustomerSwitches,
  type Draft,
  type DriverSwitches,
  type PhoneApp,
} from './notification.rules.js';

type Db = PrismaService | Prisma.TransactionClient;

export interface Notify {
  userId: string;
  app: PhoneApp;
  draft: Draft;
  /** The same key for the same person and app saves the news once. */
  dedupeKey?: string;
  /** Also send a text message (staff messages with "Text message" or "Both"). */
  sms?: boolean;
  /** Only a text, no app alert (staff messages with "Text message"). */
  smsOnly?: boolean;
  messageId?: string;
  /** The campaign it belongs to (D-062): its results are counted from these. */
  campaignId?: string;
  /** Not worth sending after this (a load offer). */
  expiresAt?: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The list keeps 90 days and shows the newest 50. */
const KEEP_DAYS = 90;
const SHOWN = 50;

/**
 * Notifications (D-056): saved in the same transaction as the change they tell about, then
 * sent by the job queue (push, text) and shown in the app's list. The switches in
 * Settings decide which alerts are sent; the list always keeps the news.
 */
@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: NotificationsQueue,
  ) {}

  /** Saves one notification and its deliveries. Null when it was already saved, or the person has no such account. */
  async notify(db: Db, n: Notify): Promise<string | null> {
    const [id] = await this.notifyMany(db, [n]);
    return id ?? null;
  }

  /** Saves many at once (staff messages); answers the ids saved. */
  async notifyMany(db: Db, list: Notify[]): Promise<string[]> {
    if (!list.length) return [];
    const switches = await this.switches(db, list);
    const rows = list.filter((n) => switches.has(`${n.app}:${n.userId}`));
    if (!rows.length) return [];
    // D-098: a customer not signed in to the app (a caller booked by phone) gets trip news
    // by text instead, in the text's own words.
    const callers = await this.notInApp(
      db,
      rows.filter((n) => n.app === 'customer' && n.draft.text && !n.sms && !n.smsOnly),
    );
    const textsCaller = (n: Notify) =>
      n.app === 'customer' && Boolean(n.draft.text) && callers.has(n.userId);
    const saved = await db.notification.createManyAndReturn({
      data: rows.map((n) => ({
        userId: n.userId,
        app: n.app,
        kind: n.draft.kind,
        topic: TOPIC_OF[n.draft.kind],
        title: n.draft.title,
        body: n.draft.body,
        smsText: textsCaller(n) ? n.draft.text : null,
        icon: n.draft.icon,
        link: (n.draft.link ?? undefined) as Prisma.InputJsonValue | undefined,
        dedupeKey: n.dedupeKey ?? null,
        messageId: n.messageId ?? null,
        campaignId: n.campaignId ?? null,
        expiresAt: n.expiresAt ?? null,
        tripRef: n.draft.trip ?? null,
      })),
      skipDuplicates: true,
      select: { id: true, userId: true, app: true, topic: true, dedupeKey: true },
    });
    const byKey = new Map(rows.map((n) => [`${n.app}:${n.userId}:${n.dedupeKey ?? ''}`, n]));
    const deliveries: Prisma.NotificationDeliveryCreateManyInput[] = [];
    for (const s of saved) {
      const app = s.app as PhoneApp;
      const n = byKey.get(`${app}:${s.userId}:${s.dedupeKey ?? ''}`);
      const sw = switches.get(`${app}:${s.userId}`) ?? null;
      const off = { status: 'skipped' as const, lastError: 'turned_off' };
      if (!n?.smsOnly)
        deliveries.push({
          notificationId: s.id,
          channel: 'push',
          ...(wants(app, s.topic, sw) ? {} : off),
        });
      if (n?.sms || n?.smsOnly || (n && textsCaller(n)))
        deliveries.push({
          notificationId: s.id,
          channel: 'sms',
          ...(wantsTexts(app, sw) ? {} : off),
        });
    }
    if (deliveries.length) await db.notificationDelivery.createMany({ data: deliveries });
    return saved.map((s) => s.id);
  }

  /** Of these customers, the ones with no live session in the customer app. */
  private async notInApp(db: Db, list: Notify[]) {
    const ids = [...new Set(list.map((n) => n.userId))];
    if (!ids.length) return new Set<string>();
    const signedIn = await db.session.findMany({
      where: {
        userId: { in: ids },
        app: 'customer',
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { userId: true },
      distinct: ['userId'],
    });
    const inApp = new Set(signedIn.map((x) => x.userId));
    return new Set(ids.filter((id) => !inApp.has(id)));
  }

  /** Ask the queue to send soon (call after the transaction that saved them). */
  kick() {
    void this.queue.kick();
  }

  /** The app's list, newest first. */
  list(userId: string, app: PhoneApp) {
    return this.prisma.notification.findMany({
      where: {
        userId,
        app,
        createdAt: { gte: new Date(Date.now() - KEEP_DAYS * 86_400_000) },
        // A text-only staff message is not an app notification; a load offer is push only.
        deliveries: { some: { channel: 'push' } },
        kind: { notIn: [...PUSH_ONLY] },
      },
      orderBy: { createdAt: 'desc' },
      take: SHOWN,
    });
  }

  /**
   * The person tapped this notification's app alert (D-075; the apps report it for
   * campaigns). Only the first tap is kept, so a repeat changes nothing. Another person's
   * notification, or one from the other app, is "not found".
   */
  async opened(userId: string, app: PhoneApp, id: string) {
    if (!UUID.test(id)) throw apiError(404, 'NOT_FOUND');
    const now = new Date();
    const { count } = await this.prisma.notification.updateMany({
      where: { id, userId, app, openedAt: null },
      data: { openedAt: now },
    });
    // A tapped alert has been read too (D-084).
    await this.prisma.notification.updateMany({
      where: { id, userId, app, readAt: null },
      data: { readAt: now },
    });
    if (!count && !(await this.prisma.notification.count({ where: { id, userId, app } })))
      throw apiError(404, 'NOT_FOUND');
    return { ok: true as const };
  }

  /**
   * Marks notifications as read (D-084): the ones named, or all of this person's in this
   * app when none are named (the list was opened). Others' notifications are left alone.
   */
  async markRead(userId: string, app: PhoneApp, ids?: string[]) {
    await this.prisma.notification.updateMany({
      where: { userId, app, readAt: null, ...(ids && { id: { in: ids } }) },
      data: { readAt: new Date() },
    });
    return { ok: true as const };
  }

  /**
   * A phone's push token, tied to this session: signing out or the session ending stops
   * push to it. A token moves to the newest session that sends it (one phone, one person).
   */
  async saveToken(
    auth: { userId: string; sessionId: string; app: PhoneApp },
    body: { token: string; platform: 'ios' | 'android' },
  ) {
    const data = {
      userId: auth.userId,
      app: auth.app,
      sessionId: auth.sessionId,
      platform: body.platform,
      lastSeenAt: new Date(),
    };
    await this.prisma.pushToken.upsert({
      where: { token: body.token },
      create: { ...data, token: body.token },
      update: data,
    });
    return { ok: true as const };
  }

  /** "Stop push on this phone" (also done by signing out). */
  async removeToken(auth: { sessionId: string }) {
    await this.prisma.pushToken.deleteMany({ where: { sessionId: auth.sessionId } });
    return { ok: true as const };
  }

  /** Each person's switches for the app; missing when they have no such account. */
  private async switches(db: Db, list: Notify[]) {
    const out = new Map<string, CustomerSwitches | DriverSwitches>();
    const customers = [...new Set(list.filter((n) => n.app === 'customer').map((n) => n.userId))];
    const drivers = [...new Set(list.filter((n) => n.app === 'driver').map((n) => n.userId))];
    if (customers.length)
      for (const c of await db.customerProfile.findMany({
        where: { userId: { in: customers }, user: { deletedAt: null } },
        select: { userId: true, tripAlerts: true, textMessages: true, offers: true, general: true },
      }))
        out.set(`customer:${c.userId}`, c);
    if (drivers.length)
      for (const d of await db.driverProfile.findMany({
        where: { userId: { in: drivers }, user: { deletedAt: null } },
        select: { userId: true, tripUpdates: true, general: true, promotions: true },
      }))
        out.set(`driver:${d.userId}`, d);
    return out;
  }
}
