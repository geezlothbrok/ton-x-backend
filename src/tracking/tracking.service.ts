import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { z } from 'zod';
import { customerActor } from '../accounts/views.js';
import { AuditService } from '../audit/audit.service.js';
import { numberOf, tripNumber } from '../bookings/trip-number.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import type { Env } from '../config/env.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaService } from '../database/prisma.service.js';
import { FRESH_SECONDS, minutesFor, roadKm } from '../dispatch/rules.js';
import type { Booking, Prisma, TripTrackingLink } from '../generated/prisma/client.js';
import { firstNameOf } from '../notifications/trip-people.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import {
  blur,
  endedAt,
  LINKS_PER_HOUR,
  linkEndsAt,
  roughHeading,
  showsDriver,
  showsTruck,
  stageOf,
  TOKEN_BYTES,
  TOKEN_SHAPE,
  VIEWS_PER_MINUTE,
} from './tracking.rules.js';
import type { publicTrackingView, trackingLinkView } from './tracking.schemas.js';

type Tx = Prisma.TransactionClient;
type LinkView = z.infer<typeof trackingLinkView>;
type PublicView = z.infer<typeof publicTrackingView>;

/**
 * The receiver's tracking link (CShare, D-053 follow-up). The customer makes one link per
 * trip (sharing again gives the same link) and can stop it; a stopped link is gone, and a
 * new one has a new token. The token is only in the link: the database keeps its HMAC (to
 * find it) and an encrypted copy (so the customer can copy the same link again).
 */
