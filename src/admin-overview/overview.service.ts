import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { adminStatusWhere, KEPT_FOR_STAFF } from '../bookings/bookings.service.js';
import { staffDriverName } from '../accounts/views.js';
import { tripNumber } from '../bookings/trip-number.js';
import { COMPLAINT_STATUSES, isOpenStatus } from '../complaints/complaints.rules.js';
import { PrismaService } from '../database/prisma.service.js';
import { WITH_DRIVER } from '../dispatch/dispatch.service.js';
import { LATER_CURRENT_MINUTES, minutesFor, roadKm } from '../dispatch/rules.js';
import { Prisma, type BookingStatus, type ComplaintStatus } from '../generated/prisma/client.js';
import { addDays, startOfDay, ymd } from '../money/ledger.rules.js';
import { PaymentsService } from '../money/payments.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { averageMinutes, byHour, daysSince, minutesSince } from './overview.rules.js';
import type { deskCounts, overview } from './overview.views.js';

type Overview = z.infer<typeof overview>;
type RunningStatus = Overview['running'][number]['status'];

const FINISHED = COMPLAINT_STATUSES.filter((s) => !isOpenStatus(s)) as ComplaintStatus[];

/** Trips under way on the overview: a load accepted up to the truck at the drop-off. */
const RUNNING: Partial<Record<BookingStatus, RunningStatus>> = {
  accepted: 'to_pickup',
  arrived_pickup: 'at_pickup',
  in_transit: 'on_the_way',
  arrived_dropoff: 'at_dropoff',
};
const RUNNING_ROWS = 10;

/**
 * AOverview "Today" (D-028): the day's numbers, what needs a person now and the trips
 * running. Every figure comes from the same data as its own page (Bookings, Payments,
 * Approvals, Complaints, Trucks), so the numbers agree.
 */
