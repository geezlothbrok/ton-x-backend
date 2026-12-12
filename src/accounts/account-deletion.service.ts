import { Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { PhoneApp } from '../auth/auth.types.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { LATER_CURRENT_MINUTES, SEARCH_SECONDS } from '../dispatch/rules.js';
import type { Prisma } from '../generated/prisma/client.js';
import { FeesLedger } from '../money/fees-ledger.service.js';
import { toCedis } from '../pricing/money.js';
import { StorageService } from '../storage/storage.service.js';
import { CANCELLED_LOADS, FINISHED_FOR_DRIVER, onTripForDeletion } from './deletion.rules.js';
import { customerActor, driverActor } from './views.js';

/**
 * "Delete account" in either app (CDelete, DDelete; D-042). One person can be a customer and
 * a driver on the same number, so deleting in one app removes only that side: its profile,
 * settings and saved places, open staff discounts, and that app's sessions. When no side is left, the person's
 * phone number and linked Google or Apple accounts are erased too and every session ends.
 * The `users` row stays (without personal details) so past trips and payments still add up;
 * the number can sign up again as a new account. Accepted policy versions are kept as the
 * record of what was agreed.
 *
 * Deleting the driver side also deletes their paper and truck photos from storage, and
 * retires their truck so its plate can be registered again by the truck's next driver.
 * Finished trips stay (D-055 item 11): like a deleted customer's bookings they keep the
 * person's `users` row, with the truck, money, fee weeks, photos and ratings, but the driver
 * profile (name, date of birth, emergency contact, papers) is gone, so customers and staff
 * see "Former driver".
 */
@Injectable()
export class AccountDeletionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly fees: FeesLedger,
  ) {}

  async deleteSide(userId: string, app: PhoneApp, client: ClientInfo): Promise<void> {
    let photos: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        include: { customer: true, driver: true },
      });
      const name = (app === 'customer' ? user.customer : user.driver)?.fullName;
      if (app === 'customer') {
        // Bookings not yet picked up are cancelled (free before the driver arrives, D-051);
        // trips under way will refuse deletion once they exist (step 4).
        const open = await tx.booking.findMany({
          where: {
            customerId: userId,
            status: { in: ['requested', 'offered', 'no_driver_found', 'accepted'] },
          },
          select: { id: true },
        });
        if (open.length) {
          const ids = open.map((b) => b.id);
          await withdrawOffers(tx, ids);
          await tx.booking.updateMany({
            where: { id: { in: ids } },
            data: {
              status: 'cancelled_by_customer',
              cancelledAt: new Date(),
              cancelReason: 'account_deleted',
            },
          });
          await tx.promoRedemption.deleteMany({ where: { bookingId: { in: ids } } });
          await tx.bookingEvent.createMany({
            data: ids.map((bookingId) => ({
              bookingId,
              kind: 'cancelled' as const,
              actorType: 'customer' as const,
              actorId: userId,
              data: { reason: 'account_deleted' },
            })),
          });
        }
        await this.closeDiscounts(
          tx,
          userId,
          open.map((b) => b.id),
        );
        // The profile photo goes with the profile (D-107), and the photos of their goods
        // with the account (D-110); the files after the commit. The trips themselves stay.
        if (user.customer?.photoKey) photos.push(user.customer.photoKey);
        const loads = await tx.bookingPhoto.findMany({
          where: { booking: { customerId: userId } },
          select: { storageKey: true },
        });
        photos.push(...loads.map((l) => l.storageKey));
        await tx.bookingPhoto.deleteMany({ where: { booking: { customerId: userId } } });
        await tx.customerProfile.deleteMany({ where: { userId } });
      } else {
        // TON X fees must be paid first (D-055); the ones reported paid can wait for staff.
        const owed = await this.fees.owed(tx, userId);
        if (owed > 0) throw apiError(409, 'FEES_OWED', { amount: toCedis(owed) });
        await this.releaseLoads(tx, userId);
        const files = await tx.driverFile.findMany({ where: { driverId: userId } });
        photos = files.map((f) => f.storageKey);
        if (user.driver?.vehicleId) {
          await tx.vehicle.update({
            where: { id: user.driver.vehicleId },
            data: { activePlate: null, retiredAt: new Date() },
          });
        }
        // Staff still see who drove the old trips (owner, D-081); customers see "Former driver".
        if (user.driver?.fullName) {
          await tx.user.update({
            where: { id: userId },
            data: { formerDriverName: user.driver.fullName },
          });
        }
        await tx.driverProfile.deleteMany({ where: { userId } });
      }

      const otherSideLeft = app === 'customer' ? user.driver !== null : user.customer !== null;
      const now = new Date();
      if (otherSideLeft) {
        await tx.session.updateMany({
          where: { userId, app, revokedAt: null },
          data: { revokedAt: now, revokeReason: 'deleted' },
        });
      } else {
        await tx.user.update({ where: { id: userId }, data: { phone: null, deletedAt: now } });
        await tx.userIdentity.deleteMany({ where: { userId } });
        await tx.session.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: now, revokeReason: 'deleted' },
        });
      }
      await this.audit.write(
        {
          actor: app === 'customer' ? customerActor(userId, name) : driverActor(userId, name),
          action: app === 'customer' ? 'customer.account_deleted' : 'driver.account_deleted',
          category: 'account',
          resource: { type: app, id: userId },
          outcome: 'success',
          reason: otherSideLeft
            ? `Deleted the ${app} account; the other app's account stays`
            : 'Deleted the account; personal details erased',
          source: app === 'customer' ? 'customer_app' : 'driver_app',
          client,
          related: app === 'customer' ? { customerId: userId } : { driverId: userId },
        },
        tx,
      );
    });
    // Only after the deletion is saved; a leftover file is logged, never kept on purpose.
    await this.storage.removeQuietly(photos);
  }

  /**
   * Staff discounts end with the customer account (D-033, D-065 follow-up), like the rest of
   * its personal data: open ones (and ones used on the bookings just cancelled, which would
   * otherwise come back) are closed as removed, with no staff member, and a trip's "Discount
   * on next trip" still waiting for a second admin is declined, so nobody can approve money
   * for an account that no longer exists. Used discounts stay with their trips.
   */
  private async closeDiscounts(
    tx: Prisma.TransactionClient,
    customerId: string,
    cancelledIds: string[],
  ) {
    const now = new Date();
    await tx.customerDiscount.updateMany({
      where: {
        customerId,
        removedAt: null,
        OR: [{ usedOnId: null }, { usedOnId: { in: cancelledIds } }],
      },
      data: { usedOnId: null, usedAt: null, removedAt: now, removedById: null },
    });
    const waiting = await tx.bookingAdjustment.findMany({
      where: { kind: 'discount', status: 'waiting_approval', booking: { customerId } },
      select: { id: true, bookingId: true, amountP: true, requestedById: true },
    });
    if (!waiting.length) return;
    await tx.bookingAdjustment.updateMany({
      where: { id: { in: waiting.map((a) => a.id) }, status: 'waiting_approval' },
      data: { status: 'declined', decidedAt: now },
    });
    await tx.bookingEvent.createMany({
      data: waiting.map((a) => ({
        bookingId: a.bookingId,
        kind: 'adjustment_declined' as const,
        actorType: 'system' as const,
        data: {
          adjustmentId: a.id,
          kind: 'discount',
          amountP: a.amountP,
          requestedById: a.requestedById,
          reason: 'account_deleted',
        },
      })),
    });
  }

  /**
   * A driver leaving gives back every load they hold (D-051): a later load returns to the
   * list for other drivers, the load they were driving to is offered again at the same
   * price. A trip from the pickup on, until the cash is confirmed, refuses the deletion.
   * Past cancelled loads forget them; the events and audit log keep who it was. Finished
   * trips (completed, or closed as not paid) keep them, for the business records and the
   * customer's history (D-055 item 11).
   */
  private async releaseLoads(tx: Prisma.TransactionClient, driverId: string) {
    const held = await tx.booking.findMany({
      where: { driverId, status: { notIn: [...FINISHED_FOR_DRIVER, ...CANCELLED_LOADS] } },
    });
    if (held.some((b) => onTripForDeletion(b.status))) throw apiError(409, 'ON_TRIP');
    const now = Date.now();
    const soon = now + LATER_CURRENT_MINUTES * 60_000;
    for (const b of held) {
      const current = !b.pickupAt || b.pickupAt.getTime() <= soon;
      const ends = new Date(Math.max(b.pickupAt?.getTime() ?? 0, now + SEARCH_SECONDS * 1000));
      await tx.booking.update({
        where: { id: b.id },
        data: {
          status: 'requested',
          driverId: null,
          vehicleId: null,
          acceptedAt: null,
          assignedById: null,
          ...(current
            ? { searchStartedAt: new Date(now), searchEndsAt: ends }
            : { searchEndsAt: null }),
        },
      });
      await tx.bookingEvent.create({
        data: {
          bookingId: b.id,
          kind: current ? 'driver_cancelled' : 'given_back',
          actorType: 'driver',
          actorId: driverId,
          data: { reason: 'account_deleted', driverId },
        },
      });
    }
    // Loads offered to this driver go back to the search (the sweep offers them again).
    const offers = await tx.bookingOffer.findMany({ where: { driverId, status: 'pending' } });
    await withdrawOffers(
      tx,
      offers.map((o) => o.bookingId),
    );
    await tx.booking.updateMany({
      where: { driverId, status: { in: [...CANCELLED_LOADS] } },
      data: { driverId: null, vehicleId: null },
    });
  }
}

/** Closes open offers for these bookings; a booking waiting on one goes back to the search. */
async function withdrawOffers(tx: Prisma.TransactionClient, bookingIds: string[]) {
  if (!bookingIds.length) return;
  const open = await tx.bookingOffer.findMany({
    where: { bookingId: { in: bookingIds }, status: 'pending' },
    select: { id: true },
  });
  if (!open.length) return;
  const ids = open.map((o) => o.id);
  await tx.driverPresence.updateMany({ where: { offerId: { in: ids } }, data: { offerId: null } });
  await tx.bookingOffer.updateMany({
    where: { id: { in: ids } },
    data: { status: 'withdrawn', answeredAt: new Date() },
  });
  await tx.booking.updateMany({
    where: { id: { in: bookingIds }, status: 'offered' },
    data: { status: 'requested' },
  });
}
