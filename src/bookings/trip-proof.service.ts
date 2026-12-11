import { Injectable } from '@nestjs/common';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Staff } from '../generated/prisma/client.js';
import { LINK_SECONDS, StorageService } from '../storage/storage.service.js';
import { proofOf, type TripProof } from './trip-proof.js';
import { numberOf, tripNumber } from './trip-number.js';

/** The truck's saved track is searched this far either side of the delivery. */
const TRACK_WINDOW_MS = 5 * 60_000;

/**
 * ABooking "Proof of delivery" (D-077): the loading photos and PIN check, who received the
 * goods with their signature and photo, where the truck was, the cash confirmations and
 * the ratings. Photos are private: staff get links that stop after LINK_SECONDS, and every
 * opening is a security record, as for complaint evidence (D-018, D-060).
 */
@Injectable()
export class TripProofService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  async open(staff: Staff, id: string, client: ClientInfo): Promise<TripProof> {
    const b = await this.prisma.booking.findUnique({
      where: { number: numberOf(id) },
      include: {
        stops: { where: { kind: 'dropoff' }, orderBy: { seq: 'desc' }, take: 1 },
        events: {
          where: {
            kind: { in: ['loaded', 'pin_wrong', 'pin_locked', 'delivered', 'no_pay_reported'] },
          },
          orderBy: [{ at: 'asc' }, { id: 'asc' }],
        },
        evidence: { orderBy: [{ takenAt: 'asc' }, { id: 'asc' }] },
        ratings: true,
        cashCheckedBy: { select: { fullName: true } },
      },
    });
    if (!b) throw apiError(404, 'NOT_FOUND');
    const trackPoint = b.deliveredAt ? await this.trackNear(b.id, b.deliveredAt) : null;
    const keys = b.evidence.map((e) => e.storageKey).filter((k): k is string => Boolean(k));
    const links = new Map(
      await Promise.all(keys.map(async (k) => [k, await this.storage.link(k)] as const)),
    );
    const proof = proofOf({
      id: tripNumber(b.number),
      booking: b,
      cashCheckedBy: b.cashCheckedBy?.fullName ?? null,
      events: b.events,
      evidence: b.evidence,
      ratings: b.ratings,
      dropoff: b.stops[0] ?? null,
      trackPoint,
      links,
      expiresAt: new Date(Date.now() + LINK_SECONDS * 1000),
    });
    await this.audit.write({
      actor: staffActor(staff),
      action: 'booking.proof_viewed',
      category: 'booking',
      resource: { type: 'booking', id: b.id, name: tripNumber(b.number) },
      outcome: 'success',
      source: 'admin_dashboard',
      security: true,
      changes: [{ field: 'files', label: 'Files', before: null, after: String(links.size) }],
      client,
      related: {
        bookingId: b.id,
        customerId: b.customerId,
        ...(b.driverId && { driverId: b.driverId }),
      },
    });
    return proof;
  }

  /** The truck's saved point nearest the moment it was marked delivered. */
  private async trackNear(bookingId: string, at: Date) {
    const rows = await this.prisma.$queryRaw<
      { lat: number; lng: number; accuracy_m: number; recorded_at: Date }[]
    >`
      SELECT lat, lng, accuracy_m, recorded_at FROM driver_location_points
      WHERE booking_id = ${bookingId}::uuid
        AND recorded_at BETWEEN ${new Date(at.getTime() - TRACK_WINDOW_MS)}
          AND ${new Date(at.getTime() + TRACK_WINDOW_MS)}
      ORDER BY abs(extract(epoch FROM recorded_at - ${at}::timestamptz))
      LIMIT 1`;
    const r = rows[0];
    return r
      ? { lat: r.lat, lng: r.lng, accuracyM: r.accuracy_m, recordedAt: r.recorded_at }
      : null;
  }
}
