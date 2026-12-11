import { Injectable, Logger } from '@nestjs/common';
import { customerActor, driverActor } from '../accounts/views.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { DispatchService } from '../dispatch/dispatch.service.js';
import { PrismaService } from '../database/prisma.service.js';
import type { BookingStatus, Prisma } from '../generated/prisma/client.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import type { Owner } from './complaint-photos.service.js';
import { firstWord, namesOf, PERSON, personName } from './people.js';

/** Trips that count as "had a trip together": finished, or cancelled after a driver took it. */
const TOGETHER: BookingStatus[] = [
  'delivered',
  'completed',
  'disputed',
  'cancelled_by_customer',
  'cancelled_by_driver',
];

/** Blocking or unblocking, per person per hour. */
const BLOCK_CHANGES_PER_HOUR = 30;

/**
 * Blocks between customers and drivers (Spec §19 F, D-018). After a trip, a customer can
 * block the driver and a driver the customer. Dispatch never matches the two again and chat
 * between them is closed (see `blockedBetween`), and an offer one of them holds for the
 * other's load right now is withdrawn. The other person is not told; trips, payments and
 * complaints are kept in full; a trip under way is not cancelled.
 */
@Injectable()
export class BlocksService {
  private readonly log = new Logger(BlocksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly limits: RateLimitService,
    private readonly dispatch: DispatchService,
  ) {}

  private async limit(owner: Owner) {
    const hit = await this.limits.hit(`block:${owner.userId}`, BLOCK_CHANGES_PER_HOUR, 3600);
    if (!hit.allowed)
      throw apiError(429, 'TOO_MANY_REQUESTS', { retryAfterSec: hit.retryAfterSec });
  }

  /** The people this person blocked, newest first: drivers by full name, customers by first name. */
  async list(owner: Owner) {
    const rows = await this.prisma.userBlock.findMany({
      where: { blockerId: owner.userId, active: true },
      orderBy: { createdAt: 'desc' },
    });
    const names = await namesOf(
      this.prisma,
      rows.map((r) => r.blockedId),
    );
    return rows.map((r) => {
      const role = r.blockerRole === 'customer' ? 'driver' : 'customer';
      const name = personName(names.get(r.blockedId), role);
      return {
        id: r.blockedId,
        name: role === 'customer' ? firstWord(name) : name,
        at: r.createdAt.toISOString(),
      };
    });
  }

  /** Whether the two had a trip together, with `owner` on their own side of it. */
  private async tripTogether(owner: Owner, other: string) {
    const where: Prisma.BookingWhereInput =
      owner.app === 'customer'
        ? {
            customerId: owner.userId,
            OR: [
              { driverId: other, status: { in: TOGETHER } },
              { events: { some: { kind: 'driver_cancelled', actorId: other } } },
            ],
          }
        : {
            customerId: other,
            OR: [
              { driverId: owner.userId, status: { in: TOGETHER } },
              { events: { some: { kind: 'driver_cancelled', actorId: owner.userId } } },
            ],
          };
    return (await this.prisma.booking.count({ where })) > 0;
  }

  /** POST /blocks. Blocking someone already blocked is fine. */
  async block(owner: Owner, userId: string, client: ClientInfo) {
    if (userId === owner.userId) throw apiError(422, 'CANNOT_BLOCK_SELF');
    await this.limit(owner);
    if (!(await this.tripTogether(owner, userId))) throw apiError(422, 'NO_TRIP_TOGETHER');
    const had = await this.prisma.userBlock.findFirst({
      where: { blockerId: owner.userId, blockedId: userId, active: true },
    });
    if (had) return this.withdrawOffers(owner.userId, userId);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.userBlock.create({
          data: { blockerId: owner.userId, blockerRole: owner.app, blockedId: userId },
        });
        await this.record(tx, owner, userId, 'user_block.added', client);
      });
    } catch (e) {
      // The same block sent twice at once: the other request made it.
      if ((e as { code?: string }).code !== 'P2002') throw e;
    }
    return this.withdrawOffers(owner.userId, userId);
  }

  /**
   * An offer already on the driver's phone for the other's load ends now and dispatch asks
   * the next driver. A trip they already share keeps going (D-030: a running trip
   * finishes; Cancel and Safety cover the rest). The block is saved either way: if this
   * fails, the offer simply runs out (20 seconds) and accepting it is refused.
   */
  private async withdrawOffers(a: string, b: string) {
    await this.dispatch.withdrawBlocked(a, b).catch((e: unknown) => {
      this.log.warn(`Could not withdraw offers after a block: ${String(e)}`);
    });
    return { ok: true as const };
  }

  /** DELETE /blocks/:userId. Unblocking someone not blocked is fine; the record is kept. */
  async unblock(owner: Owner, userId: string, client: ClientInfo) {
    await this.limit(owner);
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.userBlock.updateMany({
        where: { blockerId: owner.userId, blockedId: userId, active: true },
        data: { active: null, liftedAt: new Date() },
      });
      if (count) await this.record(tx, owner, userId, 'user_block.lifted', client);
    });
    return { ok: true as const };
  }

  private async record(
    tx: Prisma.TransactionClient,
    owner: Owner,
    userId: string,
    action: string,
    client: ClientInfo,
  ) {
    const people = await tx.user.findMany({
      where: { id: { in: [owner.userId, userId] } },
      select: { id: true, ...PERSON.select },
    });
    const me = personName(
      people.find((p) => p.id === owner.userId),
      owner.app,
    );
    const role = owner.app === 'customer' ? 'driver' : 'customer';
    const them = personName(
      people.find((p) => p.id === userId),
      role,
    );
    await this.audit.write(
      {
        actor:
          owner.app === 'customer'
            ? customerActor(owner.userId, me)
            : driverActor(owner.userId, me),
        action,
        category: 'account',
        resource: { type: role, id: userId, name: them },
        outcome: 'success',
        source: owner.app === 'customer' ? 'customer_app' : 'driver_app',
        client,
        related:
          owner.app === 'customer'
            ? { customerId: owner.userId, driverId: userId }
            : { customerId: userId, driverId: owner.userId },
      },
      tx,
    );
  }
}
