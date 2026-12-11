import { Injectable } from '@nestjs/common';
import { apiError } from '../common/api-error.js';
import { PrismaService } from '../database/prisma.service.js';
import { Prisma, type BookingStatus } from '../generated/prisma/client.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import {
  aboutOf,
  afterPersonMessage,
  CHAT_LIMIT,
  phoneChat,
  phoneMessage,
  RECENT_TRIP_MS,
  type SupportStatusName,
} from './support.rules.js';
import type { ChatMessage } from './support.schemas.js';

export interface Owner {
  userId: string;
  app: 'customer' | 'driver';
}

type Tx = Prisma.TransactionClient;

/**
 * Messages per person: a short burst, and a ceiling per hour (the trip chat allows 20 a
 * minute, complaint messages 30 an hour; a support chat sits between the two).
 */
const PER_MINUTE = 10;
const PER_HOUR = 60;
const UNDER_WAY: BookingStatus[] = ['accepted', 'arrived_pickup', 'in_transit', 'arrived_dropoff'];

/**
 * The support chat in the phone apps (D-038). Each person has one support request per app;
 * they only ever see their own. A message from them makes it Open, and reopens it when staff
 * had closed it.
 */
@Injectable()
export class SupportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly limits: RateLimitService,
  ) {}

  /** The chat: a greeting, then the newest messages, oldest first. */
  async chat(owner: Owner): Promise<ChatMessage[]> {
    const r = await this.prisma.supportRequest.findUnique({
      where: { userId_role: { userId: owner.userId, role: owner.app } },
      select: {
        createdAt: true,
        messages: {
          orderBy: [{ at: 'desc' }, { id: 'desc' }],
          take: CHAT_LIMIT,
          select: { id: true, sender: true, text: true, at: true },
        },
      },
    });
    return phoneChat((r?.messages ?? []).reverse(), r?.createdAt ?? null);
  }

  /** "Send": the first message starts the request; later ones join it. */
  async send(owner: Owner, textRaw: string): Promise<ChatMessage> {
    const text = textRaw.trim();
    if (!text) throw apiError(422, 'TEXT_NEEDED');
    for (const [key, limit, windowSec] of [
      [`support-min:${owner.userId}`, PER_MINUTE, 60],
      [`support-hour:${owner.userId}`, PER_HOUR, 3600],
    ] as const) {
      const hit = await this.limits.hit(key, limit, windowSec);
      if (!hit.allowed)
        throw apiError(429, 'TOO_MANY_REQUESTS', { retryAfterSec: hit.retryAfterSec });
    }
    try {
      return await this.write(owner, text);
    } catch (e) {
      // Two first messages at the same moment: the other one started the request.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
        return this.write(owner, text);
      throw e;
    }
  }

  private write(owner: Owner, text: string) {
    return this.prisma.$transaction(async (tx) => {
      const [prev] = await tx.$queryRaw<
        { id: string; status: SupportStatusName; booking_id: string | null }[]
      >`SELECT id, status::text AS status, booking_id FROM support_requests
        WHERE user_id = ${owner.userId}::uuid AND role = ${owner.app}::"PartyRole" FOR UPDATE`;
      const next = afterPersonMessage(prev?.status ?? null);
      const now = new Date();
      const trip = next.fresh || !prev?.booking_id ? await this.tripNow(tx, owner, now) : null;
      const requestId = prev
        ? (
            await tx.supportRequest.update({
              where: { id: prev.id },
              data: {
                status: next.status,
                lastAt: now,
                ...(next.fresh
                  ? { about: aboutOf(text), bookingId: trip, closedAt: null, closedById: null }
                  : trip && { bookingId: trip }),
              },
              select: { id: true },
            })
          ).id
        : (
            await tx.supportRequest.create({
              data: {
                userId: owner.userId,
                role: owner.app,
                status: next.status,
                about: aboutOf(text),
                bookingId: trip,
                createdAt: now,
                lastAt: now,
              },
              select: { id: true },
            })
          ).id;
      const m = await tx.supportMessage.create({
        data: { requestId, sender: 'person', text, at: now },
      });
      return phoneMessage(m);
    });
  }

  /** The person's trip under way, or one delivered in the last day: context for staff. */
  private async tripNow(tx: Tx, owner: Owner, now: Date) {
    const b = await tx.booking.findFirst({
      where: {
        ...(owner.app === 'customer' ? { customerId: owner.userId } : { driverId: owner.userId }),
        OR: [
          { status: { in: UNDER_WAY } },
          { deliveredAt: { gt: new Date(now.getTime() - RECENT_TRIP_MS) } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    return b?.id ?? null;
  }
}
