import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | PrismaService;

/** Not taken by a trip yet, and not removed by staff. */
export const PENDING = {
  chargedBookingId: null,
  removedAt: null,
} satisfies Prisma.LateCancelFeeWhereInput;

/**
 * Late cancel fees (D-096). A customer who cancels after the driver reached the pickup owes
 * the late cancel charge from the pricing rules. It waits on their account until a later
 * trip starts (the PIN entered): that trip's cash then includes it, and once the driver
 * confirms the cash it comes off the fees of the driver who came (FeesLedger). It stays
 * until paid, or until staff remove it.
 *
 * It is taken when the trip starts, not when it is booked, so a booking that is cancelled
 * or finds no driver never holds it.
 */
@Injectable()
export class LateFeesService {
  constructor(private readonly prisma: PrismaService) {}

  /** What the customer owes from earlier trips, in pesewas. */
  async pendingP(customerId: string, db: Db = this.prisma): Promise<number> {
    const r = await db.lateCancelFee.aggregate({
      where: { customerId, ...PENDING },
      _sum: { amountP: true },
    });
    return r._sum.amountP ?? 0;
  }

  /** The same for several customers at once (lists of trips). */
  async pendingByCustomer(customerIds: string[], db: Db = this.prisma) {
    if (!customerIds.length) return new Map<string, number>();
    const rows = await db.lateCancelFee.groupBy({
      by: ['customerId'],
      where: { customerId: { in: customerIds }, ...PENDING },
      _sum: { amountP: true },
    });
    return new Map(rows.map((r) => [r.customerId, r._sum.amountP ?? 0]));
  }

  /** Records the fee for a booking cancelled after the driver arrived. */
  async record(
    tx: Tx,
    b: { id: string; customerId: string; driverId: string },
    amountP: number,
  ): Promise<void> {
    if (amountP <= 0) return;
    await tx.lateCancelFee.create({
      data: { bookingId: b.id, customerId: b.customerId, driverId: b.driverId, amountP },
    });
  }

  /**
   * The trip started: every fee still waiting goes on it. Returns the pesewas added. Taken
   * in one statement, so two trips starting at once cannot both take the same fee.
   */
  async takeForTrip(tx: Tx, b: { id: string; customerId: string }): Promise<number> {
    const rows = await tx.$queryRaw<{ amount_p: number }[]>`
      UPDATE late_cancel_fees SET charged_booking_id = ${b.id}::uuid
      WHERE customer_id = ${b.customerId}::uuid
        AND charged_booking_id IS NULL AND removed_at IS NULL
      RETURNING amount_p`;
    return rows.reduce((sum, r) => sum + r.amount_p, 0);
  }
}
