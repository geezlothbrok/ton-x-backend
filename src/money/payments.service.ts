import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { numberOf, tripNumber } from '../bookings/trip-number.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { csvText } from '../common/csv.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma, Staff } from '../generated/prisma/client.js';
import { toCedis } from '../pricing/money.js';
import { addDays, netOwedP, paymentStatusOf, type PaymentStatus } from './ledger.rules.js';
import type {
  MarkPaidBody,
  paymentListView,
  PaymentsFilter,
  PaymentsQuery,
  paymentView,
} from './money.schemas.js';

type Payment = z.infer<typeof paymentView>;

const STATUS_WORDS: Record<PaymentStatus, string> = {
  both: 'Both confirmed',
  checked: 'Checked by admin',
  driver_only: 'Driver only',
  not_paid: 'Not paid',
};

const include = {
  driver: { select: { fullName: true } },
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
    noPay: b.status === 'delivered' && b.events.length > 0,
  });
  if (!status || !b.driverId) return null;
  return {
    tripId: tripNumber(b.number),
    driverId: b.driverId,
    driver: b.driver?.fullName ?? 'Deleted driver',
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

  /** Every payment on one day (Ghana time = UTC), newest first. */
  private async day(day: string): Promise<Payment[]> {
    const from = new Date(`${day}T00:00:00.000Z`);
    if (Number.isNaN(from.getTime())) throw apiError(422, 'INVALID');
    const rows = await this.prisma.booking.findMany({
      where: {
        deliveredAt: { gte: from, lt: addDays(from, 1) },
        OR: [{ status: 'completed' }, { events: { some: { kind: 'no_pay_reported' } } }],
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
