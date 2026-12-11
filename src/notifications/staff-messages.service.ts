import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma, Staff, StaffMessage } from '../generated/prisma/client.js';
import { staffMessage, type PhoneApp } from './notification.rules.js';
import { NotificationsService } from './notifications.service.js';
import type { MessageBody, recipientsView, sentMessageView } from './notifications.schemas.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TITLE_MAX = 50;
const BODY_MAX = 500;

const CHANNEL_WORDS = { app: 'App alert', sms: 'Text message', both: 'App alert and text' };

const n = (v: number) => v.toLocaleString('en-GB');

/**
 * Messages from staff to drivers and customers (AMessages; D-037, D-056). One notification
 * per person, sent by the notification queue: "App alert" by push and the app's list, "Text
 * message" by SMS, or both. Customers who turned text messages off get no text.
 */
@Injectable()
export class StaffMessagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  async recipients(to?: string): Promise<z.infer<typeof recipientsView>> {
    const [drivers_online, all_drivers, all_customers, one] = await Promise.all([
      this.prisma.driverPresence.count({ where: ONLINE }),
      this.prisma.driverProfile.count({ where: DRIVERS }),
      this.prisma.customerProfile.count({ where: CUSTOMERS }),
      to ? this.person(to) : Promise.resolve(undefined),
    ]);
    if (to && !one) throw apiError(404, 'NOT_FOUND');
    return {
      drivers_online,
      all_drivers,
      all_customers,
      ...(one && { one: { id: one.id, name: one.name, role: one.role } }),
    };
  }

  async list(): Promise<z.infer<typeof sentMessageView>[]> {
    const rows = await this.prisma.staffMessage.findMany({
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { sentBy: { select: { fullName: true } } },
    });
    return rows.map(viewOf);
  }

  async send(staff: Staff, body: MessageBody, client: ClientInfo) {
    const title = body.title.trim();
    const text = body.body.trim();
    if (!title || title.length > TITLE_MAX) throw apiError(422, 'INVALID', { field: 'title' });
    if (!text || text.length > BODY_MAX) throw apiError(422, 'INVALID', { field: 'body' });
    const one = body.audience === 'one' ? await this.person(body.to ?? '') : undefined;
    if (body.audience === 'one' && !one) throw apiError(404, 'NOT_FOUND');

    const people: { userId: string; app: PhoneApp }[] = one
      ? [{ userId: one.id, app: one.role }]
      : await this.audienceOf(body.audience as Exclude<MessageBody['audience'], 'one'>);
    const count = people.length;
    // Many more people than staff saw (drivers came online): ask again.
    if (count > body.expectedCount * 1.2 + 5) throw apiError(409, 'COUNT_CHANGED', { count });
    const label = one
      ? one.name
      : body.audience === 'drivers_online'
        ? `${n(count)} ${count === 1 ? 'driver' : 'drivers'} online`
        : body.audience === 'all_drivers'
          ? count === 1
            ? 'The only driver'
            : `All ${n(count)} drivers`
          : count === 1
            ? 'The only customer'
            : `All ${n(count)} customers`;

    const saved = await this.prisma.$transaction(
      async (tx) => {
        const m = await tx.staffMessage.create({
          data: {
            audience: body.audience,
            toUserId: one?.id ?? null,
            label,
            channel: body.channel,
            title,
            body: text,
            count,
            sentById: staff.id,
          },
          include: { sentBy: { select: { fullName: true } } },
        });
        const draft = staffMessage({ title, body: text });
        for (let i = 0; i < people.length; i += 1000)
          await this.notifications.notifyMany(
            tx,
            people.slice(i, i + 1000).map((p) => ({
              ...p,
              draft,
              messageId: m.id,
              dedupeKey: `message:${m.id}`,
              sms: body.channel === 'both',
              smsOnly: body.channel === 'sms',
            })),
          );
        await this.audit.write(
          {
            actor: staffActor(staff),
            action: 'message.sent',
            category: 'administration',
            resource: { type: 'message', id: m.id, name: title },
            outcome: 'success',
            reason: `Sent "${title}" to ${label}`,
            changes: [
              { field: 'channel', label: 'Sent as', after: CHANNEL_WORDS[body.channel] },
              { field: 'count', label: 'People', after: String(count) },
            ],
            source: 'admin_dashboard',
            client,
            ...(one && {
              related: one.role === 'driver' ? { driverId: one.id } : { customerId: one.id },
            }),
          },
          tx,
        );
        return m;
      },
      { timeout: 60_000 },
    );
    this.notifications.kick();
    return viewOf(saved);
  }

  /** A driver or customer by user id (the driver side first, as the page opens from Drivers). */
  private async person(id: string) {
    if (!UUID.test(id)) return undefined;
    const d = await this.prisma.driverProfile.findFirst({
      where: { userId: id, user: { deletedAt: null } },
      select: { userId: true, fullName: true },
    });
    if (d) return { id, name: d.fullName ?? 'Driver', role: 'driver' as const };
    const c = await this.prisma.customerProfile.findFirst({
      where: { userId: id, user: { deletedAt: null } },
      select: { userId: true, fullName: true },
    });
    return c ? { id, name: c.fullName ?? 'Customer', role: 'customer' as const } : undefined;
  }

  private async audienceOf(a: 'drivers_online' | 'all_drivers' | 'all_customers') {
    if (a === 'drivers_online')
      return (
        await this.prisma.driverPresence.findMany({ where: ONLINE, select: { driverId: true } })
      ).map((p) => ({ userId: p.driverId, app: 'driver' as const }));
    if (a === 'all_drivers')
      return (
        await this.prisma.driverProfile.findMany({ where: DRIVERS, select: { userId: true } })
      ).map((p) => ({ userId: p.userId, app: 'driver' as const }));
    return (
      await this.prisma.customerProfile.findMany({ where: CUSTOMERS, select: { userId: true } })
    ).map((p) => ({ userId: p.userId, app: 'customer' as const }));
  }
}

const ONLINE = {
  online: true,
  driver: { approval: 'approved', user: { deletedAt: null } },
} satisfies Prisma.DriverPresenceWhereInput;
const DRIVERS = {
  approval: 'approved',
  user: { deletedAt: null },
} satisfies Prisma.DriverProfileWhereInput;
const CUSTOMERS = { user: { deletedAt: null } } satisfies Prisma.CustomerProfileWhereInput;

function viewOf(m: StaffMessage & { sentBy: { fullName: string } | null }) {
  return {
    id: m.id,
    audience: m.audience,
    audienceLabel: m.label,
    channel: m.channel,
    title: m.title,
    body: m.body,
    count: m.count,
    by: m.sentBy?.fullName ?? 'Removed staff',
    at: m.createdAt.toISOString(),
  };
}
