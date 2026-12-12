import { Injectable } from '@nestjs/common';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma, Promo, Staff, TruckCategory } from '../generated/prisma/client.js';
import { toCedis, wholeCedis } from '../pricing/money.js';
import { QuotesService } from '../quotes/quotes.service.js';
import type { CheckBody, PromoBody } from './promos.schemas.js';
import { ukDate } from '../common/dates.js';

type Db = PrismaService | Prisma.TransactionClient;

/** Ghana time is UTC all year, so "today" is the UTC date. */
const todayYmd = () => new Date().toISOString().slice(0, 10);
const ymdOf = (d: Date) => d.toISOString().slice(0, 10);

/** Bookings that count as a trip for "first trip only": anything not cancelled or unfound. */
const NOT_A_TRIP = ['cancelled_by_customer', 'cancelled_by_driver', 'no_driver_found'] as const;

const WORKS_WORDS: Record<Promo['worksOn'], string> = {
  all: 'any truck',
  light: 'light trucks',
  cargo: 'cargo trucks',
  towing: 'tow trucks',
  container: 'containers',
};

/** "GH₵ 20 off first trip" (APromos "Gives"). */
export const promoGives = (p: Pick<Promo, 'kind' | 'amount' | 'worksOn' | 'firstTripOnly'>) => {
  const off = p.kind === 'cedis' ? `GH₵ ${p.amount} off` : `${p.amount}% off`;
  return p.firstTripOnly ? `${off} first trip` : `${off} ${WORKS_WORDS[p.worksOn]}`;
};

