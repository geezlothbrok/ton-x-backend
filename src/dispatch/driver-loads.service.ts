import { blockedBetween } from '../complaints/blocked.js';
import { Injectable } from '@nestjs/common';
import { driverActor } from '../accounts/views.js';
import { AuditService } from '../audit/audit.service.js';
import { numberOf, tripNumber } from '../bookings/trip-number.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { driverCancelled } from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { firstNameOf } from '../notifications/trip-people.js';
import { DispatchService } from './dispatch.service.js';
import { LATER_CURRENT_MINUTES, LATER_SEARCH_MINUTES } from './rules.js';

/**
 * A driver's own changes to loads (D-051): taking a later load ahead of the day, giving it
 * back, and cancelling the load they are driving to (it is offered again at the same
 * price, without them: D-006).
 */
@Injectable()
export class DriverLoadsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatch: DispatchService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  /** DTripsAhead "Take it". Only one driver gets it; their loads must be 3 hours apart. */
  async take(driverId: string, id: string, client: ClientInfo) {
    await this.prisma.$transaction(
      async (tx) => {
        const found = await tx.booking.findUnique({ where: { number: numberOf(id) } });
        if (!found) throw apiError(404, 'NOT_FOUND');
        await this.dispatch.lockBooking(tx, found.id);
        await this.dispatch.lockDriver(tx, driverId);
        const b = await tx.booking.findUniqueOrThrow({ where: { id: found.id } });
        if (b.driverId === driverId) return; // already theirs
        if (b.status !== 'requested' || b.searchEndsAt || !b.pickupAt)
          throw apiError(409, 'LOAD_TAKEN');
        const d = await tx.driverProfile.findUnique({
          where: { userId: driverId },
          include: { vehicle: true },
        });
        if (d?.approval !== 'approved') throw apiError(403, 'NOT_APPROVED');
        if (!d.vehicle || d.vehicle.truckTypeId !== b.truckTypeId)
          throw apiError(409, 'WRONG_TRUCK');
        const why = await this.dispatch.whyNotVehicle(tx, b, d.vehicle.id);
        if (why) throw apiError(409, 'NOT_ELIGIBLE');
        if (await this.dispatch.busyElsewhere(tx, driverId, b)) throw apiError(409, 'TIME_CLASH');
        if (await blockedBetween(tx, b.customerId, driverId)) throw apiError(409, 'LOAD_TAKEN');

        await this.dispatch.giveTo(tx, b, driverId, d.vehicle.id, null);
        await tx.bookingEvent.create({
          data: { bookingId: b.id, kind: 'taken_ahead', actorType: 'driver', actorId: driverId },
        });
        await this.audit.write(
          {
            actor: driverActor(driverId, d.fullName),
            action: 'booking.taken_ahead',
            category: 'booking',
            resource: { type: 'booking', id: b.id, name: tripNumber(b.number) },
            outcome: 'success',
            source: 'driver_app',
            client,
            related: { bookingId: b.id, customerId: b.customerId, driverId },
          },
          tx,
        );
      },
      { timeout: 15_000 },
    );
  }

  /**
   * DTripsAhead "Give it back": up to an hour before pickup (after that the driver
   * cancels the trip instead). Closer than 30 minutes, the search for another driver
   * starts straight away.
   */
  async drop(driverId: string, id: string, client: ClientInfo) {
    const bookingId = await this.prisma.$transaction(async (tx) => {
      const found = await tx.booking.findUnique({ where: { number: numberOf(id) } });
      if (!found || found.driverId !== driverId) throw apiError(404, 'NOT_FOUND');
      await this.dispatch.lockBooking(tx, found.id);
      const b = await tx.booking.findUniqueOrThrow({ where: { id: found.id } });
      if (b.status !== 'accepted' || b.driverId !== driverId || !b.pickupAt)
        throw apiError(409, 'WRONG_STATE');
      const now = Date.now();
      if (b.pickupAt.getTime() <= now + LATER_CURRENT_MINUTES * 60_000)
        throw apiError(409, 'TOO_LATE');
      const searchNow = b.pickupAt.getTime() <= now + LATER_SEARCH_MINUTES * 60_000;
      await tx.booking.update({
        where: { id: b.id },
        data: {
          status: 'requested',
          driverId: null,
          vehicleId: null,
          acceptedAt: null,
          assignedById: null,
          ...(searchNow
            ? this.dispatch.newRound(b.pickupAt)
            : { searchStartedAt: new Date(), searchEndsAt: null }),
        },
      });
      await tx.bookingEvent.create({
        data: { bookingId: b.id, kind: 'given_back', actorType: 'driver', actorId: driverId },
      });
      const driver = await tx.driverProfile.findUnique({
        where: { userId: driverId },
        select: { fullName: true },
      });
      await this.audit.write(
        {
          actor: driverActor(driverId, driver?.fullName),
          action: 'booking.given_back',
          category: 'booking',
          resource: { type: 'booking', id: b.id, name: tripNumber(b.number) },
          outcome: 'success',
          source: 'driver_app',
          client,
          related: { bookingId: b.id, customerId: b.customerId, driverId },
        },
        tx,
      );
      return searchNow ? b.id : null;
    });
    if (bookingId) await this.dispatch.kick(bookingId);
  }

  /**
   * DCancel before reaching the pickup: the load goes back to the search at the same
   * price, and this driver is not asked again for it. After arriving, cancelling has its
   * own rules (step 4). `next`: the next load taken while finishing a trip (D-092).
   */
  async cancel(
    driverId: string,
    reason: { code: string; text?: string } | undefined,
    client: ClientInfo,
    which: 'current' | 'next' = 'current',
  ) {
    const bookingId = await this.prisma.$transaction(async (tx) => {
      const current =
        which === 'next'
          ? await this.dispatch.nextLoad(tx, driverId)
          : await this.dispatch.currentTrip(tx, driverId);
      if (!current) throw apiError(404, 'NOT_FOUND');
      await this.dispatch.lockBooking(tx, current.id);
      const b = await tx.booking.findUniqueOrThrow({ where: { id: current.id } });
      if (b.status !== 'accepted' || b.driverId !== driverId) throw apiError(409, 'WRONG_STATE');
      await tx.booking.update({
        where: { id: b.id },
        data: {
          status: 'requested',
          driverId: null,
          vehicleId: null,
          acceptedAt: null,
          assignedById: null,
          ...this.dispatch.newRound(b.pickupAt),
        },
      });
      // The booking has no driver any more, so the name comes from the driver's profile.
      const driver = await tx.driverProfile.findUnique({
        where: { userId: driverId },
        select: { fullName: true },
      });
      const event = await tx.bookingEvent.create({
        data: {
          bookingId: b.id,
          kind: 'driver_cancelled',
          actorType: 'driver',
          actorId: driverId,
          ...(reason && { data: { reason: reason.code } }),
        },
      });
      // The load is offered again at the same price (D-006); the customer is told (D-058).
      await this.notifications.notify(tx, {
        userId: b.customerId,
        app: 'customer',
        draft: driverCancelled({
          trip: tripNumber(b.number),
          driver: firstNameOf(driver?.fullName, 'Your driver'),
        }),
        dedupeKey: `driver_cancelled:${event.id}`,
      });
      await this.audit.write(
        {
          actor: driverActor(driverId, driver?.fullName),
          action: 'booking.driver_cancelled',
          category: 'booking',
          resource: { type: 'booking', id: b.id, name: tripNumber(b.number) },
          outcome: 'success',
          source: 'driver_app',
          ...(reason && { reason: reason.text ? `${reason.code}: ${reason.text}` : reason.code }),
          client,
          related: { bookingId: b.id, customerId: b.customerId, driverId },
        },
        tx,
      );
      return b.id;
    });
    await this.dispatch.kick(bookingId);
  }
}