@Injectable()
export class TrackingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly limits: RateLimitService,
    private readonly audit: AuditService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** The link for a token, as the receiver's text and the API give it. */
  urlOf(token: string) {
    return `${this.config.get('TRACKING_URL', { infer: true }).replace(/\/+$/, '')}/${token}`;
  }

  /** "Live tracking link": the trip's link, made the first time. */
  async make(userId: string, id: string, client: ClientInfo): Promise<LinkView> {
    return this.prisma.$transaction(async (tx) => {
      const b = await this.own(tx, userId, id);
      return this.ensure(tx, b, client);
    });
  }

  /**
   * The trip's live link, made if there is none (the caller holds the booking's row). Ended
   * trips get none (`409 TRIP_ENDED`).
   */
  async ensure(tx: Tx, b: Booking, client: ClientInfo): Promise<LinkView> {
    if (endedAt(b)) throw apiError(409, 'TRIP_ENDED');
    const now = new Date();
    const live = await tx.tripTrackingLink.findFirst({
      where: { bookingId: b.id, revokedAt: null },
    });
    if (live && linkEndsAt(b, live.createdAt) > now) return this.viewOf(b, live);
    // A link past its cap on a trip still going: stop it, then make a new one.
    if (live)
      await tx.tripTrackingLink.update({ where: { id: live.id }, data: { revokedAt: now } });
    const hit = await this.limits.hit(`tracking-link:${b.id}`, LINKS_PER_HOUR, 3600);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_REQUESTS', { retryAfter: hit.retryAfterSec });
    const token = this.crypto.token(TOKEN_BYTES);
    const link = await tx.tripTrackingLink.create({
      data: {
        bookingId: b.id,
        tokenHash: this.crypto.hash('tracking', token),
        tokenEnc: this.crypto.encrypt(Buffer.from(token)),
      },
    });
    await this.audit.write(
      {
        actor: customerActor(b.customerId),
        action: 'booking.tracking_link_made',
        category: 'trip',
        resource: { type: 'booking', id: b.id, name: tripNumber(b.number) },
        outcome: 'success',
        source: 'customer_app',
        client,
        related: { bookingId: b.id, customerId: b.customerId },
      },
      tx,
    );
    return this.viewOf(b, link);
  }

  /** "Stop sharing": the link stops working at once. Safe to send twice. */
  async stop(userId: string, id: string, client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const b = await this.own(tx, userId, id);
      const { count } = await tx.tripTrackingLink.updateMany({
        where: { bookingId: b.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (count)
        await this.audit.write(
          {
            actor: customerActor(userId),
            action: 'booking.tracking_link_stopped',
            category: 'trip',
            resource: { type: 'booking', id: b.id, name: tripNumber(b.number) },
            outcome: 'success',
            source: 'customer_app',
            client,
            related: { bookingId: b.id, customerId: userId },
          },
          tx,
        );
    });
  }

  /**
   * The public page (no sign-in): `404 NOT_FOUND` for a token nobody made, `410 LINK_ENDED`
   * once it was stopped or the trip ended (plus the grace), `429` past 60 views a minute
   * from one address.
   */
  async view(token: string, ip: string | null): Promise<PublicView> {
    const hit = await this.limits.hit(`track:${ip ?? 'unknown'}`, VIEWS_PER_MINUTE, 60);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_REQUESTS', { retryAfter: hit.retryAfterSec });
    if (!TOKEN_SHAPE.test(token)) throw apiError(404, 'NOT_FOUND');
    const link = await this.prisma.tripTrackingLink.findUnique({
      where: { tokenHash: this.crypto.hash('tracking', token) },
      include: {
        booking: {
          include: {
            stops: { orderBy: { seq: 'asc' } },
            truckType: { select: { name: true } },
            vehicle: { select: { plate: true } },
            driver: { select: { driver: { select: { fullName: true, presence: true } } } },
          },
        },
      },
    });
    if (!link) throw apiError(404, 'NOT_FOUND');
    const b = link.booking;
    const now = new Date();
    const expiresAt = linkEndsAt(b, link.createdAt);
    if (link.revokedAt || expiresAt <= now) throw apiError(410, 'LINK_ENDED');

    const stage = stageOf(b, now);
    const pickup = b.stops[0];
    const dropoff = b.stops[b.stops.length - 1];
    const p = b.driver?.driver?.presence;
    const truckAt =
      showsTruck(stage) && p?.lat != null && p.lng != null ? { lat: p.lat, lng: p.lng } : null;
    const steps: PublicView['steps'] = [
      { stage: 'booked' as const, at: b.createdAt },
      { stage: 'to_pickup' as const, at: stage === 'booked' ? null : b.acceptedAt },
      { stage: 'at_pickup' as const, at: b.arrivedPickupAt },
      { stage: 'on_the_way' as const, at: b.loadedAt },
      { stage: 'at_dropoff' as const, at: b.arrivedDropoffAt },
      { stage: 'delivered' as const, at: b.deliveredAt },
    ].flatMap((s) => (s.at ? [{ stage: s.stage, at: s.at.toISOString() }] : []));
    return {
      trip: tripNumber(b.number),
      stage,
      from: pickup.area ?? pickup.title,
      to: {
        name: dropoff.title,
        area: dropoff.area ?? dropoff.title,
        at: { lat: dropoff.lat, lng: dropoff.lng },
      },
      truckType: b.truckType.name,
      ...(showsDriver(stage) &&
        b.vehicle && {
          driver: {
            firstName: firstNameOf(b.driver?.driver?.fullName, 'Your driver'),
            plate: b.vehicle.plate,
          },
        }),
      ...(truckAt &&
        p?.receivedAt && {
          truck: {
            at: { lat: blur(truckAt.lat), lng: blur(truckAt.lng) },
            heading: roughHeading(p.heading),
            updatedAt: p.receivedAt.toISOString(),
            signalLost: p.receivedAt.getTime() < now.getTime() - FRESH_SECONDS * 1000,
          },
        }),
      ...(stage === 'on_the_way' &&
        truckAt && {
          etaMin: minutesFor(
            roadKm(
              { latitude: truckAt.lat, longitude: truckAt.lng },
              { latitude: dropoff.lat, longitude: dropoff.lng },
            ),
          ),
        }),
      ...(stage === 'booked' && b.pickupAt && { pickupAt: b.pickupAt.toISOString() }),
      steps,
      expiresAt: expiresAt.toISOString(),
    };
  }

  private viewOf(b: Booking, link: TripTrackingLink): LinkView {
    const token = this.crypto.decrypt(link.tokenEnc).toString();
    return {
      token,
      url: this.urlOf(token),
      expiresAt: linkEndsAt(b, link.createdAt).toISOString(),
    };
  }

  /** The customer's own booking, its row held until the transaction ends. */
  private async own(tx: Tx, userId: string, id: string) {
    const found = await tx.booking.findFirst({
      where: { number: numberOf(id), customerId: userId },
      select: { id: true },
    });
    if (!found) throw apiError(404, 'NOT_FOUND');
    await tx.$queryRaw`SELECT 1 FROM bookings WHERE id = ${found.id}::uuid FOR UPDATE`;
    return tx.booking.findUniqueOrThrow({ where: { id: found.id } });
  }
}
