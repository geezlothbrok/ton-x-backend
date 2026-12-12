import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { z } from 'zod';
import { driverActor } from '../accounts/views.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import { inTurn } from '../common/in-turn.js';
import type { ClientInfo } from '../common/client-info.js';
import type { Env } from '../config/env.js';
import { PrismaService } from '../database/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { SettingsService } from '../settings/settings.service.js';
import { toCedis, toPesewas } from '../pricing/money.js';
import { FeesLedger, OPEN } from './fees-ledger.service.js';
import {
  addDays,
  dueOnFor,
  feeReference,
  isLate,
  mondayOf,
  MOMO_ID,
  netKeepP,
  netOwedP,
  startOfDay,
  ymd,
} from './ledger.rules.js';
import { acceptedShares } from './driver-figures.js';
import { hoursOnlineOf } from './online.rules.js';
import type { earningsView, feesDueView, ReportFeesBody, scoreView } from './money.schemas.js';
import {
  completedPctOf,
  COUNTED_RATING,
  COUNTED_RATING_SQL,
  LIKED_TAGS,
  likedOf,
  pct,
  PRIORITY_ABOVE,
  scoreOf,
} from './score.rules.js';

/** Earnings, TON X fees and "I have paid" in the driver app (DEarnings, DFees; D-055). */
@Injectable()
export class DriverMoneyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: FeesLedger,
    private readonly audit: AuditService,
    private readonly config: ConfigService<Env, true>,
    private readonly settings: SettingsService,
  ) {}

  /**
   * The rating and "Trips completed", shared by DEarnings, DScore and the admin driver page
   * so every place shows the same numbers. All time, like the trip count.
   */
  private async ratingAndCompleted(driverId: string) {
    const [rated, completed, cancelled] = await Promise.all([
      this.prisma.rating.aggregate({
        where: { revieweeId: driverId, direction: 'customer_to_driver', ...COUNTED_RATING },
        _avg: { stars: true },
        _count: true,
      }),
      this.prisma.booking.count({ where: { driverId, status: 'completed' } }),
      this.prisma.bookingEvent.count({
        where: { kind: 'driver_cancelled', actorType: 'driver', actorId: driverId },
      }),
    ]);
    return {
      rating: scoreOf(rated._avg.stars),
      ratedTrips: rated._count,
      completedPct: completedPctOf(completed, cancelled),
    };
  }

  /** DEarnings: the last 7 days (Ghana time = UTC), counted on completed trips. */
  async earnings(driverId: string, now = new Date()): Promise<z.infer<typeof earningsView>> {
    const from = addDays(startOfDay(now), -6);
    const [trips, score, spans] = await Promise.all([
      this.prisma.booking.findMany({
        where: { driverId, status: 'completed', completedAt: { gte: from } },
        select: {
          completedAt: true,
          subtotalP: true,
          feeBasisPoints: true,
          discountP: true,
          waitingFeeP: true,
          lateFeeP: true,
          feeReliefP: true,
          totalP: true,
        },
      }),
      this.ratingAndCompleted(driverId),
      this.prisma.driverOnlineSpan.findMany({
        where: {
          driverId,
          startedAt: { lt: now },
          OR: [{ endedAt: null }, { endedAt: { gt: from } }],
        },
        select: { startedAt: true, endedAt: true },
      }),
    ]);
    const days = Array.from({ length: 7 }, (_, i) => ({ date: ymd(addDays(from, i)), keepP: 0 }));
    for (const b of trips) {
      const day = days.find((d) => d.date === ymd(b.completedAt!));
      if (day) day.keepP += netKeepP(b);
    }
    const keep = trips.reduce((sum, b) => sum + netKeepP(b), 0);
    return {
      days: days.map((d) => ({ date: d.date, keep: toCedis(d.keepP) })),
      trips: trips.length,
      hoursOnline: hoursOnlineOf(spans, from, now),
      cashCollected: toCedis(trips.reduce((sum, b) => sum + b.totalP, 0)),
      fees: toCedis(trips.reduce((sum, b) => sum + netOwedP(b), 0)),
      keep: toCedis(keep),
      score: { rating: score.rating, completedPct: score.completedPct },
    };
  }

  /**
   * DScore. Rating and "Trips completed" as on DEarnings and the admin driver page; "Loads
   * accepted" as in admin dispatch (offers in the last 30 days). "On time at pickup" counts
   * only trips booked for a time, where the driver arrived by that time: a trip for now has
   * no promised time recorded. Each is null when there is nothing to count.
   */
  async score(driverId: string, now = new Date()): Promise<z.infer<typeof scoreView>> {
    const [base, accepted, tags, onTime] = await Promise.all([
      this.ratingAndCompleted(driverId),
      acceptedShares(this.prisma, [driverId], now),
      this.prisma.$queryRaw<{ label: string; count: number }[]>`
        SELECT t AS label, count(*)::int AS count
        FROM ratings r, unnest(r.tags) AS t
        WHERE r.reviewee_id = ${driverId}::uuid AND r.direction = 'customer_to_driver'
          AND ${Prisma.raw(COUNTED_RATING_SQL)} AND t = ANY(${[...LIKED_TAGS]}::text[])
        GROUP BY t`,
      this.prisma.$queryRaw<{ total: number; on_time: number }[]>`
        SELECT count(*)::int AS total,
          (count(*) FILTER (WHERE b.arrived_pickup_at <= b.pickup_at))::int AS on_time
        FROM bookings b
        WHERE b.driver_id = ${driverId}::uuid
          AND b.pickup_at IS NOT NULL AND b.arrived_pickup_at IS NOT NULL`,
    ]);
    const timed = onTime[0] ?? { total: 0, on_time: 0 };
    return {
      rating: base.rating,
      ratedTrips: base.ratedTrips,
      acceptedPct: accepted.get(driverId) ?? null,
      completedPct: base.completedPct,
      onTimePct: pct(timed.on_time, timed.total),
      liked: likedOf(tags),
      priorityAbove: PRIORITY_ABOVE,
    };
  }

  /** DFees: what is owed now, when it is due, the days it comes from, and where to pay. */
  async fees(driverId: string, now = new Date()): Promise<z.infer<typeof feesDueView>> {
    return this.prisma.$transaction(async (tx) => {
      const open = await this.ledger.open(tx, driverId, now);
      const [trips, waiting, last] = await inTurn([
        () =>
          tx.booking.findMany({
            where: { feeStatementId: { in: open.map((s) => s.id) } },
            select: {
              completedAt: true,
              subtotalP: true,
              feeBasisPoints: true,
              discountP: true,
              lateFeeP: true,
              feeReliefP: true,
            },
            orderBy: { completedAt: 'asc' },
          }),
        () =>
          tx.driverFeeStatement.findMany({
            where: { driverId, reportedAt: { not: null }, receivedAt: null },
            orderBy: { reportedAt: 'desc' },
            take: 1,
          }),
        () =>
          tx.driverFeeStatement.findFirst({
            where: { driverId },
            orderBy: { number: 'desc' },
            select: { number: true },
          }),
      ]);
      // The last payment staff could not find, until the driver sends one again.
      const notFound = await tx.driverFeeStatement.findFirst({
        where: { driverId, notFoundAt: { not: null }, receivedAt: null },
        orderBy: { notFoundAt: 'desc' },
      });
      const owing = open.filter((s) => s.amountP > 0);
      const first = owing[0];
      const days = new Map<string, { trips: number; amountP: number }>();
      for (const b of trips) {
        const date = ymd(b.completedAt!);
        const d = days.get(date) ?? { trips: 0, amountP: 0 };
        d.trips += 1;
        d.amountP += netOwedP(b);
        days.set(date, d);
      }
      // Late cancel fees paid to this driver come off the day they were collected (D-096).
      const credits = await tx.lateCancelFee.findMany({
        where: { creditStatementId: { in: open.map((s) => s.id) } },
        select: { amountP: true, chargedBooking: { select: { completedAt: true } } },
      });
      for (const c of credits) {
        const date = ymd(c.chargedBooking?.completedAt ?? now);
        const d = days.get(date) ?? { trips: 0, amountP: 0 };
        d.amountP -= c.amountP;
        days.set(date, d);
      }
      const sent = waiting[0];
      return {
        amount: toCedis(
          Math.max(
            0,
            open.reduce((sum, s) => sum + s.amountP, 0),
          ),
        ),
        dueOn: ymd(
          first?.dueOn ?? dueOnFor(mondayOf(now), (await this.settings.current()).feesDueDay),
        ),
        overdue: open.some((s) => isLate(s, now)),
        reference:
          first || open[0]
            ? feeReference((first ?? open[0]).number)
            : last
              ? feeReference(last.number)
              : '',
        days: [...days].map(([date, d]) => ({ date, trips: d.trips, amount: toCedis(d.amountP) })),
        payTo: {
          momoNumber: this.config.get('FEES_MOMO_NUMBER', { infer: true }) ?? null,
          momoName: this.config.get('FEES_MOMO_NAME', { infer: true }) ?? null,
          office: this.config.get('FEES_OFFICE', { infer: true }) ?? null,
        },
        ...(sent && {
          reported: {
            transactionId: sent.reportedMomoId!,
            amount: toCedis(sent.reportedAmountP!),
            at: sent.reportedAt!.toISOString(),
          },
        }),
        ...(!sent && notFound
          ? {
              notFound: {
                transactionId: notFound.notFoundMomoId!,
                reason: notFound.notFoundReason!,
                at: notFound.notFoundAt!.toISOString(),
              },
            }
          : {}),
      };
    });
  }

  /**
   * DFees "I have paid": every open statement (this week's too, so paying early closes the
   * week) waits for staff to check the MoMo transaction. The driver can go online meanwhile.
   * The amount must be what the app showed, so a trip finished in between is not missed.
   * Sending the same transaction again is fine; one used for another payment is refused.
   */
  async report(driverId: string, body: ReportFeesBody, client: ClientInfo, now = new Date()) {
    const transactionId = body.transactionId.trim().toUpperCase();
    if (!MOMO_ID.test(transactionId)) throw apiError(422, 'TRANSACTION_ID_INVALID');
    await this.prisma.$transaction(async (tx) => {
      const open = await this.ledger.open(tx, driverId, now);
      const used = await tx.driverFeeStatement.findMany({
        where: { reportedMomoId: transactionId },
        select: { driverId: true, receivedAt: true },
      });
      const owed = open.reduce((sum, s) => sum + s.amountP, 0);
      // Staff could not find this payment (D-090): a new one needs a new transaction ID.
      const refused = await tx.driverFeeStatement.count({
        where: { driverId, notFoundMomoId: transactionId, receivedAt: null },
      });
      if (refused) throw apiError(409, 'TRANSACTION_ID_NOT_FOUND');
      if (used.some((u) => u.driverId !== driverId || u.receivedAt))
        throw apiError(409, 'TRANSACTION_ID_USED');
      // Sent again after a lost answer: already waiting for staff.
      if (used.length && owed <= 0) return;
      if (used.length) throw apiError(409, 'TRANSACTION_ID_USED');
      if (owed <= 0) throw apiError(409, 'NOTHING_OWED');
      if (toPesewas(body.amount) !== owed)
        throw apiError(409, 'AMOUNT_CHANGED', { amount: toCedis(owed) });

      const ids = open.map((s) => s.id);
      await tx.driverFeeStatement.updateMany({
        where: { id: { in: ids }, ...OPEN },
        data: { reportedAt: now, reportedMomoId: transactionId, reportedAmountP: owed },
      });
      const name = (await tx.driverProfile.findUnique({ where: { userId: driverId } }))?.fullName;
      const refs = open.filter((s) => s.amountP > 0).map((s) => feeReference(s.number));
      await this.audit.write(
        {
          actor: driverActor(driverId, name),
          action: 'fee.reported',
          category: 'payment',
          resource: { type: 'fee', id: refs[0] ?? feeReference(open[0].number) },
          outcome: 'success',
          reason: `Said they paid GH₵ ${toCedis(owed)} by MoMo for ${refs.join(', ')}`,
          changes: [{ field: 'momoId', label: 'MoMo transaction ID', after: transactionId }],
          source: 'driver_app',
          client,
          related: { driverId },
        },
        tx,
      );
    });
    return { ok: true as const };
  }
}