@Injectable()
export class OverviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentsService,
    private readonly settings: SettingsService,
  ) {}

  /** The sidebar badges: only the desks this person may see are counted. */
  async desk(permissions: readonly string[]): Promise<z.infer<typeof deskCounts>> {
    const [complaints, support, bookings] = await Promise.all([
      permissions.includes('complaints.view')
        ? this.prisma.complaint.count({ where: { status: { notIn: FINISHED }, assigneeId: null } })
        : null,
      permissions.includes('support.view')
        ? this.prisma.supportRequest.count({ where: { status: 'open' } })
        : null,
      permissions.includes('bookings.assign')
        ? this.prisma.booking.count({ where: KEPT_FOR_STAFF })
        : null,
    ]);
    return { complaints, support, bookings };
  }

  /** `staffId`: the viewer, whose own money changes are left out of "to approve" (D-032). */
  async today(staffId: string, now = new Date()): Promise<Overview> {
    const from = startOfDay(now);
    const to = addDays(from, 1);
    const today = { createdAt: { gte: from, lt: to } };
    const later = new Date(now.getTime() + LATER_CURRENT_MINUTES * 60_000);
    const day = ymd(now);
    const [
      total,
      delivered,
      hours,
      trucks,
      paid,
      waits,
      toApprove,
      oldest,
      noDriver,
      kept,
      openComplaints,
      urgentComplaints,
      papersEnding,
      running,
      moneyToApprove,
    ] = await Promise.all([
      this.prisma.booking.count({ where: today }),
      this.prisma.booking.count({ where: { ...today, ...adminStatusWhere('delivered') } }),
      this.prisma.$queryRaw<{ hour: number; n: bigint }[]>`
        SELECT extract(hour FROM created_at AT TIME ZONE 'UTC')::int AS hour, count(*) AS n
        FROM bookings WHERE created_at >= ${from} AND created_at < ${to} GROUP BY 1`,
      this.trucks(now, later),
      this.payments.list({ day, status: 'all', q: '', limit: 1 }),
      this.prisma.booking.findMany({
        where: { pickupAt: null, arrivedPickupAt: { gte: from, lt: to } },
        select: { createdAt: true, arrivedPickupAt: true },
      }),
      this.prisma.driverProfile.count({
        where: { approval: 'pending', user: { deletedAt: null } },
      }),
      this.prisma.driverProfile.findFirst({
        where: { approval: 'pending', user: { deletedAt: null } },
        orderBy: { submittedAt: 'asc' },
        select: { submittedAt: true },
      }),
      // Loads kept for staff are counted on their own line below, from any day.
      this.prisma.booking.findMany({
        where: { ...today, ...adminStatusWhere('no_driver'), NOT: KEPT_FOR_STAFF },
        select: { searchStartedAt: true },
        orderBy: { searchStartedAt: 'asc' },
      }),
      this.prisma.booking.findMany({
        where: KEPT_FOR_STAFF,
        select: { number: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.complaint.count({ where: { status: { notIn: FINISHED } } }),
      this.prisma.complaint.count({ where: { status: { notIn: FINISHED }, urgent: true } }),
      // As Trucks "Papers ending this week": approved drivers, today and the next 6 days.
      this.prisma.driverPaper.count({
        where: {
          endsOn: { gte: from, lte: addDays(from, 6) },
          driver: { approval: 'approved', user: { deletedAt: null } },
        },
      }),
      this.running(later),
      // Money changes over GH₵ 500 waiting for a second admin, leaving out the viewer's own.
      this.prisma.bookingAdjustment.count({
        where: { status: 'waiting_approval', requestedById: { not: staffId } },
      }),
    ]);
    return {
      date: day,
      bookings: { total, delivered },
      trucks,
      cash: {
        paidToDrivers: paid.summary.cash,
        ourFee: paid.summary.fee,
        feePct: paid.summary.feePct,
      },
      pickupWait: {
        averageMin: averageMinutes(
          waits.map((b) => b.arrivedPickupAt!.getTime() - b.createdAt.getTime()),
        ),
        // Settings "Pickup wait target" (D-064, D-066 follow-up).
        targetMin: (await this.settings.current()).pickupTargetMin,
      },
      byHour: byHour(new Map(hours.map((h) => [h.hour, Number(h.n)]))),
      needs: {
        toApprove,
        oldestWaitingDays: daysSince(oldest?.submittedAt ?? null, now),
        noDriver: noDriver.length,
        noDriverWaitMin: minutesSince(noDriver[0]?.searchStartedAt ?? null, now),
        keptForStaff: kept.length,
        keptWaitMin: minutesSince(kept[0]?.createdAt ?? null, now),
        keptOldest: kept[0] ? tripNumber(kept[0].number) : null,
        openComplaints,
        urgentComplaints,
        papersEndingThisWeek: papersEnding,
        moneyToApprove,
      },
      running,
    };
  }

  /**
   * Drivers online now, and those with a trip now (accepted up to delivered; a later load
   * from the hour before pickup). A blocked driver counts only while finishing a trip.
   */
  private async trucks(now: Date, later: Date) {
    const withDriver = Prisma.join(WITH_DRIVER.map((s) => Prisma.sql`${s}::"BookingStatus"`));
    const [row] = await this.prisma.$queryRaw<{ online: bigint; on_trip: bigint }[]>`
      WITH t AS (
        SELECT DISTINCT b.driver_id FROM bookings b
        WHERE b.driver_id IS NOT NULL AND b.status IN (${withDriver})
          AND (b.pickup_at IS NULL OR b.pickup_at <= ${later})
      )
      SELECT
        (SELECT count(*) FROM driver_presence p WHERE p.online
          AND (p.driver_id IN (SELECT driver_id FROM t)
            OR NOT EXISTS (SELECT 1 FROM account_blocks ab WHERE ab.user_id = p.driver_id
              AND ab.scope = 'driver' AND ab.lifted_at IS NULL
              AND (ab.until IS NULL OR ab.until > ${now})))) AS online,
        (SELECT count(*) FROM t) AS on_trip`;
    return { online: Number(row?.online ?? 0), onTrip: Number(row?.on_trip ?? 0) };
  }

  /** The newest trips under way, with the time left from the truck's last position. */
  private async running(later: Date): Promise<Overview['running']> {
    const rows = await this.prisma.booking.findMany({
      where: {
        status: { in: ['accepted', 'arrived_pickup', 'in_transit', 'arrived_dropoff'] },
        OR: [{ pickupAt: null }, { pickupAt: { lte: later } }],
      },
      orderBy: { acceptedAt: 'desc' },
      take: RUNNING_ROWS,
      include: {
        stops: { orderBy: { seq: 'asc' } },
        truckType: { select: { name: true } },
        driver: {
          select: {
            formerDriverName: true,
            driver: {
              select: {
                fullName: true,
                presence: { select: { online: true, lat: true, lng: true } },
              },
            },
          },
        },
      },
    });
    return rows.map((b) => {
      const status = RUNNING[b.status] ?? 'to_pickup';
      const pickup = b.stops[0];
      const dropoff = b.stops[b.stops.length - 1];
      const p = b.driver?.driver?.presence;
      const target = status === 'to_pickup' ? pickup : status === 'on_the_way' ? dropoff : null;
      const km =
        target && p?.online && p.lat != null && p.lng != null
          ? roadKm(
              { latitude: p.lat, longitude: p.lng },
              { latitude: target.lat, longitude: target.lng },
            )
          : 0;
      const place = (s?: { title: string; area: string | null }) => s?.area || s?.title || '';
      return {
        id: tripNumber(b.number),
        truck: b.truckType.name,
        route: `${place(pickup)} to ${place(dropoff)}`,
        driver: staffDriverName(b.driver),
        // At the pickup or the drop-off, or no position yet: nothing left to drive.
        minutesLeft: km ? minutesFor(km) : 0,
        status,
      };
    });
  }
}
