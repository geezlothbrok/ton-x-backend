import { Injectable } from '@nestjs/common';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { tripNumber } from '../bookings/trip-number.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { COMPLAINT_STATUSES, isOpenStatus } from '../complaints/complaints.rules.js';
import { PrismaService } from '../database/prisma.service.js';
import { DispatchService, WITH_DRIVER } from '../dispatch/dispatch.service.js';
import { PresenceService } from '../dispatch/presence.service.js';
import { LATER_CURRENT_MINUTES } from '../dispatch/rules.js';
import {
  Prisma,
  type ComplaintStatus,
  type PaperKind,
  type Staff,
  type TruckCategory,
} from '../generated/prisma/client.js';
import { DriverMoneyService } from '../money/driver-money.service.js';
import { driverBlocked, driverUnblocked } from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { COUNTED_RATING_SQL } from '../money/score.rules.js';
import { isoDay, PAPER_INFO } from '../registration/papers.js';
import {
  BLOCK_DAYS,
  blockEnd,
  driverPaperState,
  driverStatus,
  latestComplaintLine,
  LENGTH,
  LENGTH_NAME,
  LENGTH_WORDS,
  likeEscape,
  plateSearch,
  scoreOf,
  type BlockLengthName,
  type DriverStatusName,
  type StatusFilter,
} from './admin-drivers.rules.js';
import type { driverDetail, driverList } from './admin-drivers.views.js';
import type { z } from 'zod';

type Detail = z.infer<typeof driverDetail>;

const FINISHED = COMPLAINT_STATUSES.filter((s) => !isOpenStatus(s)) as ComplaintStatus[];

/** The four papers ADriver lists; the selfie and registration are checked once, at approval. */
const LISTED_PAPERS = [
  { id: 'ghana-card', kind: 'ghana_card' },
  { id: 'licence', kind: 'licence' },
  { id: 'roadworthy', kind: 'roadworthy' },
  { id: 'insurance', kind: 'insurance' },
] as const satisfies readonly { id: keyof typeof PAPER_INFO; kind: PaperKind }[];

/** A staff block on the driver side in force now (the one eligibility and going online read). */
const activeDriverBlock = (now = new Date()) => ({
  scope: 'driver' as const,
  liftedAt: null,
  OR: [{ until: null }, { until: { gt: now } }],
});

export interface DriverListQuery {
  status: StatusFilter;
  truck: 'all' | TruckCategory;
  q: string;
  limit: number;
}

interface ListRow {
  id: string;
  name: string | null;
  truck: string | null;
  plate: string | null;
  status: DriverStatusName;
  trips: bigint;
  score: number | null;
  total: bigint;
}

/**
 * The admin Drivers pages (ADrivers, ADriver, ABlock; D-030). Approved drivers only: those
 * still registering or waiting are on Approvals.
 */
