import { Injectable } from '@nestjs/common';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { numberOf, tripNumber } from '../bookings/trip-number.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { DiscountsService } from '../discounts/discounts.service.js';
import type {
  AdjustmentKind,
  Booking,
  BookingAdjustment,
  Prisma,
  Staff,
} from '../generated/prisma/client.js';
import { cashRefund, feeLowered } from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { toCedis } from '../pricing/money.js';
import {
  ADJUSTMENT_LABEL,
  amountP,
  cedisWords,
  decideRefusal,
  isCancelled,
  labelFromReason,
  limitsP,
  needsSecondAdmin,
} from './adjustment.rules.js';

type Tx = Prisma.TransactionClient;
type Db = PrismaService | Tx;

export interface AdjustBody {
  kind: AdjustmentKind;
  /** Cedis, at most 2 decimals. */
  amount: number;
  reason: string;
}

/** The dashboard's `Adjustment` (ABooking "Money", ARefund). */
export function adjustmentView(
  a: BookingAdjustment & {
    requestedBy: { fullName: string };
    decidedBy: { fullName: string } | null;
  },
) {
  return {
    id: a.id,
    kind: a.kind,
    amount: toCedis(a.amountP),
    reason: a.reason,
    by: a.requestedBy.fullName,
    byId: a.requestedById,
    at: a.createdAt.toISOString(),
    status: a.status,
    ...(a.decidedBy && { decidedBy: a.decidedBy.fullName }),
  };
}

const WITH_NAMES = {
  requestedBy: { select: { fullName: true } },
  decidedBy: { select: { fullName: true } },
} as const;

/**
 * Money changes staff make on a trip (ARefund; D-029, D-032):
 * - **Discount on next trip** becomes a staff discount for the customer (D-033);
 * - **Lower driver fee** lowers what the driver owes TON X for the trip; the weekly fee
 *   statement counts it when the driver's fees are next added up (D-055);
 * - **Cash refund at office** records cash TON X pays back to the customer; it changes neither
 *   the trip's cash nor the driver's fee.
 * Over the Settings limit (GH₵ 500 to start) a change waits, changing nothing, until a
 * different staff member approves it. The driver hears of a lower fee and the customer of a
 * cash refund once it is made.
 * Every change, approval and decline holds the trip's row, so each is decided once.
 */
