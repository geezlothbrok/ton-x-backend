import { Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { PhoneApp } from '../auth/auth.types.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import { customerActor, driverActor } from './views.js';

/**
 * "Delete account" in either app (CDelete, DDelete; D-042). One person can be a customer and
 * a driver on the same number, so deleting in one app removes only that side: its profile,
 * settings and saved places, and that app's sessions. When no side is left, the person's
 * phone number and linked Google or Apple accounts are erased too and every session ends.
 * The `users` row stays (without personal details) so past trips and payments still add up;
 * the number can sign up again as a new account. Accepted policy versions are kept as the
 * record of what was agreed.
 *
 * Deleting the driver side also deletes their paper and truck photos from storage, and
 * retires their truck so its plate can be registered again by the truck's next driver.
 */
@Injectable()
export class AccountDeletionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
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
        // Bookings nobody has taken yet are cancelled (free); trips under way will
        // refuse deletion once they exist (step 4).
        const open = await tx.booking.findMany({
          where: { customerId: userId, status: { in: ['requested', 'no_driver_found'] } },
          select: { id: true },
        });
        if (open.length) {
          const ids = open.map((b) => b.id);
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
        await tx.customerProfile.deleteMany({ where: { userId } });
      } else {
        const files = await tx.driverFile.findMany({ where: { driverId: userId } });
        photos = files.map((f) => f.storageKey);
        if (user.driver?.vehicleId) {
          await tx.vehicle.update({
            where: { id: user.driver.vehicleId },
            data: { activePlate: null, retiredAt: new Date() },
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
}
