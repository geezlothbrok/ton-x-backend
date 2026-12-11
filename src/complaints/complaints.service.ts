import { Injectable } from '@nestjs/common';
import { customerActor, driverActor } from '../accounts/views.js';
import { AuditService } from '../audit/audit.service.js';
import { tripNumber } from '../bookings/trip-number.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import { ComplaintPhotosService, type Owner } from './complaint-photos.service.js';
import {
  ANSWERED_NOTE,
  infoRequestOf,
  phoneEvents,
  phoneMessages,
  photosText,
  STATUS_LABEL,
  titleOf,
  tripLabelOf,
} from './complaints.rules.js';
import type {
  CreateComplaintBody,
  PersonMessageBody,
  PhoneComplaint,
} from './complaints.schemas.js';
import { PERSON, personName } from './people.js';

/** New complaints per person per hour, and messages per person per hour. */
const COMPLAINTS_PER_HOUR = 5;
const MESSAGES_PER_HOUR = 30;
/** The newest complaints a person's list shows. */
const LIST_LIMIT = 100;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const PHONE_INCLUDE = {
  category: { select: { label: true } },
  booking: {
    select: {
      number: true,
      createdAt: true,
      pickupAt: true,
      stops: { orderBy: { seq: 'asc' }, select: { title: true, area: true } },
    },
  },
  events: { orderBy: [{ at: 'asc' }, { id: 'asc' }] },
  messages: {
    orderBy: [{ at: 'asc' }, { id: 'asc' }],
    include: { _count: { select: { photos: true } } },
  },
  _count: { select: { photos: true } },
} satisfies Prisma.ComplaintInclude;

type PhoneRow = Prisma.ComplaintGetPayload<{ include: typeof PHONE_INCLUDE }>;

/** A complaint as the person who sent it sees it (customer `features/support/types.ts`). */
export function phoneView(c: PhoneRow): PhoneComplaint {
  const b = c.booking;
  const first = b?.stops[0];
  const last = b?.stops[b.stops.length - 1];
  const place = (s?: { title: string; area: string | null }) => s?.area || s?.title || '';
  return {
    id: c.id,
    reference: String(c.reference),
    categoryId: c.categoryId,
    categoryLabel: c.category.label,
    title: c.title,
    description: c.description,
    ...(b && {
      tripId: tripNumber(b.number),
      tripLabel: tripLabelOf(place(first), place(last), b.pickupAt ?? b.createdAt),
    }),
    status: c.status,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
    events: phoneEvents(c.events),
    ...(infoRequestOf(c.status, c.events) && { infoRequest: infoRequestOf(c.status, c.events) }),
    photoCount: c._count.photos,
    messages: phoneMessages(
      c.messages.map((m) => ({
        id: m.id,
        sender: m.sender,
        audience: m.audience,
        text: m.text,
        at: m.at,
        photoCount: m._count.photos,
      })),
    ),
  };
}

/**
 * Complaints in the phone apps (Spec §19 C–D, D-018, D-060). A person only ever sees their
 * own complaints, in the app they sent them from; anyone else's is "not found".
 */
