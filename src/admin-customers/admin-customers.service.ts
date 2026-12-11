import { Injectable } from '@nestjs/common';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { DiscountsService } from '../discounts/discounts.service.js';
import { toCedis } from '../pricing/money.js';
import type { AccountBlock, BlockLength, Prisma, Staff } from '../generated/prisma/client.js';

export type CustomerFilter = 'all' | 'person' | 'business' | 'blocked';
export type BlockLengthName = '7d' | '30d' | 'review';

const LENGTH: Record<BlockLengthName, BlockLength> = {
  '7d': 'days_7',
  '30d': 'days_30',
  review: 'review',
};
const LENGTH_NAME: Record<BlockLength, BlockLengthName> = {
  days_7: '7d',
  days_30: '30d',
  review: 'review',
};
const LENGTH_WORDS: Record<BlockLengthName, string> = {
  '7d': '7 days',
  '30d': '30 days',
  review: 'until reviewed',
};

const activeBlock = (now = new Date()): Prisma.AccountBlockWhereInput => ({
  scope: 'customer',
  liftedAt: null,
  OR: [{ until: null }, { until: { gt: now } }],
});

/** "024 555 0142" or "+233245550142" → "233245550142"; names stay as typed. */
function phoneDigits(q: string): string | null {
  const digits = q.replace(/[\s()+-]/g, '');
  if (!/^\d{3,}$/.test(digits)) return null;
  return digits.startsWith('0') ? `233${digits.slice(1)}` : digits;
}

/**
 * The admin Customers pages (ACustomers, ACustomer). Discounts are real (D-033); trip
 * counts, money spent and ratings are still zero and empty here.
 */
