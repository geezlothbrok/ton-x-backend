import { Injectable } from '@nestjs/common';
import { inTurn } from '../common/in-turn.js';
import { PrismaService } from '../database/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import type { DriverFeeStatement, Prisma } from '../generated/prisma/client.js';
import { dueOnFor, isLate, isOpen, mondayOf, statementAmountP } from './ledger.rules.js';

type Tx = Prisma.TransactionClient;

/**
 * Adds up each driver's TON X fees into weekly statements (D-055). Nothing runs on a timer:
 * whoever looks first (the driver's app, the admin page, going online) brings the driver's
 * statements up to date, inside a transaction that holds a per-driver lock, so two looks at
 * once cannot add a trip twice or open two statements for the same week.
 *
 * - A completed trip goes on the open statement for the week it was completed in.
 * - A week the driver already paid (or reported, or that was carried) is frozen; a trip
 *   reaching the server later goes on the current week instead.
 * - A finished week at or below zero (promos came to more than our fee) carries its credit
 *   into the current week.
 * - A late cancel fee (D-096) is owed by the driver who collected it with a later trip's
 *   cash, and comes off the fees of the driver who came, on the week the cash was confirmed.
 * - A lower driver fee from staff (ARefund) is counted once its trip is on a statement: on
 *   that statement while it is open, else on the current week (the trip's week was paid).
 */
@Injectable()
export class FeesLedger {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  /** Brings one driver's statements up to date (in its own transaction). */
  async sync(driverId: string, now = new Date()): Promise<void> {
    await this.prisma.$transaction((tx) => this.syncIn(tx, driverId, now));
  }

  /** Brings every driver with something to add up up to date (the admin pages). */
  async syncAll(now = new Date()): Promise<void> {
    const monday = mondayOf(now);
    const [unbilled, credits] = await Promise.all([
      this.prisma.booking.findMany({
        where: { status: 'completed', feeStatementId: null, driverId: { not: null } },
        select: { driverId: true },
        distinct: ['driverId'],
      }),
      this.prisma.driverFeeStatement.findMany({
        where: { ...OPEN, periodStart: { lt: monday }, amountP: { lte: 0 } },
        select: { driverId: true },
        distinct: ['driverId'],
      }),
    ]);
    const reliefs = await this.prisma.booking.findMany({
      where: { adjustments: { some: UNCOUNTED_RELIEF }, feeStatementId: { not: null } },
      select: { driverId: true },
      distinct: ['driverId'],
    });
    const lateCredits = await this.prisma.lateCancelFee.findMany({
      where: UNCOUNTED_LATE_CREDIT,
      select: { driverId: true },
      distinct: ['driverId'],
    });
    const ids = new Set([
      ...lateCredits.map((c) => c.driverId),
      ...unbilled.map((b) => b.driverId!),
      ...credits.map((s) => s.driverId),
      ...reliefs.map((b) => b.driverId!),
    ]);
    for (const id of ids) await this.sync(id, now);
  }

