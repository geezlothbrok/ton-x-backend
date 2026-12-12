import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { staffDriverName } from '../accounts/views.js';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { numberOf, tripNumber } from '../bookings/trip-number.js';
import { closePlan } from '../bookings/staff-trip.rules.js';
import type { CloseTripBody } from '../bookings/staff-trip.schemas.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { csvText } from '../common/csv.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Booking, Prisma, Staff } from '../generated/prisma/client.js';
import { tripClosed, tripUnpaid } from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { toCedis } from '../pricing/money.js';
import { addDays, netOwedP, paymentStatusOf, type PaymentStatus } from './ledger.rules.js';
import type {
  MarkPaidBody,
  paymentListView,
  PaymentsFilter,
  PaymentsQuery,
  paymentView,
} from './money.schemas.js';
import { EmailOutbox } from '../email/email-outbox.js';

type Payment = z.infer<typeof paymentView>;
type Tx = Prisma.TransactionClient;

const STATUS_WORDS: Record<PaymentStatus, string> = {
  both: 'Both confirmed',
  checked: 'Checked by admin',
  driver_only: 'Driver only',
  not_paid: 'Not paid',
};

const include = {
  driver: { select: { formerDriverName: true, driver: { select: { fullName: true } } } },
  cashCheckedBy: { select: { fullName: true } },
  events: { where: { kind: 'no_pay_reported' as const }, select: { id: true }, take: 1 },
} satisfies Prisma.BookingInclude;

type Row = Prisma.BookingGetPayload<{ include: typeof include }>;

/** A payment row, or null while the trip waits for the driver's "I have the cash". */
function paymentOf(b: Row): Payment | null {
  const status = paymentStatusOf({
    completedAt: b.completedAt,
    customerPaidAt: b.customerPaidAt,
    cashCheckedAt: b.cashCheckedAt,
    // The driver said the customer did not pay, or staff closed the trip as not paid.
    noPay: (b.status === 'delivered' && b.events.length > 0) || b.status === 'disputed',
  });
  if (!status || !b.driverId) return null;
  return {
    tripId: tripNumber(b.number),
    driverId: b.driverId,
    // "Former driver" once they deleted the driver account (D-055 item 11).
    driver: staffDriverName(b.driver),
    cash: toCedis(b.totalP),
    fee: toCedis(netOwedP(b)),
    at: (b.completedAt ?? b.deliveredAt ?? b.updatedAt).toISOString(),
    status,
    ...(b.cashCheckedAt && {
      checked: { by: b.cashCheckedBy?.fullName ?? 'Removed staff', how: b.cashCheckedHow ?? '' },
    }),
  };
}

const matches = (p: Payment, f: PaymentsFilter) => {
  const statusOk =
    f.status === 'all' ||
    (f.status === 'confirmed'
      ? p.status === 'both' || p.status === 'checked'
      : p.status === f.status);
  const text = f.q.toLowerCase();
  return (
    statusOk &&
    (!text || p.tripId.toLowerCase().includes(text) || p.driver.toLowerCase().includes(text))
  );
};

/**
 * Cash payments (APayments; D-055). Launch is cash only: each delivered trip is a payment on
 * the day it was delivered, once the driver confirmed the cash or said the customer did not
 * pay. Staff who checked with the customer can mark a payment paid.
 */
