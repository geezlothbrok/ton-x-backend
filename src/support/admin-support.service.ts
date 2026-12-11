import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService, type AuditChange } from '../audit/audit.service.js';
import { tripNumber } from '../bookings/trip-number.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PERSON, personName } from '../complaints/people.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma, Staff } from '../generated/prisma/client.js';
import { supportReply } from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import {
  AFTER_REPLY,
  maskedPhone,
  replyError,
  requestKey,
  STATUS_LABEL,
  statusChange,
  tripSearch,
} from './support.rules.js';
import type { SupportQuery, supportList, supportRequest, supportRow } from './support.schemas.js';

type Tx = Prisma.TransactionClient;
type Row = z.infer<typeof supportRow>;
type Detail = z.infer<typeof supportRequest>;

/** The newest messages a request page shows. */
const DETAIL_MESSAGES = 500;

const ROW_INCLUDE = {
  user: PERSON,
  booking: { select: { number: true } },
  messages: {
    where: { sender: 'staff' },
    orderBy: [{ at: 'desc' }, { id: 'desc' }],
    take: 1,
    select: { staff: { select: { fullName: true } } },
  },
} satisfies Prisma.SupportRequestInclude;
type RowData = Prisma.SupportRequestGetPayload<{ include: typeof ROW_INCLUDE }>;

const DETAIL_INCLUDE = {
  user: { select: { phone: true, ...PERSON.select } },
  booking: {
    select: {
      number: true,
      createdAt: true,
      pickupAt: true,
      stops: { orderBy: { seq: 'asc' }, select: { title: true, area: true } },
    },
  },
  closedBy: { select: { fullName: true } },
  messages: {
    orderBy: [{ at: 'desc' }, { id: 'desc' }],
    take: DETAIL_MESSAGES,
    include: { staff: { select: { fullName: true } } },
  },
} satisfies Prisma.SupportRequestInclude;

const STAFF_NAME_GONE = 'TON X';

type RowBase = Omit<RowData, 'messages' | 'booking'> & { booking: { number: number } | null };

function rowOf(r: RowBase, lastStaff: string | undefined): Row {
  return {
    id: r.id,
    reference: r.reference,
    from: { id: r.userId, name: personName(r.user, r.role), role: r.role },
    about: r.about,
    ...(r.booking && { tripId: tripNumber(r.booking.number) }),
    createdAt: r.createdAt.toISOString(),
    lastAt: r.lastAt.toISOString(),
    status: r.status,
    urgent: r.urgent,
    ...(lastStaff !== undefined && { lastStaff }),
  };
}

const staffName = (m: { staff: { fullName: string } | null } | undefined) =>
  m && (m.staff?.fullName ?? STAFF_NAME_GONE);

/** Related ids for audit records: the person and the trip. */
const relatedOf = (r: {
  userId: string;
  role: 'customer' | 'driver';
  bookingId: string | null;
}) => ({
  ...(r.role === 'customer' ? { customerId: r.userId } : { driverId: r.userId }),
  ...(r.bookingId && { bookingId: r.bookingId }),
});

/**
 * The admin Support desk (ASupport, ATicket; D-038): the questions customers and drivers send
 * from the apps' support chat. Replies, closing, reopening and level changes are written to
 * the audit log in the same transaction (the message text stays in the request); a reply
 * reaches the person in the app's chat and as a `support_reply` notification.
 */