@Injectable()
export class AdjustmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly discounts: DiscountsService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
  ) {}

  /** The most each kind can be now (pesewas), for the trip page and the checks. */
  async limits(db: Db, b: Booking, leaveOut?: string) {
    // One query at a time: `db` may be a transaction, which runs one query at once.
    const held = await db.bookingAdjustment.findMany({
      where: { bookingId: b.id, ...(leaveOut && { id: { not: leaveOut } }) },
      select: { kind: true, amountP: true, status: true },
    });
    const customerP = await this.discounts.heldP(db, b.customerId);
    // A waiting trip discount left out of the trip's list is left out of the customer's too.
    const own = leaveOut
      ? await db.bookingAdjustment.findUnique({ where: { id: leaveOut } })
      : null;
    const ownWaitingDiscount =
      own?.kind === 'discount' && own.status === 'waiting_approval' ? own.amountP : 0;
    const { maxDiscountP } = await this.settings.current();
    return limitsP(b, held, customerP - ownWaitingDiscount, maxDiscountP);
  }

  async adjust(staff: Staff, tripId: string, body: AdjustBody, client: ClientInfo) {
    const p = amountP(body.amount);
    if (p === null) throw apiError(422, 'AMOUNT_INVALID');
    const reason = body.reason.trim();
    if (!reason) throw apiError(422, 'REASON_NEEDED');
    // Settings "Second admin needed over" (D-032, D-066 follow-up).
    const { secondAdminOverP } = await this.settings.current();

    const saved = await this.prisma.$transaction(async (tx) => {
      const b = await this.lockedTrip(tx, tripId);
      if (isCancelled(b.status)) throw apiError(409, 'TRIP_CANCELLED');
      // The customer's discounts are held too, so the most off one trip holds.
      if (body.kind === 'discount') await this.discounts.lockCustomer(tx, b.customerId);
      const max = (await this.limits(tx, b))[body.kind];
      if (p > max) throw apiError(422, 'TOO_MUCH', { max: toCedis(max) });

      const waits = needsSecondAdmin(p, secondAdminOverP);
      const now = new Date();
      const a = await tx.bookingAdjustment.create({
        data: {
          bookingId: b.id,
          kind: body.kind,
          amountP: p,
          reason,
          status: waits ? 'waiting_approval' : 'done',
          requestedById: staff.id,
          ...(!waits && { appliedAt: now }),
        },
        include: WITH_NAMES,
      });
      if (!waits) await this.apply(tx, a, b);
      await tx.bookingEvent.create({
        data: {
          bookingId: b.id,
          kind: waits ? 'adjustment_requested' : 'money_adjusted',
          actorType: 'admin',
          actorId: staff.id,
          data: { adjustmentId: a.id, kind: a.kind, amountP: p },
        },
      });
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: waits ? 'booking.adjustment_requested' : 'booking.adjusted',
          category: 'payment',
          resource: { type: 'booking', id: b.id, name: tripNumber(b.number) },
          outcome: 'success',
          reason,
          source: 'admin_dashboard',
          changes: [
            { field: a.kind, label: ADJUSTMENT_LABEL[a.kind], before: null, after: cedisWords(p) },
            ...(waits
              ? [
                  {
                    field: 'status',
                    label: 'Status',
                    before: null,
                    after: 'Waiting for a second admin',
                  },
                ]
              : []),
          ],
          client,
          related: this.related(b, staff.id),
          correlationId: a.id,
        },
        tx,
      );
      return a;
    });
    if (saved.status === 'done') this.notifications.kick();
    return adjustmentView(saved);
  }

  /**
   * A different staff member approves or declines a waiting change (D-032). Approving checks
   * the limits again (the trip may have changed) and then makes the change.
   */
  async decide(
    staff: Staff,
    tripId: string,
    adjustmentId: string,
    approve: boolean,
    client: ClientInfo,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const b = await this.lockedTrip(tx, tripId);
      const [locked] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM booking_adjustments
        WHERE id = ${adjustmentId}::uuid AND booking_id = ${b.id}::uuid FOR UPDATE`;
      if (!locked) throw apiError(404, 'NOT_FOUND');
      const a = await tx.bookingAdjustment.findUniqueOrThrow({
        where: { id: adjustmentId },
        include: WITH_NAMES,
      });
      const no = decideRefusal(a, staff.id);
      if (no) throw apiError(no.status, no.code);

      const now = new Date();
      if (approve) {
        if (isCancelled(b.status)) throw apiError(409, 'TRIP_CANCELLED');
        if (a.kind === 'discount') await this.discounts.lockCustomer(tx, b.customerId);
        const max = (await this.limits(tx, b, a.id))[a.kind];
        if (a.amountP > max) throw apiError(409, 'TOO_MUCH', { max: toCedis(max) });
      }
      const decided = await tx.bookingAdjustment.update({
        where: { id: a.id },
        data: {
          status: approve ? 'done' : 'declined',
          decidedById: staff.id,
          decidedAt: now,
          ...(approve && { appliedAt: now }),
        },
        include: WITH_NAMES,
      });
      if (approve) await this.apply(tx, decided, b);
      await tx.bookingEvent.create({
        data: {
          bookingId: b.id,
          kind: approve ? 'adjustment_approved' : 'adjustment_declined',
          actorType: 'admin',
          actorId: staff.id,
          data: {
            adjustmentId: a.id,
            kind: a.kind,
            amountP: a.amountP,
            requestedById: a.requestedById,
          },
        },
      });
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: approve ? 'booking.adjustment_approved' : 'booking.adjustment_declined',
          category: 'payment',
          resource: { type: 'booking', id: b.id, name: tripNumber(b.number) },
          outcome: 'success',
          reason: a.reason,
          source: 'admin_dashboard',
          changes: [
            {
              field: a.kind,
              label: ADJUSTMENT_LABEL[a.kind],
              before: null,
              after: cedisWords(a.amountP),
            },
            {
              field: 'status',
              label: 'Status',
              before: 'Waiting for a second admin',
              after: approve ? 'Approved' : 'Declined',
            },
            {
              field: 'requestedBy',
              label: 'Asked by',
              before: null,
              after: a.requestedBy.fullName,
            },
          ],
          client,
          related: this.related(b, a.requestedById),
          correlationId: a.id,
        },
        tx,
      );
    });
    if (approve) this.notifications.kick();
  }

  /** Makes the change (the caller holds the trip's row and set the status to done). */
  private async apply(tx: Tx, a: BookingAdjustment, b: Booking) {
    switch (a.kind) {
      case 'discount':
        await this.discounts.create(
          tx,
          {
            customerId: b.customerId,
            amountP: a.amountP,
            label: labelFromReason(a.reason),
            givenById: a.requestedById,
          },
          a.id,
        );
        return;
      case 'lower_fee':
        // The fee statement counts it at the next adding up (FeesLedger), once the trip is on
        // a statement: there while that week is open, else on the current week.
        await tx.booking.update({
          where: { id: b.id },
          data: { feeReliefP: { increment: a.amountP } },
        });
        // Lower fees are only on delivered trips, which always have a driver.
        if (b.driverId)
          await this.notifications.notify(tx, {
            userId: b.driverId,
            app: 'driver',
            draft: feeLowered({ trip: tripNumber(b.number), amount: toCedis(a.amountP) }),
            dedupeKey: `fee_lowered:${a.id}`,
          });
        return;
      case 'cash_refund':
        // Paid by TON X at the office: the driver's cash and fee stay as they were.
        await this.notifications.notify(tx, {
          userId: b.customerId,
          app: 'customer',
          draft: cashRefund({ trip: tripNumber(b.number), amount: toCedis(a.amountP) }),
          dedupeKey: `cash_refund:${a.id}`,
        });
        return;
    }
  }

  private async lockedTrip(tx: Tx, tripId: string): Promise<Booking> {
    const number = numberOf(tripId);
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM bookings WHERE number = ${number} FOR UPDATE`;
    if (!row) throw apiError(404, 'NOT_FOUND');
    return tx.booking.findUniqueOrThrow({ where: { id: row.id } });
  }

  private related(b: Booking, staffId: string) {
    return {
      bookingId: b.id,
      tripId: tripNumber(b.number),
      customerId: b.customerId,
      ...(b.driverId && { driverId: b.driverId }),
      staffId,
    };
  }
}