@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
    private readonly emails: EmailOutbox,
  ) {}

  async list(q: PaymentsQuery): Promise<z.infer<typeof paymentListView>> {
    const [all, rules] = await Promise.all([
      this.day(q.day),
      this.prisma.pricingRules.findUniqueOrThrow({ where: { id: 1 } }),
    ]);
    const rows = all.filter((p) => matches(p, q));
    const paid = all.filter((p) => p.status !== 'not_paid');
    const sum = (ps: Payment[], k: 'cash' | 'fee') =>
      Math.round(ps.reduce((n, p) => n + p[k] * 100, 0)) / 100;
    return {
      rows: rows.slice(0, q.limit),
      total: rows.length,
      summary: {
        cash: sum(paid, 'cash'),
        trips: all.length,
        fee: sum(paid, 'fee'),
        feePct: rules.feeBasisPoints / 100,
        notConfirmed: all.filter((p) => p.status === 'driver_only').length,
        notPaid: all.filter((p) => p.status === 'not_paid').length,
      },
    };
  }

  async csv(f: PaymentsFilter): Promise<string> {
    const rows = (await this.day(f.day)).filter((p) => matches(p, f));
    return csvText([
      ['Trip', 'Driver', 'Cash (GHS)', 'Our fee (GHS)', 'Time', 'Status', 'Checked by', 'How'],
      ...rows.map((p) => [
        p.tripId,
        p.driver,
        p.cash,
        p.fee,
        p.at,
        STATUS_WORDS[p.status],
        p.checked?.by ?? '',
        p.checked?.how ?? '',
      ]),
    ]);
  }

  /**
   * "Mark paid" after staff checked with the customer. A trip the driver said was not paid is
   * completed here, so its fee goes on the driver's week like any other.
   */
  async markPaid(staff: Staff, tripId: string, body: MarkPaidBody, client: ClientInfo) {
    const how = body.how.trim();
    if (!how) throw apiError(422, 'HOW_NEEDED');
    const number = numberOf(tripId);
    const id = await this.prisma.$transaction(async (tx) => {
      const found = await tx.booking.findUnique({ where: { number }, select: { id: true } });
      if (!found) throw apiError(404, 'NOT_FOUND');
      await tx.$queryRaw`SELECT 1 FROM bookings WHERE id = ${found.id}::uuid FOR UPDATE`;
      const b = await tx.booking.findUniqueOrThrow({ where: { id: found.id }, include });
      const before = paymentOf(b);
      if (!before) throw apiError(404, 'NOT_FOUND');
      if (before.status === 'both' || before.status === 'checked')
        throw apiError(409, 'ALREADY_CONFIRMED');

      const now = new Date();
      const completes = before.status === 'not_paid';
      await tx.booking.update({
        where: { id: b.id },
        data: {
          cashCheckedAt: now,
          cashCheckedById: staff.id,
          cashCheckedHow: how,
          ...(completes && { status: 'completed', completedAt: now }),
        },
      });
      if (completes)
        await tx.bookingEvent.create({
          data: {
            bookingId: b.id,
            kind: 'completed',
            actorType: 'admin',
            actorId: staff.id,
            data: { cashP: b.totalP, checkedByStaff: true },
          },
        });
      // The receipt by email, if the customer asked for them (D-100).
      if (completes) await this.emails.receipt(tx, b);
      await tx.bookingEvent.create({
        data: {
          bookingId: b.id,
          kind: 'cash_checked',
          actorType: 'admin',
          actorId: staff.id,
          data: { how },
        },
      });
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'payment.marked_paid',
          category: 'payment',
          resource: { type: 'payment', id: b.id, name: tripId },
          outcome: 'success',
          reason: how,
          changes: [
            {
              field: 'status',
              label: 'Status',
              before: STATUS_WORDS[before.status],
              after: STATUS_WORDS.checked,
            },
            ...(completes
              ? [{ field: 'trip', label: 'Trip', before: 'Delivered', after: 'Completed' }]
              : []),
          ],
          source: 'admin_dashboard',
          client,
          related: {
            bookingId: b.id,
            customerId: b.customerId,
            ...(b.driverId && { driverId: b.driverId }),
          },
        },
        tx,
      );
      return b.id;
    });
    const b = await this.prisma.booking.findUniqueOrThrow({ where: { id }, include });
    return paymentOf(b)!;
  }

  /**
   * ABooking "Close trip" (D-053 follow-up): a delivered trip waits for its cash, and the
   * driver stays busy until it is closed. Staff close it with a reason, one of two ways:
   *
   * - **Paid** (the cash was received): the trip is completed now, with the cash checked by
   *   staff, exactly as "Mark paid" completes a "Not paid" trip. The weekly statements then
   *   put it on the driver's open week for today: what the driver owes is our fee less any
   *   promo or staff discount (TON X pays those, D-050), and a lower driver fee counts as
   *   its own line (D-065). Also closes a trip that was closed as not paid, when the
   *   customer pays later.
   * - **Not paid**: the trip becomes DISPUTED. Only completed trips go on a statement (the
   *   database refuses anything else), so the driver owes no fee on it and Payments lists it
   *   as "Not paid" on its delivery day; the customer owes the cash (`owedP` on the event).
   *   Closing it as paid later, here or with "Mark paid", completes it and the fee then goes
   *   on the driver's week.
   *
   * Either way the trip leaves the driver's phone at once (it no longer holds the driver,
   * D-006), the driver hears it, and it is audited. Closed as not paid, the customer hears
   * what is owed and how to reach support (D-070 follow-up). The booking row is locked, the change is
   * made only from the state read under the lock, and the same request again changes
   * nothing.
   */
  async close(staff: Staff, tripId: string, body: CloseTripBody, client: ClientInfo) {
    const reason = body.reason.trim();
    const number = numberOf(tripId);
    await this.prisma.$transaction(async (tx) => {
      const found = await tx.booking.findUnique({ where: { number }, select: { id: true } });
      if (!found) throw apiError(404, 'NOT_FOUND');
      await tx.$queryRaw`SELECT 1 FROM bookings WHERE id = ${found.id}::uuid FOR UPDATE`;
      const b = await tx.booking.findUniqueOrThrow({ where: { id: found.id }, include });
      const plan = closePlan(b.status, body.outcome);
      if (plan.kind === 'already') return;
      if (plan.kind === 'refuse') throw apiError(plan.status, plan.code);

      const before = b.status === 'disputed' ? 'Not paid' : 'Delivered';
      const now = new Date();
      if (body.outcome === 'paid') {
        await this.complete(tx, b, staff, reason, now);
      } else {
        await tx.booking.update({
          where: { id: b.id },
          data: { status: 'disputed', driverClosedAt: b.driverClosedAt ?? now },
        });
        const event = await tx.bookingEvent.create({
          data: {
            bookingId: b.id,
            kind: 'closed_unpaid',
            actorType: 'admin',
            actorId: staff.id,
            data: { reason, owedP: b.totalP },
          },
        });
        // The customer is told what is owed and how to sort it out (the reason stays inside).
        await this.notifications.notify(tx, {
          userId: b.customerId,
          app: 'customer',
          draft: tripUnpaid({
            trip: tripNumber(b.number),
            amount: toCedis(b.totalP),
            supportPhone: (await this.settings.current()).supportPhone,
          }),
          dedupeKey: `trip_unpaid:${event.id}`,
        });
      }
      if (b.driverId)
        await this.notifications.notify(tx, {
          userId: b.driverId,
          app: 'driver',
          draft: tripClosed({ trip: tripId, paid: body.outcome === 'paid' }),
          dedupeKey: `trip_closed:${b.id}:${body.outcome}`,
        });
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'booking.closed',
          category: 'payment',
          resource: { type: 'booking', id: b.id, name: tripNumber(b.number) },
          outcome: 'success',
          reason,
          changes: [
            {
              field: 'status',
              label: 'Trip',
              before,
              after: body.outcome === 'paid' ? 'Completed' : 'Not paid',
            },
            {
              field: 'cash',
              label: body.outcome === 'paid' ? 'Cash received' : 'Cash owed',
              before: null,
              after: `GH₵ ${toCedis(b.totalP).toFixed(2)}`,
            },
          ],
          source: 'admin_dashboard',
          client,
          related: {
            bookingId: b.id,
            customerId: b.customerId,
            ...(b.driverId && { driverId: b.driverId }),
          },
        },
        tx,
      );
    });
    this.notifications.kick();
  }

  /**
   * Completes a trip whose cash staff checked ("Mark paid", "Close trip" as paid): the fee
   * goes on the driver's open week when the statements are next brought up to date.
   */
  private async complete(tx: Tx, b: Booking, staff: Staff, how: string, now: Date) {
    await tx.booking.update({
      where: { id: b.id },
      data: {
        status: 'completed',
        completedAt: now,
        cashCheckedAt: now,
        cashCheckedById: staff.id,
        cashCheckedHow: how,
        // Off the driver's phone at once: staff, not the driver, closed it.
        driverClosedAt: b.driverClosedAt ?? now,
      },
    });
    await tx.bookingEvent.create({
      data: {
        bookingId: b.id,
        kind: 'completed',
        actorType: 'admin',
        actorId: staff.id,
        data: { cashP: b.totalP, checkedByStaff: true },
      },
    });
    await this.emails.receipt(tx, b);
    await tx.bookingEvent.create({
      data: {
        bookingId: b.id,
        kind: 'cash_checked',
        actorType: 'admin',
        actorId: staff.id,
        data: { how },
      },
    });
  }

  /** Every payment on one day (Ghana time = UTC), newest first. */
  private async day(day: string): Promise<Payment[]> {
    const from = new Date(`${day}T00:00:00.000Z`);
    if (Number.isNaN(from.getTime())) throw apiError(422, 'INVALID');
    const rows = await this.prisma.booking.findMany({
      where: {
        deliveredAt: { gte: from, lt: addDays(from, 1) },
        OR: [
          { status: { in: ['completed', 'disputed'] } },
          { events: { some: { kind: 'no_pay_reported' } } },
        ],
      },
      include,
      orderBy: { deliveredAt: 'desc' },
    });
    return rows
      .flatMap((b) => {
        const p = paymentOf(b);
        return p ? [p] : [];
      })
      .sort((a, b) => b.at.localeCompare(a.at));
  }
}