@Injectable()
export class AdminSupportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  // ——— Reading ———

  async list(q: SupportQuery): Promise<z.infer<typeof supportList>> {
    const role: Prisma.SupportRequestWhereInput = q.from === 'all' ? {} : { role: q.from };
    const and: Prisma.SupportRequestWhereInput[] = [{ status: q.status }, role];
    const words = q.q.trim();
    if (words) {
      const has = { contains: words, mode: 'insensitive' as const };
      const or: Prisma.SupportRequestWhereInput[] = [
        { about: has },
        {
          user: {
            OR: [
              { customer: { fullName: has } },
              { customer: { businessName: has } },
              { driver: { fullName: has } },
            ],
          },
        },
      ];
      if (/^\d{1,9}$/.test(words)) or.push({ reference: Number(words) });
      const trip = tripSearch(words);
      if (trip !== null) or.push({ booking: { number: trip } });
      and.push({ OR: or });
    }
    const where = { AND: and };
    // Open: urgent first, then the longest waiting. Waiting and closed: the newest first.
    const orderBy: Prisma.SupportRequestOrderByWithRelationInput[] =
      q.status === 'open'
        ? [{ urgent: 'desc' }, { lastAt: 'asc' }, { id: 'asc' }]
        : [{ lastAt: 'desc' }, { id: 'desc' }];
    const [total, rows, grouped] = await Promise.all([
      this.prisma.supportRequest.count({ where }),
      this.prisma.supportRequest.findMany({
        where,
        include: ROW_INCLUDE,
        orderBy,
        skip: q.offset,
        take: q.limit,
      }),
      this.prisma.supportRequest.groupBy({ by: ['status'], where: role, _count: { _all: true } }),
    ]);
    const counts = { open: 0, waiting: 0, closed: 0 };
    for (const g of grouped) counts[g.status] = g._count._all;
    return { rows: rows.map((r) => rowOf(r, staffName(r.messages[0]))), total, counts };
  }

  /** The request's id from a uuid or the number people quote ("2001"). */
  private async idOf(idOrRef: string) {
    const key = requestKey(idOrRef);
    const r = key
      ? await this.prisma.supportRequest.findFirst({ where: key, select: { id: true } })
      : null;
    if (!r) throw apiError(404, 'NOT_FOUND');
    return r.id;
  }

  async detail(idOrRef: string): Promise<Detail> {
    const id = await this.idOf(idOrRef);
    const r = await this.prisma.supportRequest.findUniqueOrThrow({
      where: { id },
      include: DETAIL_INCLUDE,
    });
    const messages = r.messages.reverse();
    const b = r.booking;
    const place = (s?: { title: string; area: string | null }) => s?.area || s?.title || '';
    return {
      ...rowOf(r, staffName(messages.findLast((m) => m.sender === 'staff'))),
      messages: messages.map((m) => ({
        id: m.id,
        from: m.sender,
        ...(m.sender === 'staff' && { staff: m.staff?.fullName ?? STAFF_NAME_GONE }),
        text: m.text,
        at: m.at.toISOString(),
      })),
      phone: maskedPhone(r.user.phone),
      ...(b && {
        trip: {
          id: tripNumber(b.number),
          route: `${place(b.stops[0])} to ${place(b.stops[b.stops.length - 1])}`,
          date: (b.pickupAt ?? b.createdAt).toISOString(),
        },
      }),
      ...(r.status === 'closed' &&
        r.closedAt && {
          closed: { by: r.closedBy?.fullName ?? STAFF_NAME_GONE, at: r.closedAt.toISOString() },
        }),
    };
  }

  // ——— Changing ———

  /** Locks the request for a change and reads it fresh. */
  private async locked(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM support_requests WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.supportRequest.findUniqueOrThrow({ where: { id }, include: { user: PERSON } });
  }

  private record(
    tx: Tx,
    staff: Staff,
    r: { reference: number; userId: string; role: 'customer' | 'driver'; bookingId: string | null },
    action: string,
    client: ClientInfo,
    changes: AuditChange[],
  ) {
    return this.audit.write(
      {
        actor: staffActor(staff),
        action,
        category: 'support',
        resource: { type: 'support-request', id: String(r.reference), name: String(r.reference) },
        outcome: 'success',
        source: 'admin_dashboard',
        changes,
        client,
        related: relatedOf(r),
      },
      tx,
    );
  }

  /** "Send reply": the person sees it in the app's chat and gets a notification. */
  async reply(staff: Staff, idOrRef: string, textRaw: string, client: ClientInfo) {
    const id = await this.idOf(idOrRef);
    const text = textRaw.trim();
    if (!text) throw apiError(422, 'TEXT_NEEDED');
    await this.prisma.$transaction(async (tx) => {
      const r = await this.locked(tx, id);
      const no = replyError(r.status);
      if (no) throw apiError(409, no);
      const now = new Date();
      const m = await tx.supportMessage.create({
        data: { requestId: id, sender: 'staff', staffId: staff.id, text, at: now },
      });
      await tx.supportRequest.update({
        where: { id },
        data: { status: AFTER_REPLY, lastAt: now },
      });
      await this.notifications.notify(tx, {
        userId: r.userId,
        app: r.role,
        draft: supportReply({ text, to: r.role }),
        dedupeKey: `support:${m.id}`,
      });
      await this.record(tx, staff, r, 'support.replied', client, [
        { field: 'to', label: 'Wrote to', before: null, after: personName(r.user, r.role) },
      ]);
    });
    this.notifications.kick();
    return this.detail(id);
  }

  /** "Close request" / "Reopen request". */
  async status(staff: Staff, idOrRef: string, to: 'open' | 'closed', client: ClientInfo) {
    const id = await this.idOf(idOrRef);
    await this.prisma.$transaction(async (tx) => {
      const r = await this.locked(tx, id);
      const next = statusChange(r.status, to);
      if ('error' in next) throw apiError(409, next.error);
      await tx.supportRequest.update({
        where: { id },
        data:
          next.status === 'closed'
            ? { status: 'closed', closedAt: new Date(), closedById: staff.id }
            : { status: next.status, closedAt: null, closedById: null },
      });
      await this.record(
        tx,
        staff,
        r,
        to === 'closed' ? 'support.closed' : 'support.reopened',
        client,
        [
          {
            field: 'status',
            label: 'Status',
            before: STATUS_LABEL[r.status],
            after: STATUS_LABEL[next.status],
          },
        ],
      );
    });
    return this.detail(id);
  }

  /** "Mark urgent" / "Mark normal". Asking for the level it already has changes nothing. */
  async level(staff: Staff, idOrRef: string, urgent: boolean, client: ClientInfo) {
    const id = await this.idOf(idOrRef);
    await this.prisma.$transaction(async (tx) => {
      const r = await this.locked(tx, id);
      if (r.urgent === urgent) return;
      await tx.supportRequest.update({ where: { id }, data: { urgent } });
      await this.record(tx, staff, r, 'support.level_changed', client, [
        {
          field: 'urgent',
          label: 'Level',
          before: urgent ? 'Normal' : 'Urgent',
          after: urgent ? 'Urgent' : 'Normal',
        },
      ]);
    });
    return this.detail(id);
  }
}