@Injectable()
export class AdminCustomersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly discounts: DiscountsService,
    private readonly settings: SettingsService,
  ) {}

  async list(filter: CustomerFilter, q: string, limit: number) {
    const now = new Date();
    const and: Prisma.CustomerProfileWhereInput[] = [{ user: { deletedAt: null } }];
    if (filter === 'person') and.push({ OR: [{ bookingFor: null }, { bookingFor: 'personal' }] });
    if (filter === 'business') and.push({ bookingFor: 'business' });
    if (filter === 'blocked') and.push({ user: { blocks: { some: activeBlock(now) } } });
    const text = q.trim();
    if (text) {
      const digits = phoneDigits(text);
      and.push(
        digits
          ? { user: { phone: { contains: digits } } }
          : { fullName: { contains: text, mode: 'insensitive' } },
      );
    }
    const where = { AND: and };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.customerProfile.count({ where }),
      this.prisma.customerProfile.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        include: {
          user: {
            select: { phone: true, blocks: { where: activeBlock(now), select: { id: true } } },
          },
        },
      }),
    ]);
    return {
      total,
      rows: rows.map((c) => ({
        id: c.userId,
        name: c.fullName ?? 'No name yet',
        type: c.bookingFor === 'business' ? ('business' as const) : ('person' as const),
        phone: c.user.phone ?? '',
        trips: 0,
        spent: 0,
        blocked: c.user.blocks.length > 0,
      })),
    };
  }

  /** New booking (D-040): the customer behind a phone number, with finished trips and any block. */
  async lookup(phone: string) {
    const user = await this.prisma.user.findUnique({
      where: { phone },
      include: {
        customer: true,
        blocks: { where: activeBlock(), orderBy: { createdAt: 'desc' }, take: 1 },
      },
    });
    // A driver's number with no customer profile yet is "new" here: the booking adds one.
    if (!user?.customer || user.deletedAt) return { customer: null };
    const trips = await this.prisma.booking.count({
      where: { customerId: user.id, status: { in: ['delivered', 'completed'] } },
    });
    const [block] = user.blocks;
    return {
      customer: {
        id: user.id,
        name: user.customer.fullName ?? 'No name yet',
        trips,
        ...(block && {
          blocked: {
            ...(block.until && { until: block.until.toISOString() }),
            reason: block.reason,
          },
        }),
      },
    };
  }

  async detail(id: string) {
    const c = await this.prisma.customerProfile.findFirst({
      where: { userId: id, user: { deletedAt: null } },
      include: {
        user: {
          select: {
            phone: true,
            blocks: {
              where: activeBlock(),
              orderBy: { createdAt: 'desc' },
              take: 1,
              include: { createdBy: { select: { fullName: true } } },
            },
          },
        },
      },
    });
    if (!c) throw apiError(404, 'NOT_FOUND');
    const block = c.user.blocks[0] as
      (AccountBlock & { createdBy: Pick<Staff, 'fullName'> }) | undefined;
    return {
      id: c.userId,
      name: c.fullName ?? 'No name yet',
      type: c.bookingFor === 'business' ? ('business' as const) : ('person' as const),
      phone: c.user.phone ?? '',
      trips: { rows: [], total: 0, cancelled: 0 },
      spent: 0,
      discounts: await this.discounts.forCustomer(c.userId),
      rating: { score: 0, count: 0 },
      // "Most discount on one trip" (D-033), from Settings.
      maxDiscount: toCedis((await this.settings.current()).maxDiscountP),
      ...(block && {
        block: {
          length: LENGTH_NAME[block.length],
          until: block.until?.toISOString() ?? null,
          reason: block.reason,
          by: block.createdBy.fullName,
          at: block.createdAt.toISOString(),
        },
      }),
    };
  }

  async block(
    staff: Staff,
    id: string,
    length: BlockLengthName,
    reasonRaw: string,
    client: ClientInfo,
  ) {
    const reason = reasonRaw.trim();
    if (!reason) throw apiError(422, 'REASON_NEEDED');
    const now = new Date();
    const days = length === '7d' ? 7 : length === '30d' ? 30 : 0;
    await this.prisma.$transaction(async (tx) => {
      // One block at a time: hold the customer's row while checking.
      const found = await tx.$queryRaw<{ full_name: string | null }[]>`
        SELECT c.full_name FROM customer_profiles c JOIN users u ON u.id = c.user_id
        WHERE c.user_id = ${id}::uuid AND u.deleted_at IS NULL FOR UPDATE OF c`;
      if (!found.length) throw apiError(404, 'NOT_FOUND');
      if (await tx.accountBlock.findFirst({ where: { userId: id, ...activeBlock(now) } })) {
        throw apiError(409, 'ALREADY_BLOCKED');
      }
      await tx.accountBlock.create({
        data: {
          userId: id,
          scope: 'customer',
          length: LENGTH[length],
          reason,
          until: days ? new Date(now.getTime() + days * 86_400_000) : null,
          createdById: staff.id,
        },
      });
      const name = found[0]?.full_name ?? undefined;
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'customer.blocked',
          category: 'account',
          resource: { type: 'customer', id, name },
          outcome: 'success',
          reason,
          source: 'admin_dashboard',
          changes: [
            {
              field: 'blocked',
              label: 'Blocked',
              before: 'No',
              after: `Yes, ${LENGTH_WORDS[length]}`,
            },
          ],
          client,
          related: { customerId: id, staffId: staff.id },
        },
        tx,
      );
    });
    return this.detail(id);
  }

  /** ACustomer "Give discount" (D-033); answers the customer page. */
  async giveDiscount(
    staff: Staff,
    id: string,
    body: { amount: number; label: string },
    client: ClientInfo,
  ) {
    await this.discounts.give(staff, id, body.amount, body.label, client);
    return this.detail(id);
  }

  /** "Remove" next to a discount; one already used or removed changes nothing. */
  async removeDiscount(staff: Staff, id: string, discountId: string, client: ClientInfo) {
    await this.discounts.remove(staff, id, discountId, client);
    return this.detail(id);
  }

  async unblock(staff: Staff, id: string, client: ClientInfo) {
    const before = await this.detail(id);
    await this.prisma.$transaction(async (tx) => {
      const lifted = await tx.accountBlock.updateMany({
        where: { userId: id, ...activeBlock() },
        data: { liftedAt: new Date(), liftedById: staff.id },
      });
      if (lifted.count === 0) return;
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'customer.unblocked',
          category: 'account',
          resource: { type: 'customer', id, name: before.name },
          outcome: 'success',
          source: 'admin_dashboard',
          changes: [{ field: 'blocked', label: 'Blocked', before: 'Yes', after: 'No' }],
          client,
          related: { customerId: id, staffId: staff.id },
        },
        tx,
      );
    });
    return this.detail(id);
  }
}
