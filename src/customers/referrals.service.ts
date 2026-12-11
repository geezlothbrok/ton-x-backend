import { Injectable } from '@nestjs/common';
import { customerActor } from '../accounts/views.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import type { referralView } from './customer-account.schemas.js';
import {
  DELIVERED_STATUSES,
  INVITE_TRIES_PER_HOUR,
  newInviteCode,
  tidyInviteCode,
} from './referrals.rules.js';
import type { z } from 'zod';

export const isUniqueClash = (e: unknown) => (e as { code?: string }).code === 'P2002';

/**
 * Invite codes (CInvite). Each customer has one code, made the first time they open the
 * page and never changed. A new customer may type someone else's code once, at set-up and
 * before their first booking; nobody can use their own. No reward is attached (none
 * decided): the inviter only sees the counts.
 */
@Injectable()
export class ReferralsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly limits: RateLimitService,
  ) {}

  /** GET /customers/me/referral. */
  async mine(userId: string): Promise<z.infer<typeof referralView>> {
    const profile = await this.prisma.customerProfile.findUnique({
      where: { userId },
      select: { inviteCode: true },
    });
    if (!profile) throw apiError(401, 'NOT_SIGNED_IN');
    const code = profile.inviteCode ?? (await this.issue(userId));
    const [joined, delivered] = await Promise.all([
      this.prisma.referral.count({ where: { inviterId: userId } }),
      this.prisma.referral.count({
        where: {
          inviterId: userId,
          invitee: { bookings: { some: { status: { in: [...DELIVERED_STATUSES] } } } },
        },
      }),
    ]);
    return { code, reward: null, joined, delivered };
  }

  /** Makes the customer's code. Two first visits at once get the same code. */
  private async issue(userId: string): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = newInviteCode();
      try {
        const { count } = await this.prisma.customerProfile.updateMany({
          where: { userId, inviteCode: null },
          data: { inviteCode: code },
        });
        if (count) return code;
        const made = await this.prisma.customerProfile.findUnique({
          where: { userId },
          select: { inviteCode: true },
        });
        if (made?.inviteCode) return made.inviteCode;
        throw apiError(401, 'NOT_SIGNED_IN');
      } catch (e) {
        // Another customer already has this code: draw again.
        if (!isUniqueClash(e)) throw e;
      }
    }
    throw new Error('Could not make a unique invite code');
  }

  /** Typing codes is limited per person, right or wrong, so codes cannot be guessed. */
  async checkTries(userId: string) {
    const hit = await this.limits.hit(`invite-code:${userId}`, INVITE_TRIES_PER_HOUR, 3600);
    if (!hit.allowed)
      throw apiError(429, 'TOO_MANY_REQUESTS', { retryAfterSec: hit.retryAfterSec });
  }

  /**
   * Credits `raw` to its owner for this new customer, inside the profile save. Sending the
   * same code again is fine (a retry); another code once credited is refused, as is a code
   * typed after the first booking.
   */
  async attribute(
    tx: Prisma.TransactionClient,
    inviteeId: string,
    inviteeName: string,
    raw: string,
    client: ClientInfo,
  ) {
    const code = tidyInviteCode(raw);
    const inviter = code
      ? await tx.customerProfile.findUnique({
          where: { inviteCode: code },
          select: { userId: true, fullName: true },
        })
      : null;
    if (!code || !inviter) throw apiError(422, 'INVITE_CODE_UNKNOWN', { field: 'inviteCode' });
    if (inviter.userId === inviteeId)
      throw apiError(422, 'OWN_INVITE_CODE', { field: 'inviteCode' });
    const had = await tx.referral.findUnique({ where: { inviteeId } });
    if (had) {
      if (had.inviterId === inviter.userId) return;
      throw apiError(409, 'INVITE_ALREADY_USED', { field: 'inviteCode' });
    }
    if (await tx.booking.count({ where: { customerId: inviteeId } }))
      throw apiError(409, 'INVITE_TOO_LATE', { field: 'inviteCode' });
    await tx.referral.create({ data: { inviteeId, inviterId: inviter.userId, code } });
    await this.audit.write(
      {
        actor: customerActor(inviteeId, inviteeName),
        action: 'customer.joined_with_invite',
        category: 'account',
        resource: { type: 'customer', id: inviter.userId, name: inviter.fullName ?? undefined },
        outcome: 'success',
        source: 'customer_app',
        changes: [{ field: 'inviteCode', label: 'Invite code', before: null, after: code }],
        client,
        related: { customerId: inviteeId },
      },
      tx,
    );
  }
}
