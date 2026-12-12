import { Global, Injectable, Module } from '@nestjs/common';
import { staffActor } from '../admin-auth/actor.js';
import {
  discountOnP,
  discountsLabel,
  LABEL_MAX,
  cedisWords,
} from '../adjustments/adjustment.rules.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma, Staff } from '../generated/prisma/client.js';
import { discountGiven } from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { toCedis } from '../pricing/money.js';
import { SettingsService } from '../settings/settings.service.js';

type Db = PrismaService | Prisma.TransactionClient;
type Tx = Prisma.TransactionClient;

/** Given, not used on a booking and not removed. */
const OPEN = { usedOnId: null, removedAt: null } as const;

/**
 * Staff discounts (D-033): money off a customer's next trip. Every change to one customer's
 * discounts (giving, removing, using on a booking, a trip's "Discount on next trip") holds
 * that customer's row, so two bookings at once cannot both use the same discount and two
 * staff cannot pass the most off one trip together.
 */
@Injectable()
export class DiscountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
  ) {}

  /** The customer's open discounts, oldest first. */
  open(db: Db, customerId: string) {
    return db.customerDiscount.findMany({
      where: { customerId, ...OPEN },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * What counts against the most off one trip: open discounts, and trip discounts waiting
   * for a second admin (pesewas).
   */
  async heldP(db: Db, customerId: string): Promise<number> {
    // One query at a time: `db` may be a transaction, which runs one query at once.
    const open = await db.customerDiscount.aggregate({
      where: { customerId, ...OPEN },
      _sum: { amountP: true },
    });
    const waiting = await db.bookingAdjustment.aggregate({
      where: { kind: 'discount', status: 'waiting_approval', booking: { customerId } },
      _sum: { amountP: true },
    });
    return (open._sum.amountP ?? 0) + (waiting._sum.amountP ?? 0);
  }

  /** What the open discounts add up to (pesewas): ACustomer's "Off next trip". */
  async openP(db: Db, customerId: string): Promise<number> {
    const r = await db.customerDiscount.aggregate({
      where: { customerId, ...OPEN },
      _sum: { amountP: true },
    });
    return r._sum.amountP ?? 0;
  }

  /** Holds the customer's row until the transaction ends; false when there is no customer. */
  async lockCustomer(tx: Tx, customerId: string): Promise<{ name: string | null } | null> {
    const [row] = await tx.$queryRaw<{ full_name: string | null }[]>`
      SELECT c.full_name FROM customer_profiles c JOIN users u ON u.id = c.user_id
      WHERE c.user_id = ${customerId}::uuid AND u.deleted_at IS NULL FOR UPDATE OF c`;
    return row ? { name: row.full_name } : null;
  }

  /** The quote's note of what the open discounts take off (the app's review screen). */
  async summary(customerId: string): Promise<{ amountP: number; label: string } | null> {
    const open = await this.open(this.prisma, customerId);
    if (!open.length) return null;
    return {
      amountP: open.reduce((s, d) => s + d.amountP, 0),
      label: discountsLabel(open.map((d) => d.label)),
    };
  }

  /**
   * Uses every open discount on a new booking (inside its transaction, before the booking
   * is saved): answers what comes off and the ids, to mark with `markUsed` once saved.
   */
  async take(tx: Tx, customerId: string, subtotalP: number) {
    await this.lockCustomer(tx, customerId);
    const open = await this.open(tx, customerId);
    return {
      discountP: discountOnP(
        open.map((d) => d.amountP),
        subtotalP,
      ),
      ids: open.map((d) => d.id),
    };
  }

  async markUsed(tx: Tx, ids: string[], bookingId: string) {
    if (!ids.length) return;
    await tx.customerDiscount.updateMany({
      where: { id: { in: ids }, ...OPEN },
      data: { usedOnId: bookingId, usedAt: new Date() },
    });
  }

  /** A cancelled booking gives its discounts back for the next trip (D-033). */
  async giveBack(tx: Tx, bookingIds: string[]) {
    if (!bookingIds.length) return;
    await tx.customerDiscount.updateMany({
      where: { usedOnId: { in: bookingIds } },
      data: { usedOnId: null, usedAt: null },
    });
  }

  /**
   * Saves a discount and tells the customer (the caller holds the customer's row and has
   * checked the limit). `adjustmentId` links one made from a trip's money change.
   */
  async create(
    tx: Tx,
    d: { customerId: string; amountP: number; label: string; givenById: string },
    adjustmentId?: string,
  ) {
    const saved = await tx.customerDiscount.create({
      data: { ...d, ...(adjustmentId && { adjustmentId }) },
    });
    await this.notifications.notify(tx, {
      userId: d.customerId,
      app: 'customer',
      draft: discountGiven({ amount: toCedis(d.amountP), label: d.label }),
      dedupeKey: `discount:${saved.id}`,
    });
    return saved;
  }

  /** ACustomer "Give discount": whole cedis, a label the customer sees (D-033). */
  async give(
    staff: Staff,
    customerId: string,
    amount: number,
    rawLabel: string,
    client: ClientInfo,
  ) {
    const label = rawLabel.trim().replace(/\s+/g, ' ');
    if (!label) throw apiError(422, 'LABEL_NEEDED');
    if (label.length > LABEL_MAX) throw apiError(422, 'LABEL_TOO_LONG', { max: LABEL_MAX });
    if (!Number.isInteger(amount) || amount < 1) throw apiError(422, 'AMOUNT_INVALID');
    const amountP = amount * 100;
    // "Most discount on one trip" from Settings (D-033, D-037).
    const { maxDiscountP } = await this.settings.current();
    await this.prisma.$transaction(async (tx) => {
      const c = await this.lockCustomer(tx, customerId);
      if (!c) throw apiError(404, 'NOT_FOUND');
      const held = await this.heldP(tx, customerId);
      if (held + amountP > maxDiscountP)
        throw apiError(422, 'TOO_MUCH', { most: toCedis(Math.max(0, maxDiscountP - held)) });
      const before = await this.openP(tx, customerId);
      const saved = await this.create(tx, { customerId, amountP, label, givenById: staff.id });
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'customer.discount_given',
          category: 'payment',
          resource: { type: 'customer', id: customerId, name: c.name ?? undefined },
          outcome: 'success',
          source: 'admin_dashboard',
          changes: [
            {
              field: 'discounts',
              label: 'Off next trip',
              before: cedisWords(before),
              after: cedisWords(before + amountP),
            },
            { field: 'label', label: 'Label', before: null, after: label },
          ],
          client,
          related: { customerId, staffId: staff.id },
          correlationId: saved.id,
        },
        tx,
      );
    });
  }

  /**
   * "Remove" on the Give discount page. A discount already used or removed (by someone else)
   * changes nothing: the answer shows what is left.
   */
  async remove(staff: Staff, customerId: string, discountId: string, client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const c = await this.lockCustomer(tx, customerId);
      if (!c) throw apiError(404, 'NOT_FOUND');
      const d = await tx.customerDiscount.findFirst({
        where: { id: discountId, customerId, ...OPEN },
      });
      if (!d) return;
      const before = await this.openP(tx, customerId);
      await tx.customerDiscount.update({
        where: { id: d.id },
        data: { removedAt: new Date(), removedById: staff.id },
      });
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'customer.discount_removed',
          category: 'payment',
          resource: { type: 'customer', id: customerId, name: c.name ?? undefined },
          outcome: 'success',
          source: 'admin_dashboard',
          changes: [
            {
              field: 'discounts',
              label: 'Off next trip',
              before: cedisWords(before),
              after: cedisWords(before - d.amountP),
            },
            { field: 'label', label: 'Label', before: d.label, after: null },
          ],
          client,
          related: { customerId, staffId: staff.id },
          correlationId: d.id,
        },
        tx,
      );
    });
  }

  /** ACustomer "Off next trip": the open discounts, in cedis. */
  async forCustomer(customerId: string) {
    const open = await this.open(this.prisma, customerId);
    return open.map((d) => ({ id: d.id, amount: toCedis(d.amountP), label: d.label }));
  }
}

/** Global: bookings, quotes, the admin customer page and trip money changes use it. */
@Global()
@Module({ providers: [DiscountsService], exports: [DiscountsService] })
export class DiscountsModule {}