@Injectable()
export class ComplaintsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly photos: ComplaintPhotosService,
    private readonly limits: RateLimitService,
  ) {}

  /** The categories the app offers (hidden ones are not offered). */
  async categories(app: Owner['app']) {
    const rows = await this.prisma.complaintCategory.findMany({
      where: { role: app, hidden: false },
      orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
    });
    return rows.map((c) => ({ id: c.id, label: c.label }));
  }

  async list(owner: Owner) {
    const rows = await this.prisma.complaint.findMany({
      where: { fromId: owner.userId, fromRole: owner.app },
      include: PHONE_INCLUDE,
      orderBy: { updatedAt: 'desc' },
      take: LIST_LIMIT,
    });
    return rows.map(phoneView);
  }

  async one(owner: Owner, id: string) {
    return phoneView(await this.own(owner, id));
  }

  private async own(
    owner: Owner,
    id: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    if (!UUID.test(id)) throw apiError(404, 'NOT_FOUND');
    const c = await db.complaint.findFirst({
      where: { id, fromId: owner.userId, fromRole: owner.app },
      include: PHONE_INCLUDE,
    });
    if (!c) throw apiError(404, 'NOT_FOUND');
    return c;
  }

  private async actor(owner: Owner, db: Prisma.TransactionClient) {
    const u = await db.user.findUnique({ where: { id: owner.userId }, ...PERSON });
    const name = personName(u, owner.app);
    return owner.app === 'customer'
      ? customerActor(owner.userId, name)
      : driverActor(owner.userId, name);
  }

  /** CReport "Send report". The first status is `submitted`. */
  async create(owner: Owner, body: CreateComplaintBody, client: ClientInfo) {
    const hit = await this.limits.hit(`complaint:${owner.userId}`, COMPLAINTS_PER_HOUR, 3600);
    if (!hit.allowed)
      throw apiError(429, 'TOO_MANY_REQUESTS', { retryAfterSec: hit.retryAfterSec });
    const category = await this.prisma.complaintCategory.findUnique({
      where: { id: body.categoryId },
    });
    if (!category || category.role !== owner.app || category.hidden)
      throw apiError(422, 'UNKNOWN_CATEGORY');
    const trip = body.tripId ? await this.tripOf(owner, body.tripId) : null;
    const about =
      trip &&
      (owner.app === 'customer'
        ? trip.driverId && { id: trip.driverId, role: 'driver' as const }
        : { id: trip.customerId, role: 'customer' as const });
    const aboutOther = about && about.id !== owner.userId ? about : null;

    const id = await this.prisma.$transaction(async (tx) => {
      const c = await tx.complaint.create({
        data: {
          fromId: owner.userId,
          fromRole: owner.app,
          aboutId: aboutOther?.id ?? null,
          aboutRole: aboutOther?.role ?? null,
          categoryId: category.id,
          title: titleOf(body.description),
          description: body.description,
          bookingId: trip?.id ?? null,
          urgent: category.urgent,
          events: { create: { status: 'submitted' } },
        },
      });
      await this.photos.declare(tx, c.id, null, body.photos);
      await this.audit.write(
        {
          actor: await this.actor(owner, tx),
          action: 'complaint.submitted',
          category: 'complaint',
          resource: { type: 'complaint', id: c.id, name: String(c.reference) },
          outcome: 'success',
          source: owner.app === 'customer' ? 'customer_app' : 'driver_app',
          changes: [{ field: 'category', label: 'Category', before: null, after: category.label }],
          client,
          related: this.related(owner, aboutOther, trip?.id),
        },
        tx,
      );
      return c.id;
    });
    return this.one(owner, id);
  }

  /** A trip the person was on, in the app they are using ("TX-20501"). */
  private async tripOf(owner: Owner, tripId: string) {
    const m = /^TX-(\d{1,9})$/.exec(tripId);
    const b = m
      ? await this.prisma.booking.findFirst({
          where: {
            number: Number(m[1]),
            ...(owner.app === 'customer'
              ? { customerId: owner.userId }
              : { driverId: owner.userId }),
          },
          select: { id: true, customerId: true, driverId: true },
        })
      : null;
    if (!b) throw apiError(422, 'UNKNOWN_TRIP');
    return b;
  }

  private related(
    owner: Owner,
    about: { id: string; role: 'customer' | 'driver' } | null,
    bookingId?: string | null,
  ) {
    const r: { customerId?: string; driverId?: string; bookingId?: string } = {};
    if (bookingId) r.bookingId = bookingId;
    for (const p of [{ id: owner.userId, role: owner.app }, about])
      if (p?.role === 'customer') r.customerId ??= p.id;
      else if (p?.role === 'driver') r.driverId ??= p.id;
    return r;
  }

  /**
   * A message (and photos) from the person. Answering a request for information moves the
   * complaint back to review.
   */
  async message(owner: Owner, id: string, body: PersonMessageBody) {
    const c = await this.own(owner, id);
    if (c.status === 'closed') throw apiError(409, 'CLOSED');
    const photos = [...new Map(body.photos.map((p) => [p.id, p])).values()];
    if (!body.text && !photos.length) throw apiError(422, 'TEXT_NEEDED');
    const hit = await this.limits.hit(`complaint-msg:${owner.userId}`, MESSAGES_PER_HOUR, 3600);
    if (!hit.allowed)
      throw apiError(429, 'TOO_MANY_REQUESTS', { retryAfterSec: hit.retryAfterSec });
    await this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ status: string }[]>`
        SELECT status::text FROM complaints WHERE id = ${c.id}::uuid FOR UPDATE`;
      if (row?.status === 'closed') throw apiError(409, 'CLOSED');
      const m = await tx.complaintMessage.create({
        data: {
          complaintId: c.id,
          sender: 'person',
          text: body.text || photosText(photos.length),
        },
      });
      await this.photos.declare(tx, c.id, m.id, photos);
      const answered = row?.status === 'awaiting_info';
      await tx.complaint.update({
        where: { id: c.id },
        data: {
          updatedAt: new Date(),
          ...(answered && {
            status: 'under_review',
            events: { create: { status: 'under_review', note: ANSWERED_NOTE, toPerson: true } },
          }),
        },
      });
    });
    return this.one(owner, c.id);
  }

  /** "Close request": the person ends it (any time before it is closed). */
  async close(owner: Owner, id: string, client: ClientInfo) {
    const c = await this.own(owner, id);
    if (c.status === 'closed') throw apiError(409, 'CLOSED');
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.complaint.updateMany({
        where: { id: c.id, status: { not: 'closed' } },
        data: { status: 'closed', updatedAt: new Date() },
      });
      if (!count) throw apiError(409, 'CLOSED');
      await tx.complaintEvent.create({ data: { complaintId: c.id, status: 'closed' } });
      await this.audit.write(
        {
          actor: await this.actor(owner, tx),
          action: 'complaint.closed',
          category: 'complaint',
          resource: { type: 'complaint', id: c.id, name: String(c.reference) },
          outcome: 'success',
          source: owner.app === 'customer' ? 'customer_app' : 'driver_app',
          changes: [
            {
              field: 'status',
              label: 'Status',
              before: STATUS_LABEL[c.status],
              after: 'Closed',
            },
          ],
          client,
          related: this.related(
            owner,
            c.aboutId && c.aboutRole ? { id: c.aboutId, role: c.aboutRole } : null,
            c.bookingId,
          ),
        },
        tx,
      );
    });
    return this.one(owner, c.id);
  }
}
