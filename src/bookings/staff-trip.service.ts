import { Injectable } from '@nestjs/common';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { DiscountsService } from '../discounts/discounts.service.js';
import { DispatchService } from '../dispatch/dispatch.service.js';
import type { Staff } from '../generated/prisma/client.js';
import { customerCancelled, tripCancelled } from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { tripPeople } from '../notifications/trip-people.js';
import type { StaffCancelBody } from './staff-trip.schemas.js';
import { STAFF_CANCEL_CODE, staffCancelPlan, type CancelBy } from './staff-trip.rules.js';
import { numberOf } from './trip-number.js';

/** "Cancelled for", in the audit record and the trip page (wording for approval). */
export const CANCEL_BY_WORDS: Record<CancelBy, string> = {
  customer: 'The customer',
  driver: 'The driver or truck',
};

/**
 * "Cancel trip" on the admin trip page (D-053 follow-up). Staff cancel a booking or a trip
 * up to the pickup, with a reason, and say who it is put on (`staff-trip.rules.ts`).
 *
 * It does what a customer's cancel does, in one transaction that holds the booking's row
 * (the lock dispatch, accepting and the trip steps take, so nothing moves meanwhile): any
 * open offer is withdrawn (its new-load push stopped if not sent yet), the promo use and
 * the customer's staff discounts come back, both people are told, and it is audited.
 * Never a fee: the late-cancel charge is not taken on any cancel yet (D-051), and staff
 * cancelling is not the customer's late cancel. Sending it again changes nothing.
 */
@Injectable()
export class StaffTripService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatch: DispatchService,
    private readonly discounts: DiscountsService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  async cancel(staff: Staff, id: string, body: StaffCancelBody, client: ClientInfo) {
    const reason = body.reason.trim();
    const kicked = await this.prisma.$transaction(
      async (tx) => {
        const found = await tx.booking.findUnique({
          where: { number: numberOf(id) },
          select: { id: true },
        });
        if (!found) throw apiError(404, 'NOT_FOUND');
        await this.dispatch.lockBooking(tx, found.id);
        const b = await tx.booking.findUniqueOrThrow({ where: { id: found.id } });
        const plan = staffCancelPlan(b, body.by);
        if (plan.kind === 'already') return false;
        if (plan.kind === 'refuse') throw apiError(plan.status, plan.code);

        // An offer out to a driver ends now; a "new load" push not sent yet is not sent.
        const open = await tx.bookingOffer.findMany({
          where: { bookingId: b.id, status: 'pending' },
          select: { id: true, driverId: true },
        });
        await this.dispatch.release(tx, b.id);
        for (const o of open)
          await tx.notification.updateMany({
            where: { userId: o.driverId, app: 'driver', dedupeKey: `offer:${o.id}` },
            data: { expiresAt: new Date() },
          });

        const now = new Date();
        await tx.booking.update({
          where: { id: b.id },
          data: {
            status: plan.status,
            cancelledAt: now,
            cancelReason: STAFF_CANCEL_CODE,
            cancelText: reason,
          },
        });
        // As a customer's cancel: the promo code can be used again, and staff discounts
        // come back for the next trip (D-033, D-050).
        const promo = await tx.promoRedemption.deleteMany({ where: { bookingId: b.id } });
        const discounts = await tx.customerDiscount.count({ where: { usedOnId: b.id } });
        await this.discounts.giveBack(tx, [b.id]);
        const event = await tx.bookingEvent.create({
          data: {
            bookingId: b.id,
            kind: 'cancelled',
            actorType: 'admin',
            actorId: staff.id,
            data: {
              by: body.by,
              reason,
              ...(b.driverId && { hadDriver: true, driverId: b.driverId }),
            },
          },
        });

        // Both people hear it, also with the app closed (D-058).
        const p = await tripPeople(tx, b.id);
        await this.notifications.notify(tx, {
          userId: b.customerId,
          app: 'customer',
          draft: tripCancelled({ trip: p.trip, to: 'customer' }),
          dedupeKey: `staff_cancelled:${event.id}:customer`,
        });
        if (b.driverId && plan.tellDriver)
          await this.notifications.notify(tx, {
            userId: b.driverId,
            app: 'driver',
            draft:
              plan.tellDriver === 'customer_cancelled'
                ? customerCancelled(p)
                : tripCancelled({ trip: p.trip, to: 'driver' }),
            dedupeKey: `staff_cancelled:${event.id}:driver`,
          });

        await this.audit.write(
          {
            actor: staffActor(staff),
            action: 'booking.cancelled_by_staff',
            category: 'booking',
            resource: { type: 'booking', id: b.id, name: p.trip },
            outcome: 'success',
            reason,
            changes: [
              {
                field: 'status',
                label: 'Status',
                before: STAGE_WORDS[b.status],
                after: 'Cancelled',
              },
              {
                field: 'by',
                label: 'Cancelled for',
                before: null,
                after: CANCEL_BY_WORDS[body.by],
              },
              ...(promo.count
                ? [{ field: 'promo', label: 'Promo code', before: 'Used', after: 'Given back' }]
                : []),
              ...(discounts
                ? [
                    {
                      field: 'discounts',
                      label: 'Staff discounts',
                      before: 'Used',
                      after: 'Given back',
                    },
                  ]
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
        return true;
      },
      { timeout: 15_000 },
    );
    return { changed: kicked };
  }
}

/** The state before the cancel, in the audit record's words. */
const STAGE_WORDS: Record<string, string> = {
  requested: 'No driver yet',
  offered: 'Offered to a driver',
  no_driver_found: 'No driver found',
  accepted: 'Driver on the way',
  arrived_pickup: 'At the pickup',
};