  /**
   * Brings the statements up to date inside the caller's transaction and holds the driver's
   * lock until it ends, so the caller can act on what it reads (report a payment, refuse to
   * go online) without a trip slipping in between.
   */
  async syncIn(tx: Tx, driverId: string, now = new Date()): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`fees:${driverId}`}))`;
    const monday = mondayOf(now);
    const touched = new Set<string>();

    const unbilled = await tx.booking.findMany({
      where: { driverId, status: 'completed', feeStatementId: null },
      select: { id: true, completedAt: true },
    });
    if (unbilled.length) {
      const byWeek = new Map<number, string[]>();
      for (const b of unbilled) {
        const week = mondayOf(b.completedAt ?? now).getTime();
        byWeek.set(week, [...(byWeek.get(week) ?? []), b.id]);
      }
      for (const [week, ids] of byWeek) {
        const target = await this.openFor(tx, driverId, new Date(week), monday);
        await tx.booking.updateMany({
          where: { id: { in: ids } },
          data: { feeStatementId: target.id },
        });
        touched.add(target.id);
      }
    }

    // Lower driver fees on trips already on a statement, not counted yet.
    const reliefs = await tx.bookingAdjustment.findMany({
      where: { ...UNCOUNTED_RELIEF, booking: { driverId, feeStatementId: { not: null } } },
      select: { id: true, booking: { select: { feeStatement: true } } },
      orderBy: { appliedAt: 'asc' },
    });
    for (const r of reliefs) {
      const own = r.booking.feeStatement!;
      const target = isOpen(own) ? own : await this.openFor(tx, driverId, monday, monday);
      await tx.bookingAdjustment.update({
        where: { id: r.id },
        data: { feeStatementId: target.id },
      });
      touched.add(target.id);
    }

    // Late cancel fees collected on a later trip come off the fees of the driver who came
    // (D-096): on the week the cash was confirmed, or the current week if that one is closed.
    const lateCredits = await tx.lateCancelFee.findMany({
      where: { ...UNCOUNTED_LATE_CREDIT, driverId },
      select: { id: true, chargedBooking: { select: { completedAt: true } } },
    });
    for (const c of lateCredits) {
      const week = mondayOf(c.chargedBooking?.completedAt ?? now);
      const target = await this.openFor(tx, driverId, week, monday);
      await tx.lateCancelFee.update({
        where: { id: c.id },
        data: { creditStatementId: target.id },
      });
      touched.add(target.id);
    }
    for (const id of touched) await this.recount(tx, id);

    // Finished weeks at or below zero carry into the current week, oldest first.
    const credits = await tx.driverFeeStatement.findMany({
      where: { driverId, ...OPEN, periodStart: { lt: monday }, amountP: { lte: 0 } },
      orderBy: { periodStart: 'asc' },
    });
    if (credits.length) {
      const current = await this.openFor(tx, driverId, monday, monday);
      await tx.driverFeeStatement.updateMany({
        where: { id: { in: credits.map((c) => c.id) } },
        data: { carriedIntoId: current.id },
      });
      await this.recount(tx, current.id);
    }
  }

  /** The driver's open statements after bringing them up to date, oldest first. */
  async open(tx: Tx, driverId: string, now = new Date()) {
    await this.syncIn(tx, driverId, now);
    return tx.driverFeeStatement.findMany({
      where: { driverId, ...OPEN },
      orderBy: [{ periodStart: 'asc' }, { number: 'asc' }],
    });
  }

  /** Fees past their due date and not received or reported: the driver cannot go online. */
  async late(tx: Tx, driverId: string, now = new Date()) {
    const open = await this.open(tx, driverId, now);
    return open.filter((s) => isLate(s, now));
  }

  /** What the driver owes now, after credits (pesewas, never below zero). */
  async owed(tx: Tx, driverId: string, now = new Date()) {
    const open = await this.open(tx, driverId, now);
    return Math.max(
      0,
      open.reduce((sum, s) => sum + s.amountP, 0),
    );
  }

  /**
   * The open statement for `week`, made if needed. A finished week that was already paid or
   * reported takes no more trips: those go on the current week.
   */
  private async openFor(
    tx: Tx,
    driverId: string,
    week: Date,
    monday: Date,
  ): Promise<DriverFeeStatement> {
    const same = await tx.driverFeeStatement.findMany({
      where: { driverId, periodStart: week },
      orderBy: { number: 'desc' },
    });
    const open = same.find(isOpen);
    if (open) return open;
    if (same.length && week.getTime() < monday.getTime())
      return this.openFor(tx, driverId, monday, monday);
    // The due weekday is the one in Settings when the week's statement is made (D-037).
    const { feesDueDay } = await this.settings.current();
    return tx.driverFeeStatement.create({
      data: { driverId, periodStart: week, dueOn: dueOnFor(week, feesDueDay) },
    });
  }

  /**
   * Adds the statement up again from its trips, any credit carried into it and the lower
   * fees counted on it.
   */
  private async recount(tx: Tx, id: string): Promise<DriverFeeStatement> {
    const [trips, carried, reliefs, lateCredits] = await inTurn([
      () =>
        tx.booking.findMany({
          where: { feeStatementId: id },
          select: {
            subtotalP: true,
            feeBasisPoints: true,
            discountP: true,
            lateFeeP: true,
            totalP: true,
          },
        }),
      () =>
        tx.driverFeeStatement.aggregate({ where: { carriedIntoId: id }, _sum: { amountP: true } }),
      () =>
        tx.bookingAdjustment.aggregate({ where: { feeStatementId: id }, _sum: { amountP: true } }),
      () =>
        tx.lateCancelFee.aggregate({ where: { creditStatementId: id }, _sum: { amountP: true } }),
    ]);
    return tx.driverFeeStatement.update({
      where: { id },
      data: {
        trips: trips.length,
        cashP: trips.reduce((sum, b) => sum + b.totalP, 0),
        amountP: statementAmountP(
          trips,
          carried._sum.amountP ?? 0,
          reliefs._sum.amountP ?? 0,
          lateCredits._sum.amountP ?? 0,
        ),
      },
    });
  }
}

/** Not received, reported or carried. */
export const OPEN = { reportedAt: null, receivedAt: null, carriedIntoId: null } as const;

/** A late cancel fee collected on a completed later trip, not yet off the driver's fees. */
const UNCOUNTED_LATE_CREDIT = {
  creditStatementId: null,
  removedAt: null,
  chargedBooking: { status: 'completed' },
} satisfies Prisma.LateCancelFeeWhereInput;

/** A lower driver fee that changed the money but is on no statement yet. */
const UNCOUNTED_RELIEF = {
  kind: 'lower_fee',
  status: 'done',
  feeStatementId: null,
} satisfies Prisma.BookingAdjustmentWhereInput;