@Injectable()
export class AdminDriversService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly dispatch: DispatchService,
    private readonly presence: PresenceService,
    private readonly money: DriverMoneyService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
  ) {}

  /** ADrivers: on a trip, online, offline, blocked, then most trips first (D-030). */
  async list(q: DriverListQuery): Promise<z.infer<typeof driverList>> {
    const now = new Date();
    const later = new Date(now.getTime() + LATER_CURRENT_MINUTES * 60_000);
    const withDriver = Prisma.join(WITH_DRIVER.map((s) => Prisma.sql`${s}::"BookingStatus"`));
    const where: Prisma.Sql[] = [];
    if (q.status === 'online') where.push(Prisma.sql`status IN ('on_trip', 'online')`);
    else if (q.status !== 'all') where.push(Prisma.sql`status = ${q.status}`);
    if (q.truck !== 'all') where.push(Prisma.sql`category = ${q.truck}`);
    const text = q.q.trim();
    if (text) {
      const name = Prisma.sql`name ILIKE ${`%${likeEscape(text)}%`}`;
      const plate = plateSearch(text);
      where.push(plate ? Prisma.sql`(${name} OR plate_key LIKE ${`%${plate}%`})` : name);
    }
    const filter = where.length ? Prisma.sql`WHERE ${Prisma.join(where, ' AND ')}` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<ListRow[]>`
      WITH d AS (
        SELECT dp.user_id AS id, dp.full_name AS name, tt.name AS truck,
          tt.category::text AS category, v.plate,
          regexp_replace(upper(coalesce(v.plate, '')), '[^A-Z0-9]', '', 'g') AS plate_key,
          CASE
            WHEN EXISTS (SELECT 1 FROM account_blocks ab WHERE ab.user_id = dp.user_id
              AND ab.scope = 'driver' AND ab.lifted_at IS NULL
              AND (ab.until IS NULL OR ab.until > ${now})) THEN 'blocked'
            WHEN EXISTS (SELECT 1 FROM bookings b WHERE b.driver_id = dp.user_id
              AND b.status IN (${withDriver})
              AND (b.pickup_at IS NULL OR b.pickup_at <= ${later})) THEN 'on_trip'
            WHEN coalesce(pr.online, false) THEN 'online'
            ELSE 'offline'
          END AS status
        FROM driver_profiles dp
        JOIN users u ON u.id = dp.user_id
        LEFT JOIN vehicles v ON v.id = dp.vehicle_id
        LEFT JOIN truck_types tt ON tt.id = v.truck_type_id
        LEFT JOIN driver_presence pr ON pr.driver_id = dp.user_id
        WHERE dp.approval = 'approved' AND u.deleted_at IS NULL
      ), f AS (
        SELECT d.*,
          (SELECT count(*) FROM bookings b WHERE b.driver_id = d.id AND b.status = 'completed')
            AS trips
        FROM d ${filter}
      )
      SELECT f.id, f.name, f.truck, f.plate, f.status, f.trips,
        (SELECT avg(r.stars)::float8 FROM ratings r
          WHERE r.reviewee_id = f.id AND r.direction = 'customer_to_driver'
            AND ${Prisma.raw(COUNTED_RATING_SQL)}) AS score,
        count(*) OVER () AS total
      FROM f
      ORDER BY CASE f.status WHEN 'on_trip' THEN 0 WHEN 'online' THEN 1 WHEN 'offline' THEN 2
        ELSE 3 END, f.trips DESC, f.name, f.id
      LIMIT ${q.limit}`;
    return {
      // The limit is at least 1, so no rows means none match.
      total: rows.length ? Number(rows[0].total) : 0,
      rows: rows.map((r) => ({
        id: r.id,
        name: r.name ?? 'Driver',
        truck: r.truck ?? '',
        plate: r.plate ?? '',
        score: scoreOf(r.score) ?? 0,
        trips: Number(r.trips),
        status: r.status,
      })),
    };
  }

  /** ADriver. */
  async detail(id: string): Promise<Detail> {
    const now = new Date();
    const d = await this.prisma.driverProfile.findFirst({
      where: { userId: id, approval: 'approved', user: { deletedAt: null } },
      include: {
        user: {
          select: {
            phone: true,
            blocks: {
              where: activeDriverBlock(now),
              orderBy: { createdAt: 'desc' },
              take: 1,
              include: { createdBy: { select: { fullName: true } } },
            },
          },
        },
        vehicle: {
          include: {
            truckType: true,
            flags: {
              where: { open: true },
              include: {
                createdBy: { select: { fullName: true } },
                complaint: { select: { reference: true } },
              },
            },
          },
        },
        papers: { select: { paper: true, endsOn: true } },
        renewals: { where: { status: 'waiting' }, select: { paper: true } },
        presence: { select: { online: true } },
      },
    });
    if (!d) throw apiError(404, 'NOT_FOUND');
    const aboutDriver = { aboutId: id, aboutRole: 'driver' as const, status: { notIn: FINISHED } };
    const [trip, trips, earnings, openComplaints, latest] = await Promise.all([
      this.dispatch.currentTrip(this.prisma, id),
      this.prisma.booking.count({ where: { driverId: id, status: 'completed' } }),
      this.money.earnings(id, now),
      this.prisma.complaint.count({ where: aboutDriver }),
      this.prisma.complaint.findFirst({
        where: aboutDriver,
        orderBy: { createdAt: 'desc' },
        select: { category: { select: { label: true } } },
      }),
    ]);
    const [block] = d.user.blocks;
    const v = d.vehicle;
    const [flag] = v?.flags ?? [];
    const waiting = new Set(d.renewals.map((r) => r.paper));
    const name = d.fullName ?? 'Driver';
    return {
      id,
      name,
      phone: d.user.phone ?? '',
      status: driverStatus({
        blocked: Boolean(block),
        onTrip: Boolean(trip),
        online: Boolean(d.presence?.online),
      }),
      ...(trip && { tripId: tripNumber(trip.number) }),
      // No ratings yet, or no finished or cancelled trips yet: 0 (the page shows "New" and
      // a dash while the driver has no trips).
      score: earnings.score.rating ?? 0,
      trips,
      completedPct: earnings.score.completedPct ?? 0,
      // Settings "Completed target for drivers" (D-064, D-066 follow-up).
      completedTargetPct: (await this.settings.current()).completedTargetPct,
      earnedLast7Days: earnings.keep,
      complaints: {
        open: openComplaints,
        ...(latest && { latest: latestComplaintLine(latest.category.label) }),
      },
      truck: {
        type: v?.truckType.name ?? '',
        ...(v?.truckType.art && { art: v.truckType.art }),
        plate: v?.plate ?? '',
        canCarry: v?.truckType.canCarry ?? '',
      },
      papers: LISTED_PAPERS.map((p) => {
        const paper = d.papers.find((x) => x.paper === p.kind);
        // The Ghana Card's end date is not tracked.
        const endsOn = PAPER_INFO[p.id].dated ? (paper?.endsOn ?? null) : null;
        return {
          id: p.id,
          title: PAPER_INFO[p.id].title,
          endsOn: isoDay(endsOn),
          state: driverPaperState(endsOn, waiting.has(p.kind), now),
        };
      }),
      ...(block && {
        block: {
          length: LENGTH_NAME[block.length],
          until: block.until?.toISOString() ?? null,
          reason: block.reason,
          by: block.createdBy.fullName,
          at: block.createdAt.toISOString(),
        },
      }),
      ...(flag &&
        v && {
          truckFlag: {
            plate: v.plate,
            reason: flag.reason,
            by: flag.createdBy?.fullName ?? 'TON X',
            at: flag.createdAt.toISOString(),
            ...(flag.complaint && { complaintRef: String(flag.complaint.reference) }),
          },
        }),
    };
  }

  /**
   * ABlock. Writes a staff block on the driver side (`account_blocks`, scope `driver`): the
   * one eligibility, offers, manual dispatch and going online already read, so the driver
   * gets no new loads from now on. An open offer counts as skipped.
   *
   * A trip under way is not cancelled (D-030: "a trip already running finishes"; D-018:
   * blocking never cancels a trip silently). The driver stays online until it ends, so the
   * customer keeps seeing the truck and the cash can be confirmed; the audit record names
   * the trip. With no trip the driver goes offline now. Loads booked for later that the
   * driver already took stay with them: staff change the driver on ADispatch if needed.
   */
  async block(
    staff: Staff,
    id: string,
    length: BlockLengthName,
    reasonRaw: string,
    client: ClientInfo,
  ): Promise<Detail> {
    const reason = reasonRaw.trim();
    if (!reason) throw apiError(422, 'REASON_NEEDED');
    const now = new Date();
    const trip = await this.prisma.$transaction(async (tx) => {
      // One block at a time: hold the driver's row while checking.
      const found = await tx.$queryRaw<{ full_name: string | null; vehicle_id: string | null }[]>`
        SELECT d.full_name, d.vehicle_id FROM driver_profiles d JOIN users u ON u.id = d.user_id
        WHERE d.user_id = ${id}::uuid AND d.approval = 'approved' AND u.deleted_at IS NULL
        FOR UPDATE OF d`;
      if (!found.length) throw apiError(404, 'NOT_FOUND');
      if (await tx.accountBlock.findFirst({ where: { userId: id, ...activeDriverBlock(now) } })) {
        throw apiError(409, 'ALREADY_BLOCKED');
      }
      const until = blockEnd(length, now);
      const saved = await tx.accountBlock.create({
        data: {
          userId: id,
          scope: 'driver',
          length: LENGTH[length],
          reason,
          until,
          createdById: staff.id,
        },
      });
      // The driver hears it at once, also with the app closed: how long, never the reason.
      await this.notifications.notify(tx, {
        userId: id,
        app: 'driver',
        draft: driverBlocked({ until, days: BLOCK_DAYS[length] }),
        dedupeKey: `driver_blocked:${saved.id}`,
      });
      const running = await this.dispatch.currentTrip(tx, id);
      const name = found[0]?.full_name ?? undefined;
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'driver.blocked',
          category: 'account',
          resource: { type: 'driver', id, name },
          outcome: 'success',
          reason,
          source: 'admin_dashboard',
          changes: [
            {
              field: 'status',
              label: 'Status',
              before: 'Active',
              after: `Blocked ${LENGTH_WORDS[length]}`,
            },
            ...(running
              ? [
                  {
                    field: 'trip',
                    label: 'Trip under way',
                    before: null,
                    after: `${tripNumber(running.number)} finishes`,
                  },
                ]
              : []),
          ],
          client,
          related: {
            driverId: id,
            staffId: staff.id,
            ...(found[0]?.vehicle_id && { vehicleId: found[0].vehicle_id }),
            ...(running && { bookingId: running.id }),
          },
        },
        tx,
      );
      return running;
    });
    this.notifications.kick();
    // After the block is saved, so no new offer can reach the driver in between.
    if (trip) await this.dispatch.skipOpenOffer(id);
    else await this.presence.takeOffline(id);
    return this.detail(id);
  }

  /** "Unblock driver": the driver comes back offline and goes online in the app (D-030). */
  async unblock(staff: Staff, id: string, client: ClientInfo): Promise<Detail> {
    const before = await this.detail(id);
    const told = await this.prisma.$transaction(async (tx) => {
      const active = await tx.accountBlock.findMany({
        where: { userId: id, ...activeDriverBlock() },
        select: { id: true },
      });
      const lifted = await tx.accountBlock.updateMany({
        where: { id: { in: active.map((b) => b.id) }, liftedAt: null },
        data: { liftedAt: new Date(), liftedById: staff.id },
      });
      if (lifted.count === 0) return false;
      await this.notifications.notify(tx, {
        userId: id,
        app: 'driver',
        draft: driverUnblocked(),
        dedupeKey: `driver_unblocked:${active[0].id}`,
      });
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'driver.unblocked',
          category: 'account',
          resource: { type: 'driver', id, name: before.name },
          outcome: 'success',
          ...(before.block && { reason: `Block was: ${before.block.reason}` }),
          source: 'admin_dashboard',
          changes: [{ field: 'status', label: 'Status', before: 'Blocked', after: 'Active' }],
          client,
          related: { driverId: id, staffId: staff.id },
        },
        tx,
      );
      return true;
    });
    if (told) this.notifications.kick();
    return this.detail(id);
  }
}
