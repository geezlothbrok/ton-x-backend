import type { PrismaService } from '../database/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { appOf, type CampaignAudience, type Channel } from './campaign.rules.js';

type Db = PrismaService | Prisma.TransactionClient;

/** Bookings that count as a trip taken: delivered or later, not cancelled or unfound. */
const TRIP_DONE = ['delivered', 'completed'] as const;

export interface AudienceSpec {
  audience: CampaignAudience;
  channel: Channel;
  lapsedDays?: number | null;
  regions: string[];
  truckCategories: ('light' | 'cargo' | 'towing' | 'container')[];
  /** selected_*: the campaign whose picks to use, or the user ids before it is saved. */
  campaignId?: string;
  picks?: string[];
}

/** Not blocked right now (a block with no end lasts until someone reviews it). */
const notBlocked = (scope: 'customer' | 'driver', now: Date) =>
  ({
    blocks: {
      none: { scope, liftedAt: null, OR: [{ until: null }, { until: { gt: now } }] },
    },
  }) satisfies Prisma.UserWhereInput;

/**
 * Who a campaign is for (Spec §24 E, D-062), as database filters, so the count staff see and
 * the people it is sent to come from the same rule. `marketing: true` keeps only people who
 * turned marketing on for this channel (the eligible ones); without it, everyone the audience
 * describes (the intended ones). Nothing here targets religion, ethnicity or other sensitive
 * traits: only app activity, region, service and the person's own switches.
 */
export function customerWhere(
  s: AudienceSpec,
  marketing: boolean,
  now = new Date(),
): Prisma.CustomerProfileWhereInput {
  const and: Prisma.CustomerProfileWhereInput[] = [
    { user: { deletedAt: null, ...notBlocked('customer', now) } },
  ];
  if (marketing) {
    and.push({ offers: true });
    if (s.channel !== 'app') and.push({ textMessages: true });
  }
  if (s.audience === 'selected_customers')
    and.push(
      s.campaignId
        ? { user: { campaignPicks: { some: { campaignId: s.campaignId } } } }
        : { userId: { in: s.picks ?? [] } },
    );
  if (s.audience === 'customers_with_trips')
    and.push({ user: { bookings: { some: { status: { in: [...TRIP_DONE] } } } } });
  if (s.audience === 'customers_lapsed') {
    const since = new Date(now.getTime() - (s.lapsedDays ?? 60) * 86_400_000);
    // Joined before the period and booked nothing in it.
    and.push(
      { createdAt: { lt: since } },
      { user: { bookings: { none: { createdAt: { gte: since } } } } },
    );
  }
  if (s.regions.length)
    and.push({ user: { bookings: { some: { pickupRegion: { in: s.regions } } } } });
  if (s.truckCategories.length)
    and.push({
      user: { bookings: { some: { truckType: { category: { in: s.truckCategories } } } } },
    });
  return { AND: and };
}

export function driverWhere(
  s: AudienceSpec,
  marketing: boolean,
  now = new Date(),
): Prisma.DriverProfileWhereInput {
  const and: Prisma.DriverProfileWhereInput[] = [
    { approval: 'approved', user: { deletedAt: null, ...notBlocked('driver', now) } },
  ];
  // Drivers have no "Text messages" switch: "Promotions" covers both.
  if (marketing) and.push({ promotions: true });
  if (s.audience === 'drivers_online') and.push({ presence: { online: true } });
  if (s.audience === 'selected_drivers')
    and.push(
      s.campaignId
        ? { user: { campaignPicks: { some: { campaignId: s.campaignId } } } }
        : { userId: { in: s.picks ?? [] } },
    );
  if (s.regions.length) and.push({ journeys: { regions: { hasSome: s.regions } } });
  if (s.truckCategories.length)
    and.push({ vehicle: { truckType: { category: { in: s.truckCategories } } } });
  return { AND: and };
}

/** How many the audience describes, and how many of them can get it (marketing on). */
export async function countAudience(db: Db, s: AudienceSpec) {
  const now = new Date();
  if (appOf(s.audience) === 'driver') {
    // One query at a time: `db` may be a transaction, which runs one query at once.
    const intended = await db.driverProfile.count({ where: driverWhere(s, false, now) });
    const eligible = await db.driverProfile.count({ where: driverWhere(s, true, now) });
    return { intended, eligible };
  }
  const intended = await db.customerProfile.count({ where: customerWhere(s, false, now) });
  const eligible = await db.customerProfile.count({ where: customerWhere(s, true, now) });
  return { intended, eligible };
}

/** The next eligible people after `after` (by user id), checked again at sending time. */
export async function nextBatch(db: Db, s: AudienceSpec, after: string | null, take: number) {
  const now = new Date();
  const cursor = after ? { userId: { gt: after } } : {};
  if (appOf(s.audience) === 'driver')
    return (
      await db.driverProfile.findMany({
        where: { AND: [driverWhere(s, true, now), cursor] },
        orderBy: { userId: 'asc' },
        take,
        select: { userId: true },
      })
    ).map((r) => r.userId);
  return (
    await db.customerProfile.findMany({
      where: { AND: [customerWhere(s, true, now), cursor] },
      orderBy: { userId: 'asc' },
      take,
      select: { userId: true },
    })
  ).map((r) => r.userId);
}
