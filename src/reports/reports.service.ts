import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import type { ClientInfo } from '../common/client-info.js';
import { csvText } from '../common/csv.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Staff } from '../generated/prisma/client.js';
import { toCedis } from '../pricing/money.js';
import { CATEGORIES } from '../trucks/truck-types.service.js';
import {
  cancelReasons,
  PERIOD_WORDS,
  periodRange,
  reportRows,
  ROUTES_SHOWN,
  type ReportPeriod,
} from './reports.rules.js';
import type { report } from './reports.views.js';

type Report = z.infer<typeof report>;

/**
 * AReports (D-037). Every figure is counted from the bookings table with the definitions
 * the other pages use, so the numbers agree: a booking counts on the day it was made (as the
 * Overview and Bookings), "delivered" is delivered, completed or disputed (Bookings), a
 * route is the pickup area to the drop-off area (Overview "Trips running"), and the pickup
 * wait is from booking to the driver at the pickup for trips booked for now (Overview).
 */
@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async report(period: ReportPeriod, now = new Date()): Promise<Report> {
    const { from, to } = periodRange(period, now);
    const [categories, reasons, routes] = await Promise.all([
      this.prisma.$queryRaw<{ category: string; n: bigint }[]>`
        SELECT t.category::text AS category, count(*) AS n
        FROM bookings b JOIN truck_types t ON t.id = b.truck_type_id
        WHERE b.created_at >= ${from} AND b.created_at <= ${to}
        GROUP BY 1`,
      this.prisma.$queryRaw<{ code: string | null; n: bigint }[]>`
        SELECT cancel_reason AS code, count(*) AS n FROM bookings
        WHERE status = 'cancelled_by_customer'
          AND cancelled_at >= ${from} AND cancelled_at <= ${to}
        GROUP BY 1`,
      this.prisma.$queryRaw<
        { a: string; z: string; n: bigint; fare_p: number; wait_s: number | null }[]
      >`
        WITH t AS (
          SELECT b.total_p, b.created_at, b.pickup_at, b.arrived_pickup_at,
            (SELECT COALESCE(NULLIF(s.area, ''), s.title) FROM booking_stops s
              WHERE s.booking_id = b.id ORDER BY s.seq ASC LIMIT 1) AS a,
            (SELECT COALESCE(NULLIF(s.area, ''), s.title) FROM booking_stops s
              WHERE s.booking_id = b.id ORDER BY s.seq DESC LIMIT 1) AS z
          FROM bookings b
          WHERE b.created_at >= ${from} AND b.created_at <= ${to}
            AND b.status IN ('delivered', 'completed', 'disputed')
        )
        SELECT a, z, count(*) AS n, avg(total_p)::float8 AS fare_p,
          (avg(extract(epoch FROM arrived_pickup_at - created_at))
            FILTER (WHERE pickup_at IS NULL AND arrived_pickup_at IS NOT NULL))::float8 AS wait_s
        FROM t GROUP BY a, z
        ORDER BY n DESC, a, z
        LIMIT ${ROUTES_SHOWN}`,
    ]);
    const counts = new Map(categories.map((c) => [c.category, Number(c.n)]));
    return {
      period,
      from: from.toISOString(),
      to: to.toISOString(),
      byCategory: CATEGORIES.map((c) => ({
        category: c.id,
        label: c.name,
        bookings: counts.get(c.id) ?? 0,
      })),
      cancelReasons: cancelReasons(reasons.map((r) => ({ code: r.code, count: Number(r.n) }))),
      routes: routes.map((r) => ({
        route: `${r.a ?? ''} to ${r.z ?? ''}`,
        trips: Number(r.n),
        averageFare: toCedis(Math.round(r.fare_p)),
        // No trip booked for now on this route: no wait to average (0, as the Overview).
        averageWaitMin: r.wait_s === null ? 0 : Math.round(r.wait_s / 60),
      })),
    };
  }

  /** "Download report": the three sections as CSV, recorded in the audit log. */
  async csv(staff: Staff, period: ReportPeriod, client: ClientInfo): Promise<string> {
    const r = await this.report(period);
    await this.audit.write({
      actor: staffActor(staff),
      action: 'report.downloaded',
      category: 'administration',
      resource: { type: 'report', id: period, name: PERIOD_WORDS[period] },
      outcome: 'success',
      source: 'admin_dashboard',
      client,
    });
    return csvText(reportRows(r));
  }
}
