import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { staffDriverName } from '../accounts/views.js';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService, type AuditChange } from '../audit/audit.service.js';
import { tripNumber } from '../bookings/trip-number.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { ComplaintStatus, Prisma, Staff } from '../generated/prisma/client.js';
import { complaintUpdate } from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { LINK_SECONDS } from '../storage/storage.service.js';
import { ComplaintPhotosService } from './complaint-photos.service.js';
import {
  EARLIER_DAYS,
  isOpenStatus,
  KEEP_CATEGORIES,
  REOPEN_LABEL,
  SEND_BACK_LABEL,
  STATUS_LABEL,
  statusAction,
  stepsFor,
  TREND_DAYS,
  type PartyRoleName,
} from './complaints.rules.js';
import type {
  complaintCategory,
  complaintDetail,
  complaintList,
  complaintRow,
  ComplaintQuery,
  evidenceOpen,
  repeatIssues,
  StatusBody,
} from './complaints.schemas.js';
import { PERSON, personName, staffBlocked } from './people.js';
import { complaintDeletesOn } from '../retention/retention.rules.js';

type Tx = Prisma.TransactionClient;
type Row = z.infer<typeof complaintRow>;
type Detail = z.infer<typeof complaintDetail>;

const DAY = 86_400_000;
const FINISHED: ComplaintStatus[] = ['resolved', 'rejected', 'closed'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EARLIER_LIMIT = 50;

const ROW_INCLUDE = {
  from: PERSON,
  about: PERSON,
  category: { select: { label: true } },
  booking: { select: { number: true } },
  assignee: { select: { id: true, fullName: true } },
} satisfies Prisma.ComplaintInclude;
type RowData = Prisma.ComplaintGetPayload<{ include: typeof ROW_INCLUDE }>;

const DETAIL_INCLUDE = {
  ...ROW_INCLUDE,
  events: {
    orderBy: [{ at: 'asc' }, { id: 'asc' }],
    include: { staff: { select: { fullName: true } } },
  },
  messages: {
    orderBy: [{ at: 'asc' }, { id: 'asc' }],
    include: { staff: { select: { fullName: true } }, _count: { select: { photos: true } } },
  },
  notes: {
    orderBy: [{ at: 'asc' }, { id: 'asc' }],
    include: { staff: { select: { fullName: true } } },
  },
  _count: { select: { photos: true } },
  heldBy: { select: { fullName: true } },
  booking: {
    select: {
      number: true,
      createdAt: true,
      customerId: true,
      driverId: true,
      vehicleId: true,
      truckType: { select: { name: true } },
      vehicle: { select: { plate: true } },
      stops: { orderBy: { seq: 'asc' }, select: { title: true, area: true } },
      customer: PERSON,
    },
  },
} satisfies Prisma.ComplaintInclude;
type DetailData = Prisma.ComplaintGetPayload<{ include: typeof DETAIL_INCLUDE }>;

const party = (id: string, role: PartyRoleName, u: Parameters<typeof personName>[0]) => ({
  id,
  name: personName(u, role),
  role,
});

function rowOf(c: RowData): Row {
  return {
    id: c.id,
    reference: String(c.reference),
    from: party(c.fromId, c.fromRole, c.from),
    ...(c.aboutId && c.aboutRole && { about: party(c.aboutId, c.aboutRole, c.about) }),
    categoryId: c.categoryId,
    categoryLabel: c.category.label,
    title: c.title,
    ...(c.booking && { tripId: tripNumber(c.booking.number) }),
    status: c.status,
    urgent: c.urgent,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
    ...(c.assignee && { assignee: { id: c.assignee.id, name: c.assignee.fullName } }),
  };
}

/** Related ids for audit records: the people and the trip. */
export function relatedOf(c: {
  fromId: string;
  fromRole: PartyRoleName;
  aboutId: string | null;
  aboutRole: PartyRoleName | null;
  bookingId: string | null;
}) {
  const r: { customerId?: string; driverId?: string; bookingId?: string } = {};
  if (c.bookingId) r.bookingId = c.bookingId;
  for (const p of [
    { id: c.fromId, role: c.fromRole },
    c.aboutId && c.aboutRole ? { id: c.aboutId, role: c.aboutRole } : null,
  ])
    if (p?.role === 'customer') r.customerId ??= p.id;
    else if (p?.role === 'driver') r.driverId ??= p.id;
  return r;
}

const plateKey = (plate: string) => plate.replace(/[\s-]/g, '').toUpperCase();

/**
 * The admin complaints desk (Spec §19 B–F, D-018, D-036, D-060): the complaints customers
 * and drivers follow in their apps, seen from the team's side. Every action is written to
 * the audit log in the same transaction; answers to the person go out as notifications.
 */
@Injectable()
export class AdminComplaintsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly photos: ComplaintPhotosService,
  ) {}

  // ——— Reading ———

  async list(q: ComplaintQuery): Promise<z.infer<typeof complaintList>> {
    const and: Prisma.ComplaintWhereInput[] = [];
    if (q.status === 'open' || q.status === 'new') and.push({ status: { notIn: FINISHED } });
    if (q.status === 'new') and.push({ assigneeId: null });
    if (q.status === 'waiting') and.push({ status: 'awaiting_info' });
    if (q.status === 'escalated') and.push({ status: 'escalated' });
    if (q.status === 'finished') and.push({ status: { in: FINISHED } });
    if (q.category !== 'all') and.push({ categoryId: q.category });
    if (q.from !== 'all') and.push({ fromRole: q.from });
    const about = q.about.trim();
    if (about) and.push(UUID.test(about) ? { aboutId: about } : { id: { in: [] } });
    const words = q.q.trim();
    if (words) {
      const has = { contains: words, mode: 'insensitive' as const };
      const named: Prisma.UserWhereInput = {
        OR: [
          { customer: { fullName: has } },
          { customer: { businessName: has } },
          { driver: { fullName: has } },
        ],
      };
      const or: Prisma.ComplaintWhereInput[] = [
        { title: has },
        { category: { label: has } },
        { from: named },
        { about: named },
      ];
      if (/^\d{1,9}$/.test(words)) or.push({ reference: Number(words) });
      const trip = /^TX-?(\d{1,9})$/i.exec(words);
      if (trip) or.push({ booking: { number: Number(trip[1]) } });
      and.push({ OR: or });
    }
    const where = { AND: and };
    const [total, rows, counts] = await Promise.all([
      this.prisma.complaint.count({ where }),
      this.prisma.complaint.findMany({
        where,
        include: ROW_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: q.limit,
      }),
      this.counts(),
    ]);
    const aboutName = about && UUID.test(about) ? await this.nameOf(about) : undefined;
    return {
      rows: rows.map(rowOf),
      total,
      counts,
      ...(aboutName && { aboutName }),
    };
  }

  /** The overview numbers over open complaints. */
  private async counts() {
    const open = { status: { notIn: FINISHED } };
    const [all, urgent, waiting, escalated, unassigned] = await Promise.all([
      this.prisma.complaint.count({ where: open }),
      this.prisma.complaint.count({ where: { ...open, urgent: true } }),
      this.prisma.complaint.count({ where: { status: 'awaiting_info' } }),
      this.prisma.complaint.count({ where: { status: 'escalated' } }),
      this.prisma.complaint.count({ where: { ...open, assigneeId: null } }),
    ]);
    return { open: all, urgent, waiting, escalated, unassigned };
  }

  /** A person's name for "Complaints about …". */
  private async nameOf(userId: string) {
    const [seen, u] = await Promise.all([
      this.prisma.complaint.findFirst({ where: { aboutId: userId }, select: { aboutRole: true } }),
      this.prisma.user.findUnique({ where: { id: userId }, ...PERSON }),
    ]);
    if (!u) return undefined;
    const role = seen?.aboutRole ?? (u.driver ? 'driver' : 'customer');
    return personName(u, role);
  }

  /** The complaint's id from a uuid or the reference people quote ("1187"). */
  private async idOf(idOrRef: string) {
    const where: Prisma.ComplaintWhereInput | null = UUID.test(idOrRef)
      ? { id: idOrRef }
      : /^\d{1,9}$/.test(idOrRef)
        ? { reference: Number(idOrRef) }
        : null;
    const c = where ? await this.prisma.complaint.findFirst({ where, select: { id: true } }) : null;
    if (!c) throw apiError(404, 'NOT_FOUND');
    return c.id;
  }

  async detail(viewer: Staff, idOrRef: string): Promise<Detail> {
    const id = await this.idOf(idOrRef);
    const c = await this.prisma.complaint.findUniqueOrThrow({
      where: { id },
      include: DETAIL_INCLUDE,
    });
    const since = new Date(Date.now() - EARLIER_DAYS * DAY);
    const [trip, vehicle, earlier, handlers] = await Promise.all([
      this.tripOf(c),
      this.vehicleOf(c),
      c.aboutId
        ? this.prisma.complaint.findMany({
            where: { aboutId: c.aboutId, id: { not: c.id }, createdAt: { gt: since } },
            include: ROW_INCLUDE,
            orderBy: { createdAt: 'desc' },
            take: EARLIER_LIMIT,
          })
        : Promise.resolve([]),
      this.handlers(),
    ]);
    const flag = vehicle
      ? await this.prisma.vehicleFlag.findFirst({
          where: { vehicleId: vehicle.id, open: true },
          include: {
            createdBy: { select: { fullName: true } },
            complaint: { select: { reference: true } },
          },
        })
      : null;
    const nameOf = (sender: string, staff: { fullName: string } | null) =>
      sender === 'staff'
        ? (staff?.fullName ?? 'TON X')
        : sender === 'about' && c.aboutRole
          ? personName(c.about, c.aboutRole)
          : personName(c.from, c.fromRole);
    const deletesOn = complaintDeletesOn({
      finished: !isOpenStatus(c.status),
      held: !!c.heldAt,
      createdAt: c.createdAt,
      lastEventAt: c.events.at(-1)?.at,
      lastMessageAt: c.messages.at(-1)?.at,
    });
    return {
      ...rowOf(c),
      description: c.description,
      events: c.events.map((e) => ({
        status: e.status,
        at: e.at.toISOString(),
        ...(e.staff && { by: e.staff.fullName }),
        ...(e.note && { note: e.note }),
        ...(e.toPerson && { toPerson: true }),
      })),
      messages: c.messages.map((m) => ({
        id: m.id,
        from: m.sender,
        name: nameOf(m.sender, m.staff),
        ...(m.audience && { to: m.audience }),
        text: m.text,
        at: m.at.toISOString(),
        ...(m._count.photos > 0 && { photoCount: m._count.photos }),
      })),
      notes: c.notes.map((n) => ({
        id: n.id,
        by: n.staff?.fullName ?? 'TON X',
        at: n.at.toISOString(),
        text: n.text,
      })),
      evidence: { photos: c._count.photos, documents: 0 },
      ...(trip && { trip }),
      ...(flag &&
        vehicle && {
          truckFlag: {
            plate: vehicle.plate,
            reason: flag.reason,
            by: flag.createdBy?.fullName ?? 'TON X',
            at: flag.createdAt.toISOString(),
            ...(flag.complaint && { complaintRef: String(flag.complaint.reference) }),
          },
        }),
      earlier: earlier.map(rowOf),
      handlers,
      next: stepsFor(c.status, viewer.permissions),
      ...(c.heldAt && {
        hold: {
          by: c.heldBy?.fullName ?? 'TON X',
          at: c.heldAt.toISOString(),
          reason: c.holdReason ?? '',
        },
      }),
      ...(deletesOn && { deletesOn: deletesOn.toISOString() }),
      canHold: viewer.role === 'owner',
    };
  }

  private async tripOf(c: DetailData): Promise<Detail['trip']> {
    const b = c.booking;
    if (!b) return undefined;
    const [driver, driverBlocked, customerBlocked] = await Promise.all([
      b.driverId
        ? this.prisma.user.findUnique({
            where: { id: b.driverId },
            select: { formerDriverName: true, driver: { select: { fullName: true } } },
          })
        : null,
      staffBlocked(this.prisma, 'driver', b.driverId ? [b.driverId] : []),
      staffBlocked(this.prisma, 'customer', [b.customerId]),
    ]);
    const place = (s?: { title: string; area: string | null }) => s?.area || s?.title || '';
    return {
      id: tripNumber(b.number),
      route: `${place(b.stops[0])} to ${place(b.stops[b.stops.length - 1])}`,
      date: b.createdAt.toISOString(),
      truck: b.truckType.name,
      ...(b.driverId && {
        driver: {
          id: b.driverId,
          // After the driver deleted their account: the name kept for staff (D-081).
          name: staffDriverName(driver),
          plate: b.vehicle?.plate ?? '',
          blocked: driverBlocked.has(b.driverId),
        },
      }),
      customer: {
        id: b.customerId,
        name: personName(b.customer, 'customer'),
        blocked: customerBlocked.has(b.customerId),
      },
    };
  }

  /** The truck a complaint is about: the trip's truck, else the driver's own. */
  private async vehicleOf(c: {
    booking: { vehicleId: string | null } | null;
    fromId: string;
    fromRole: PartyRoleName;
    aboutId: string | null;
    aboutRole: PartyRoleName | null;
  }) {
    const vehicleId =
      c.booking?.vehicleId ??
      (c.aboutId && c.aboutRole === 'driver' ? await this.driverVehicle(c.aboutId) : null) ??
      (c.fromRole === 'driver' ? await this.driverVehicle(c.fromId) : null);
    return vehicleId
      ? this.prisma.vehicle.findUnique({
          where: { id: vehicleId },
          select: { id: true, plate: true },
        })
      : null;
  }

  private async driverVehicle(driverId: string) {
    const d = await this.prisma.driverProfile.findUnique({
      where: { userId: driverId },
      select: { vehicleId: true },
    });
    return d?.vehicleId ?? null;
  }

  /** Staff who may handle complaints, for "Assign to". */
  private async handlers() {
    const rows = await this.prisma.staff.findMany({
      where: { status: 'active', permissions: { has: 'complaints.handle' } },
      orderBy: { fullName: 'asc' },
      select: { id: true, fullName: true },
    });
    return rows.map((s) => ({ id: s.id, name: s.fullName }));
  }

  // ——— Changing ———

  /** Locks the complaint for a change and reads it fresh. */
  private async locked(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM complaints WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.complaint.findUniqueOrThrow({ where: { id }, include: ROW_INCLUDE });
  }

  private record(
    tx: Tx | PrismaService,
    staff: Staff,
    c: RowData,
    action: string,
    client: ClientInfo,
    extra: { reason?: string; changes?: AuditChange[]; security?: boolean; staffId?: string } = {},
  ) {
    return this.audit.write(
      {
        actor: staffActor(staff),
        action,
        category: 'complaint',
        resource: { type: 'complaint', id: c.id, name: String(c.reference) },
        outcome: 'success',
        source: 'admin_dashboard',
        reason: extra.reason,
        changes: extra.changes,
        security: extra.security,
        client,
        related: { ...relatedOf(c), ...(extra.staffId && { staffId: extra.staffId }) },
      },
      tx,
    );
  }

  /** Tells the person (and/or the person it is about) that support wrote. */
  private async tell(
    tx: Tx,
    c: RowData,
    to: 'person' | 'about' | 'both',
    text: string,
    key: string,
  ) {
    const list: { userId: string; app: PartyRoleName; theirs: boolean }[] = [];
    if (to !== 'about') list.push({ userId: c.fromId, app: c.fromRole, theirs: true });
    if (to !== 'person' && c.aboutId && c.aboutRole)
      list.push({ userId: c.aboutId, app: c.aboutRole, theirs: false });
    await this.notifications.notifyMany(
      tx,
      list.map((p) => ({
        userId: p.userId,
        app: p.app,
        draft: complaintUpdate({
          complaintId: c.id,
          reference: String(c.reference),
          text,
          to: p.app,
          theirs: p.theirs,
        }),
        dedupeKey: `complaint:${key}:${p.theirs ? 'person' : 'about'}`,
      })),
    );
  }

  async assign(staff: Staff, idOrRef: string, adminId: string, client: ClientInfo) {
    const id = await this.idOf(idOrRef);
    await this.prisma.$transaction(async (tx) => {
      const c = await this.locked(tx, id);
      if (!isOpenStatus(c.status)) throw apiError(409, 'FINISHED');
      const to = await tx.staff.findFirst({
        where: { id: adminId, status: 'active', permissions: { has: 'complaints.handle' } },
        select: { id: true, fullName: true },
      });
      if (!to) throw apiError(422, 'NOT_A_HANDLER');
      const now = new Date();
      await tx.complaint.update({
        where: { id },
        data: {
          assigneeId: to.id,
          updatedAt: now,
          ...(c.status === 'submitted' && {
            status: 'received',
            events: { create: { status: 'received', staffId: staff.id, at: now } },
          }),
        },
      });
      await this.record(tx, staff, c, 'complaint.assigned', client, {
        staffId: to.id,
        changes: [
          {
            field: 'assignee',
            label: 'Handled by',
            before: c.assignee?.fullName ?? 'Nobody',
            after: to.fullName,
          },
        ],
      });
    });
    return this.detail(staff, id);
  }

  async status(staff: Staff, idOrRef: string, body: StatusBody, client: ClientInfo) {
    const id = await this.idOf(idOrRef);
    const basedOn = new Date(body.basedOn).getTime();
    // An escalated complaint is for staff who may decide escalated complaints: the refusal
    // is a security record (written outside the change, which does not happen).
    const seen = await this.prisma.complaint.findUniqueOrThrow({ where: { id } });
    if (
      seen.updatedAt.getTime() === basedOn &&
      seen.status === 'escalated' &&
      !stepsFor(seen.status, staff.permissions).some((s) => s.to === body.to) &&
      staff.permissions.includes('complaints.handle') &&
      !staff.permissions.includes('complaints.escalated')
    ) {
      await this.audit.write({
        actor: staffActor(staff),
        action: 'access.denied',
        category: 'security',
        resource: { type: 'complaint', id, name: String(seen.reference) },
        outcome: 'denied',
        reason: 'Needs complaints.escalated',
        security: true,
        source: 'admin_dashboard',
        client,
        related: { staffId: staff.id },
      });
      throw apiError(403, 'NOT_ALLOWED');
    }
    await this.prisma.$transaction(async (tx) => {
      const c = await this.locked(tx, id);
      if (c.updatedAt.getTime() !== basedOn) throw apiError(409, 'CHANGED_SINCE');
      const step = stepsFor(c.status, staff.permissions).find((s) => s.to === body.to);
      if (!step) throw apiError(409, 'WRONG_STATUS', { status: c.status });
      const note = body.note?.trim();
      if (step.note !== 'none' && !note) throw apiError(422, 'NOTE_NEEDED');
      const toPerson = step.note === 'to_person';
      const now = new Date();
      await tx.complaint.update({
        where: { id },
        data: {
          status: body.to,
          assigneeId: c.assigneeId ?? staff.id,
          updatedAt: now,
          events: {
            create: {
              status: body.to,
              at: now,
              staffId: staff.id,
              note: note || null,
              toPerson,
            },
          },
        },
      });
      if (toPerson) {
        const m = await tx.complaintMessage.create({
          data: {
            complaintId: id,
            sender: 'staff',
            staffId: staff.id,
            audience: 'person',
            text: note!,
            at: now,
          },
        });
        await this.tell(tx, c, 'person', note!, m.id);
      }
      const changes: AuditChange[] = [
        {
          field: 'status',
          label: 'Status',
          before: STATUS_LABEL[c.status],
          after: STATUS_LABEL[body.to],
        },
      ];
      if (body.to === 'awaiting_info')
        changes.push({
          field: 'asked',
          label: 'Asked',
          before: null,
          after: personName(c.from, c.fromRole),
        });
      if (step.label === SEND_BACK_LABEL || step.label === REOPEN_LABEL)
        changes.push({ field: 'step', label: 'Step', before: null, after: step.label });
      await this.record(tx, staff, c, statusAction(step), client, {
        reason: note || undefined,
        changes,
      });
    });
    this.notifications.kick();
    return this.detail(staff, id);
  }

  async message(
    staff: Staff,
    idOrRef: string,
    body: { to: 'person' | 'about' | 'both'; text: string },
    client: ClientInfo,
  ) {
    const id = await this.idOf(idOrRef);
    await this.prisma.$transaction(async (tx) => {
      const c = await this.locked(tx, id);
      if (c.status === 'closed') throw apiError(409, 'FINISHED');
      const text = body.text.trim();
      if (!text) throw apiError(422, 'TEXT_NEEDED');
      if (body.to !== 'person' && !c.aboutId) throw apiError(422, 'NOBODY_THERE');
      const now = new Date();
      const m = await tx.complaintMessage.create({
        data: {
          complaintId: id,
          sender: 'staff',
          staffId: staff.id,
          audience: body.to,
          text,
          at: now,
        },
      });
      await tx.complaint.update({
        where: { id },
        data: { assigneeId: c.assigneeId ?? staff.id, updatedAt: now },
      });
      await this.tell(tx, c, body.to, text, m.id);
      const from = personName(c.from, c.fromRole);
      const about = c.aboutRole ? personName(c.about, c.aboutRole) : '';
      const who =
        body.to === 'person' ? from : body.to === 'about' ? about : `${from} and ${about}`;
      await this.record(tx, staff, c, 'complaint.message_sent', client, {
        changes: [{ field: 'to', label: 'Wrote to', before: null, after: who }],
      });
    });
    this.notifications.kick();
    return this.detail(staff, id);
  }

  async note(staff: Staff, idOrRef: string, textRaw: string, client: ClientInfo) {
    const id = await this.idOf(idOrRef);
    const text = textRaw.trim();
    if (!text) throw apiError(422, 'TEXT_NEEDED');
    await this.prisma.$transaction(async (tx) => {
      const c = await this.locked(tx, id);
      const now = new Date();
      await tx.complaintNote.create({
        data: { complaintId: id, staffId: staff.id, text, at: now },
      });
      await tx.complaint.update({ where: { id }, data: { updatedAt: now } });
      await this.record(tx, staff, c, 'complaint.note_added', client);
    });
    return this.detail(staff, id);
  }

  async level(staff: Staff, idOrRef: string, urgent: boolean, client: ClientInfo) {
    const id = await this.idOf(idOrRef);
    await this.prisma.$transaction(async (tx) => {
      const c = await this.locked(tx, id);
      if (c.urgent === urgent) return;
      await tx.complaint.update({ where: { id }, data: { urgent, updatedAt: new Date() } });
      await this.record(tx, staff, c, 'complaint.level_changed', client, {
        changes: [
          {
            field: 'urgent',
            label: 'Level',
            before: urgent ? 'Normal' : 'Urgent',
            after: urgent ? 'Urgent' : 'Normal',
          },
        ],
      });
    });
    return this.detail(staff, id);
  }

  /**
   * Legal hold (D-088): only an owner places or lifts it, with a reason; both are audit
   * records. Anyone else is refused with a security record. Placing it does not change
   * the complaint's status or `updatedAt`, so nobody's status change is turned away.
   */
  async hold(staff: Staff, idOrRef: string, on: boolean, reasonRaw: string, client: ClientInfo) {
    const id = await this.idOf(idOrRef);
    if (staff.role !== 'owner') {
      const seen = await this.prisma.complaint.findUniqueOrThrow({ where: { id } });
      await this.audit.write({
        actor: staffActor(staff),
        action: 'access.denied',
        category: 'security',
        resource: { type: 'complaint', id, name: String(seen.reference) },
        outcome: 'denied',
        reason: on ? 'Only an owner places a legal hold' : 'Only an owner lifts a legal hold',
        security: true,
        source: 'admin_dashboard',
        client,
        related: { staffId: staff.id },
      });
      throw apiError(403, 'NOT_ALLOWED');
    }
    const reason = reasonRaw.trim();
    if (!reason) throw apiError(422, 'REASON_NEEDED');
    await this.prisma.$transaction(async (tx) => {
      const c = await this.locked(tx, id);
      if (on && c.heldAt) throw apiError(409, 'ALREADY_HELD');
      if (!on && !c.heldAt) throw apiError(409, 'NOT_HELD');
      await tx.complaint.update({
        where: { id },
        data: on
          ? { heldAt: new Date(), heldById: staff.id, holdReason: reason, updatedAt: c.updatedAt }
          : { heldAt: null, heldById: null, holdReason: null, updatedAt: c.updatedAt },
      });
      await this.record(
        tx,
        staff,
        c,
        on ? 'complaint.hold_placed' : 'complaint.hold_lifted',
        client,
        {
          reason,
          changes: [
            {
              field: 'hold',
              label: 'Legal hold',
              before: on ? 'None' : 'Held',
              after: on ? 'Held' : 'None',
            },
          ],
        },
      );
    });
    return this.detail(staff, id);
  }

  /** Short-lived links to the photos; every opening is a security record (D-018). */
  async openEvidence(
    staff: Staff,
    idOrRef: string,
    client: ClientInfo,
  ): Promise<z.infer<typeof evidenceOpen>> {
    const id = await this.idOf(idOrRef);
    const c = await this.prisma.complaint.findUniqueOrThrow({
      where: { id },
      include: {
        ...ROW_INCLUDE,
        photos: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: { message: { select: { sender: true } } },
        },
      },
    });
    const from = personName(c.from, c.fromRole);
    const about = c.aboutRole ? personName(c.about, c.aboutRole) : from;
    const items = await Promise.all(
      c.photos.map(async (p, i) => {
        const url = await this.photos.link5(p.storageKey);
        return {
          id: p.id,
          kind: 'photo' as const,
          label: `Photo ${i + 1}`,
          from: p.message?.sender === 'about' ? about : from,
          at: p.createdAt.toISOString(),
          ...(url && { url }),
        };
      }),
    );
    await this.record(this.prisma, staff, c, 'complaint.evidence_viewed', client, {
      security: true,
      changes: [{ field: 'files', label: 'Files', before: null, after: String(items.length) }],
    });
    return { items, expiresAt: new Date(Date.now() + LINK_SECONDS * 1000).toISOString() };
  }

  // ——— Trucks ———

  async flagTruck(staff: Staff, idOrRef: string, reasonRaw: string, client: ClientInfo) {
    const id = await this.idOf(idOrRef);
    const c = await this.prisma.complaint.findUniqueOrThrow({
      where: { id },
      include: { ...ROW_INCLUDE, booking: { select: { number: true, vehicleId: true } } },
    });
    const vehicle = await this.vehicleOf(c);
    if (!vehicle) throw apiError(422, 'NO_TRUCK');
    const open = await this.prisma.vehicleFlag.findFirst({
      where: { vehicleId: vehicle.id, open: true },
    });
    if (open) throw apiError(409, 'ALREADY_FLAGGED');
    const reason = reasonRaw.trim();
    if (!reason) throw apiError(422, 'REASON_NEEDED');
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.vehicleFlag.create({
          data: { vehicleId: vehicle.id, reason, complaintId: id, createdById: staff.id },
        });
        await this.audit.write(
          {
            actor: staffActor(staff),
            action: 'vehicle.flagged',
            category: 'vehicle',
            resource: { type: 'truck', id: vehicle.id, name: vehicle.plate },
            outcome: 'success',
            source: 'admin_dashboard',
            reason,
            changes: [
              { field: 'flag', label: 'Flag', before: 'None', after: 'To be checked' },
              { field: 'complaint', label: 'Complaint', before: null, after: String(c.reference) },
            ],
            client,
            related: { ...relatedOf(c), vehicleId: vehicle.id },
          },
          tx,
        );
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw apiError(409, 'ALREADY_FLAGGED');
      throw e;
    }
    return this.detail(staff, id);
  }

  /** "Clear flag": the truck was checked. The flag is kept as history. */
  async clearFlag(staff: Staff, plate: string, client: ClientInfo) {
    const key = plateKey(plate);
    const flag = await this.prisma.vehicleFlag.findFirst({
      where: {
        open: true,
        vehicle: { OR: [{ activePlate: key }, { plate }, { plate: key }] },
      },
      include: { vehicle: { select: { id: true, plate: true } } },
      orderBy: { createdAt: 'desc' },
    });
    if (!flag) throw apiError(404, 'NOT_FOUND');
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.vehicleFlag.updateMany({
        where: { id: flag.id, open: true },
        data: { open: null, clearedAt: new Date(), clearedById: staff.id },
      });
      if (!count) throw apiError(404, 'NOT_FOUND');
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'vehicle.flag_cleared',
          category: 'vehicle',
          resource: { type: 'truck', id: flag.vehicle.id, name: flag.vehicle.plate },
          outcome: 'success',
          source: 'admin_dashboard',
          changes: [{ field: 'flag', label: 'Flag', before: 'To be checked', after: 'None' }],
          client,
          related: { vehicleId: flag.vehicle.id },
        },
        tx,
      );
    });
    return { plate: flag.vehicle.plate };
  }

  // ——— Repeat issues (Spec §19 E) ———

  async repeat(): Promise<z.infer<typeof repeatIssues>> {
    const now = Date.now();
    const since90 = new Date(now - EARLIER_DAYS * DAY);
    const since30 = new Date(now - TREND_DAYS * DAY);
    const [about, trend, categories] = await Promise.all([
      this.prisma.complaint.findMany({
        where: { aboutId: { not: null }, createdAt: { gt: since90 } },
        include: { about: PERSON, category: { select: { label: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.complaint.groupBy({
        by: ['categoryId'],
        where: { createdAt: { gt: since30 } },
        _count: { _all: true },
      }),
      this.prisma.complaintCategory.findMany(),
    ]);
    const byPerson = new Map<string, typeof about>();
    for (const c of about) byPerson.set(c.aboutId!, [...(byPerson.get(c.aboutId!) ?? []), c]);
    const repeated = [...byPerson.values()].filter((list) => list.length > 1);
    const blockedIds = {
      driver: await staffBlocked(
        this.prisma,
        'driver',
        repeated.filter((l) => l[0].aboutRole === 'driver').map((l) => l[0].aboutId!),
      ),
      customer: await staffBlocked(
        this.prisma,
        'customer',
        repeated.filter((l) => l[0].aboutRole === 'customer').map((l) => l[0].aboutId!),
      ),
    };
    const people = repeated
      .map((list) => {
        const first = list[0];
        const role = first.aboutRole!;
        const tally = new Map<string, number>();
        for (const c of list) tally.set(c.category.label, (tally.get(c.category.label) ?? 0) + 1);
        const top = [...tally].sort((a, b) => b[1] - a[1])[0][0];
        return {
          id: first.aboutId!,
          name: personName(first.about, role),
          role,
          total: list.length,
          open: list.filter((c) => isOpenStatus(c.status)).length,
          topCategory: top,
          lastAt: first.createdAt.toISOString(),
          blocked: blockedIds[role].has(first.aboutId!),
        };
      })
      .sort((a, b) => b.open - a.open || b.total - a.total);
    const catById = new Map(categories.map((c) => [c.id, c]));
    return {
      people,
      categories: trend
        .map((t) => ({
          label: catById.get(t.categoryId)?.label ?? t.categoryId,
          role: catById.get(t.categoryId)?.role ?? ('customer' as const),
          count: t._count._all,
        }))
        .sort((a, b) => b.count - a.count),
    };
  }

  // ——— Categories (Spec §19 C) ———

  async categories(): Promise<z.infer<typeof complaintCategory>[]> {
    const since = new Date(Date.now() - EARLIER_DAYS * DAY);
    const [rows, recent] = await Promise.all([
      this.prisma.complaintCategory.findMany({
        orderBy: [{ role: 'asc' }, { sortOrder: 'asc' }, { label: 'asc' }],
      }),
      this.prisma.complaint.groupBy({
        by: ['categoryId'],
        where: { createdAt: { gt: since } },
        _count: { _all: true },
      }),
    ]);
    const counts = new Map(recent.map((r) => [r.categoryId, r._count._all]));
    return rows.map((c) => ({
      id: c.id,
      role: c.role,
      label: c.label,
      urgent: c.urgent,
      hidden: c.hidden,
      recent: counts.get(c.id) ?? 0,
    }));
  }

  /** A new category, offered in the app before "Something else". */
  async addCategory(
    staff: Staff,
    body: { role: PartyRoleName; label: string; urgent: boolean },
    client: ClientInfo,
  ) {
    const label = body.label.trim().replace(/\s+/g, ' ');
    if (!label) throw apiError(422, 'LABEL_NEEDED');
    const labelKey = label.toLowerCase();
    if (
      await this.prisma.complaintCategory.findUnique({
        where: { role_labelKey: { role: body.role, labelKey } },
      })
    )
      throw apiError(409, 'NAME_TAKEN');
    const last = await this.prisma.complaintCategory.aggregate({
      where: { role: body.role, id: { notIn: [...KEEP_CATEGORIES] } },
      _max: { sortOrder: true },
    });
    const id = `${body.role === 'driver' ? 'd-' : ''}cat-${randomBytes(4).toString('hex')}`;
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.complaintCategory.create({
          data: {
            id,
            role: body.role,
            label,
            labelKey,
            urgent: body.urgent,
            sortOrder: (last._max.sortOrder ?? 0) + 10,
          },
        });
        await this.audit.write(
          {
            actor: staffActor(staff),
            action: 'complaint_category.added',
            category: 'administration',
            resource: { type: 'complaint-category', id, name: label },
            outcome: 'success',
            source: 'admin_dashboard',
            changes: [
              {
                field: 'role',
                label: 'App',
                before: null,
                after: body.role === 'driver' ? 'Driver app' : 'Customer app',
              },
              {
                field: 'urgent',
                label: 'Starts as',
                before: null,
                after: body.urgent ? 'Urgent' : 'Normal',
              },
            ],
            client,
          },
          tx,
        );
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw apiError(409, 'NAME_TAKEN');
      throw e;
    }
    return this.categories();
  }

  async changeCategory(
    staff: Staff,
    id: string,
    body: { urgent?: boolean; hidden?: boolean },
    client: ClientInfo,
  ) {
    const c = await this.prisma.complaintCategory.findUnique({ where: { id } });
    if (!c) throw apiError(404, 'NOT_FOUND');
    if (body.hidden && KEEP_CATEGORIES.has(c.id)) throw apiError(409, 'KEEP_OTHER');
    const changes: AuditChange[] = [];
    const data: Prisma.ComplaintCategoryUpdateInput = {};
    if (body.urgent !== undefined && body.urgent !== c.urgent) {
      changes.push({
        field: 'urgent',
        label: 'Starts as',
        before: c.urgent ? 'Urgent' : 'Normal',
        after: body.urgent ? 'Urgent' : 'Normal',
      });
      data.urgent = body.urgent;
    }
    if (body.hidden !== undefined && body.hidden !== c.hidden) {
      changes.push({
        field: 'hidden',
        label: 'In the app',
        before: c.hidden ? 'Hidden' : 'Shown',
        after: body.hidden ? 'Hidden' : 'Shown',
      });
      data.hidden = body.hidden;
    }
    if (changes.length)
      await this.prisma.$transaction(async (tx) => {
        await tx.complaintCategory.update({ where: { id }, data });
        await this.audit.write(
          {
            actor: staffActor(staff),
            action: 'complaint_category.changed',
            category: 'administration',
            resource: { type: 'complaint-category', id, name: c.label },
            outcome: 'success',
            source: 'admin_dashboard',
            changes,
            client,
          },
          tx,
        );
      });
    return this.categories();
  }
}