/** "GH₵ 20 off your first trip. Ends 31 Dec." (CPromo). */
const describe = (p: Promo) => {
  const off = p.kind === 'cedis' ? `GH₵ ${p.amount} off` : `${p.amount}% off`;
  const what = p.firstTripOnly ? 'your first trip' : WORKS_WORDS[p.worksOn];
  const ends = ukDate(p.lastDay, {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
  return `${off} ${what}. Ends ${ends}.`;
};

/** Discount in pesewas on a fare, never more than the fare. */
export const discountOn = (p: Pick<Promo, 'kind' | 'amount'>, totalP: number) =>
  Math.min(totalP, p.kind === 'cedis' ? p.amount * 100 : wholeCedis((totalP * p.amount) / 100));

type Status = 'live' | 'ended' | 'stopped';
const statusOf = (p: Promo, used: number): Status =>
  p.stoppedAt ? 'stopped' : ymdOf(p.lastDay) < todayYmd() || used >= p.maxUses ? 'ended' : 'live';

/** Live, ended or stopped, counting its uses (campaigns check it before every batch, D-062). */
export async function promoStatus(db: Db, p: Promo): Promise<Status> {
  return statusOf(p, await db.promoRedemption.count({ where: { promoId: p.id } }));
}

/** A birthday code works this long after the greeting (D-062). */
const BIRTHDAY_CODE_DAYS = 30;

/**
 * Promo codes (APromos, CPromo; D-050). A code works once per customer; cancelling the
 * booking gives it back. Uses are counted from the bookings that used it, and taking
 * the last use is done under a row lock, so a code is never used more than `maxUses`.
 */
@Injectable()
export class PromosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly quotes: QuotesService,
  ) {}

  // ——— Admin ———

  async list() {
    const promos = await this.prisma.promo.findMany({
      orderBy: { createdAt: 'desc' },
      include: { createdBy: true, stoppedBy: true },
    });
    const usage = await this.usage(promos.map((p) => p.id));
    return promos.map((p) => this.view(p, usage.get(p.id)));
  }

  async one(code: string) {
    const p = await this.prisma.promo.findUnique({
      where: { code: code.toUpperCase() },
      include: { createdBy: true, stoppedBy: true },
    });
    if (!p) throw apiError(404, 'NOT_FOUND');
    return this.view(p, (await this.usage([p.id])).get(p.id));
  }

  async create(me: Staff, body: PromoBody, client: ClientInfo) {
    if (body.lastDay < todayYmd()) throw apiError(422, 'INVALID', { field: 'lastDay' });
    const p = await this.prisma.$transaction(async (tx) => {
      if (await tx.promo.findUnique({ where: { code: body.code } }))
        throw apiError(409, 'CODE_TAKEN');
      const created = await tx.promo.create({
        data: { ...body, lastDay: new Date(body.lastDay), createdById: me.id },
        include: { createdBy: true, stoppedBy: true },
      });
      await this.audit.write(
        {
          actor: staffActor(me),
          action: 'promo.created',
          category: 'administration',
          resource: { type: 'promo', id: created.code, name: created.code },
          outcome: 'success',
          source: 'admin_dashboard',
          changes: [
            { field: 'gives', label: 'Gives', before: null, after: promoGives(created) },
            { field: 'maxUses', label: 'Most uses', before: null, after: String(body.maxUses) },
            { field: 'lastDay', label: 'Last day', before: null, after: body.lastDay },
          ],
          client,
          related: { staffId: me.id },
        },
        tx,
      );
      return created;
    });
    return this.view(p, undefined);
  }

  async stop(me: Staff, code: string, reason: string, client: ClientInfo) {
    if (!reason) throw apiError(422, 'REASON_NEEDED');
    const p = await this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM promos WHERE code = ${code.toUpperCase()} FOR UPDATE`;
      if (!locked) throw apiError(404, 'NOT_FOUND');
      const before = await tx.promo.findUniqueOrThrow({ where: { id: locked.id } });
      const used = await tx.promoRedemption.count({ where: { promoId: before.id } });
      if (statusOf(before, used) !== 'live') throw apiError(409, 'NOT_LIVE');
      const after = await tx.promo.update({
        where: { id: before.id },
        data: { stoppedAt: new Date(), stoppedById: me.id, stopReason: reason },
        include: { createdBy: true, stoppedBy: true },
      });
      await this.audit.write(
        {
          actor: staffActor(me),
          action: 'promo.stopped',
          category: 'administration',
          resource: { type: 'promo', id: after.code, name: after.code },
          outcome: 'success',
          source: 'admin_dashboard',
          reason,
          changes: [{ field: 'status', label: 'Status', before: 'Live', after: 'Stopped' }],
          client,
          related: { staffId: me.id },
        },
        tx,
      );
      return after;
    });
    return this.view(p, (await this.usage([p.id])).get(p.id));
  }

  // ——— Customer ———

  /** Codes this customer can still use ("Your codes"). */
  async mine(userId: string) {
    const [promos, used, trips] = await Promise.all([
      this.prisma.promo.findMany({
        where: { stoppedAt: null, lastDay: { gte: new Date(todayYmd()) } },
        orderBy: { lastDay: 'asc' },
      }),
      this.prisma.promoRedemption.findMany({
        where: { customerId: userId },
        select: { promoId: true },
      }),
      this.trips(userId),
    ]);
    const usage = await this.usage(promos.map((p) => p.id));
    const mine = new Set(used.map((u) => u.promoId));
    const allowed = new Set<string>();
    for (const p of promos)
      if ((p.forCampaignId || p.forBirthdays) && (await this.forThem(this.prisma, p, userId)))
        allowed.add(p.id);
    return promos
      .filter((p) => !mine.has(p.id) && statusOf(p, usage.get(p.id)?.used ?? 0) === 'live')
      .filter((p) => !p.firstTripOnly || trips === 0)
      .filter((p) => (!p.forCampaignId && !p.forBirthdays) || allowed.has(p.id))
      .map((p) => ({
        code: p.code,
        discount: p.kind === 'cedis' ? p.amount : 0,
        description: describe(p),
      }));
  }

  /** CPromo "Apply": checks a code, with the discount for this booking when known. */
  async check(userId: string, body: CheckBody) {
    let fare: { totalP: number; category: TruckCategory } | undefined;
    if (body.quoteId && body.truckTypeId) {
      const q = await this.quotes.saved(userId, body.quoteId);
      const price = q?.prices[body.truckTypeId];
      const type = await this.prisma.truckType.findUnique({ where: { id: body.truckTypeId } });
      if (price && type) fare = { totalP: price.totalP, category: type.category };
    }
    const p = await this.usable(this.prisma, userId, body.code, fare?.category, fare?.totalP);
    return {
      code: p.code,
      discount: fare ? toCedis(discountOn(p, fare.totalP)) : p.kind === 'cedis' ? p.amount : 0,
      description: describe(p),
    };
  }

  /**
   * Inside a booking: takes one use of the code under a row lock and records it.
   * Returns the discount in pesewas.
   */
  async redeem(
    tx: Prisma.TransactionClient,
    userId: string,
    code: string,
    booking: { subtotalP: number; category: TruckCategory },
  ) {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM promos WHERE code = ${code.trim().toUpperCase()} FOR UPDATE`;
    if (!locked) throw apiError(404, 'PROMO_UNKNOWN');
    const p = await this.usable(tx, userId, code, booking.category, booking.subtotalP);
    const discountP = discountOn(p, booking.subtotalP);
    // A budget is checked under the row lock, so two bookings at once cannot pass it (D-062).
    if (p.budgetCedis !== null) {
      const given = await tx.promoRedemption.aggregate({
        where: { promoId: p.id },
        _sum: { discountP: true },
      });
      if ((given._sum.discountP ?? 0) + discountP > p.budgetCedis * 100)
        throw apiError(410, 'PROMO_ENDED', { endedOn: new Date().toISOString() });
    }
    return { promo: p, discountP };
  }

  /** Every reason a code cannot be used by this customer, as the app's error codes. */
  private async usable(
    db: Db,
    userId: string,
    raw: string,
    category?: TruckCategory,
    fareP?: number,
  ) {
    const code = raw.trim().toUpperCase();
    const p = await db.promo.findUnique({ where: { code } });
    if (!p) throw apiError(404, 'PROMO_UNKNOWN');
    const used = await db.promoRedemption.count({ where: { promoId: p.id } });
    const status = statusOf(p, used);
    if (status !== 'live') {
      const endedOn = p.stoppedAt ?? (used >= p.maxUses ? new Date() : p.lastDay);
      throw apiError(410, 'PROMO_ENDED', { endedOn: endedOn.toISOString() });
    }
    if (
      await db.promoRedemption.findUnique({
        where: { promoId_customerId: { promoId: p.id, customerId: userId } },
      })
    )
      throw apiError(409, 'PROMO_USED');
    if (p.firstTripOnly && (await this.trips(userId, db)) > 0)
      throw apiError(409, 'PROMO_FIRST_TRIP');
    if (category && p.worksOn !== 'all' && p.worksOn !== category)
      throw apiError(422, 'PROMO_NOT_FOR_TRUCK', { worksOn: p.worksOn });
    if ((p.forCampaignId || p.forBirthdays) && !(await this.forThem(db, p, userId)))
      throw apiError(409, 'PROMO_NOT_FOR_YOU');
    if (fareP !== undefined && p.minFareCedis !== null && fareP < p.minFareCedis * 100)
      throw apiError(422, 'PROMO_MIN_FARE', { minFare: p.minFareCedis });
    return p;
  }

  /** A code kept for a campaign's people or for birthdays: did this customer get it? (D-062) */
  private async forThem(db: Db, p: Promo, userId: string) {
    if (p.forCampaignId)
      return !!(await db.notification.findFirst({
        where: { userId, app: 'customer', campaignId: p.forCampaignId },
        select: { id: true },
      }));
    if (p.forBirthdays)
      return !!(await db.notification.findFirst({
        where: {
          userId,
          app: 'customer',
          kind: 'birthday',
          createdAt: { gte: new Date(Date.now() - BIRTHDAY_CODE_DAYS * 86_400_000) },
        },
        select: { id: true },
      }));
    return true;
  }

  private trips(userId: string, db: Db = this.prisma) {
    return db.booking.count({ where: { customerId: userId, status: { notIn: [...NOT_A_TRIP] } } });
  }

  private async usage(ids: string[]) {
    const rows = await this.prisma.promoRedemption.groupBy({
      by: ['promoId'],
      where: { promoId: { in: ids } },
      _count: { _all: true },
      _sum: { discountP: true },
    });
    return new Map(
      rows.map((r) => [r.promoId, { used: r._count._all, givenP: r._sum.discountP ?? 0 }]),
    );
  }

  private view(
    p: Promo & { createdBy: Staff; stoppedBy: Staff | null },
    u: { used: number; givenP: number } | undefined,
  ) {
    const used = u?.used ?? 0;
    return {
      code: p.code,
      kind: p.kind,
      amount: p.amount,
      worksOn: p.worksOn,
      firstTripOnly: p.firstTripOnly,
      used,
      maxUses: p.maxUses,
      lastDay: ymdOf(p.lastDay),
      status: statusOf(p, used),
      createdBy: p.createdBy.fullName,
      createdAt: p.createdAt.toISOString(),
      ...(p.stoppedAt && {
        stopped: {
          by: p.stoppedBy?.fullName ?? 'A former team member',
          at: p.stoppedAt.toISOString(),
          reason: p.stopReason ?? '',
        },
      }),
      givenSoFar: toCedis(u?.givenP ?? 0),
      minFareCedis: p.minFareCedis,
      budgetCedis: p.budgetCedis,
      keptFor: p.forCampaignId
        ? ('campaign' as const)
        : p.forBirthdays
          ? ('birthdays' as const)
          : null,
    };
  }
}
