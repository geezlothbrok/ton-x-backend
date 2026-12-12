import { Injectable } from '@nestjs/common';
import { apiError } from '../common/api-error.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaService } from '../database/prisma.service.js';
import { DispatchViews } from '../dispatch/views.service.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import { receiptPdf } from './receipt.pdf.js';
import {
  GOODS_WORDS,
  readReceiptToken,
  RECEIPT_LINK_SECONDS,
  RECEIPT_STATUSES,
  receiptToken,
  WEIGHT_WORDS,
} from './receipts.rules.js';

/** Receipt downloads a minute from one address. */
const DOWNLOADS_PER_MINUTE = 30;
/** Track points drawn on the receipt's map at most. */
const TRACK_POINTS = 400;

/**
 * Receipt PDFs (CReceipt "Download PDF"). The app asks for a link while signed in; the link
 * carries a signed, 5-minute token so the phone's browser can open the PDF without the
 * app's sign-in. Nothing is stored: the PDF is made each time from the trip.
 */
@Injectable()
export class ReceiptsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly views: DispatchViews,
    private readonly limits: RateLimitService,
  ) {}

  async link(userId: string, id: string, now = new Date()) {
    const trip = await this.views.customerTrip(userId, id);
    if (!RECEIPT_STATUSES.has(trip.status)) throw apiError(409, 'NOT_FINISHED');
    const e = Math.floor(now.getTime() / 1000) + RECEIPT_LINK_SECONDS;
    const token = receiptToken({ u: userId, t: trip.id, e }, (p) => this.crypto.hash('receipt', p));
    return {
      path: `/receipts/${token}`,
      fileName: `TONX-receipt-${trip.id}.pdf`,
      expiresAt: new Date(e * 1000).toISOString(),
    };
  }

  async pdf(token: string, ip: string | null, now = new Date()) {
    const hit = await this.limits.hit(`receipt:${ip ?? 'unknown'}`, DOWNLOADS_PER_MINUTE, 60);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_REQUESTS', { retryAfter: hit.retryAfterSec });
    const claim = readReceiptToken(
      token,
      (p, s) => this.crypto.same(this.crypto.hash('receipt', p), s),
      now,
    );
    if (!claim) throw apiError(410, 'LINK_ENDED');
    const { file, fileName } = await this.make(claim.u, claim.t, now);
    return { file, fileName };
  }

  /**
   * The receipt PDF of one of the customer's finished trips, and the trip it is for (also
   * for the receipt email, D-100).
   */
  async make(customerId: string, tripId: string, now = new Date()) {
    const trip = await this.views.customerTrip(customerId, tripId);
    if (!RECEIPT_STATUSES.has(trip.status)) throw apiError(409, 'NOT_FINISHED');
    const profile = await this.prisma.customerProfile.findUnique({
      where: { userId: customerId },
      select: { fullName: true, businessName: true },
    });
    const p = trip.price;
    const file = await receiptPdf({
      trip: trip.id,
      status: trip.status === 'paid' ? 'paid' : 'cancelled',
      bookedAt: new Date(trip.createdAt),
      issuedAt: now,
      customer: profile?.businessName || profile?.fullName || 'TON X customer',
      driver: trip.driver.name,
      truck: { name: trip.vehicle.name, plate: trip.vehicle.plate, image: trip.vehicle.image },
      places: [trip.pickup, ...trip.stops, trip.dropoff].map((s) => ({
        title: s.title,
        subtitle: s.subtitle,
        lat: s.coord.latitude,
        lng: s.coord.longitude,
      })),
      path: await this.track(customerId, trip.id),
      distanceKm: trip.distanceKm,
      durationMin: trip.durationMin,
      goods: {
        kind: GOODS_WORDS[trip.goods.kind] ?? trip.goods.kind,
        weight: WEIGHT_WORDS[trip.goods.weight] ?? trip.goods.weight,
        helpers: trip.goods.helpers,
      },
      total: p.total,
      waitingFee: p.waitingFee,
      discount: p.discount,
      discountLabel: p.promoCode ? `Promo ${p.promoCode}` : (p.discountLabel ?? 'Discount'),
      cancelFee: trip.cancelled?.fee ?? 0,
      lateFee: p.lateFee ?? 0,
    });
    return { file, fileName: `TONX-receipt-${trip.id}.pdf`, trip };
  }

  /**
   * The truck's saved track from loading to delivery, thinned to at most TRACK_POINTS.
   * Empty for a trip that never left (cancelled) or has no saved points.
   */
  private async track(customerId: string, trip: string) {
    const b = await this.prisma.booking.findFirst({
      where: { number: Number(trip.replace(/^TX-/i, '')), customerId },
      select: { id: true, loadedAt: true, deliveredAt: true, arrivedDropoffAt: true },
    });
    const end = b?.deliveredAt ?? b?.arrivedDropoffAt;
    if (!b?.loadedAt || !end) return [];
    const points = await this.prisma.driverLocationPoint.findMany({
      where: { bookingId: b.id, recordedAt: { gte: b.loadedAt, lte: end } },
      select: { lat: true, lng: true },
      orderBy: { recordedAt: 'asc' },
    });
    const step = Math.ceil(points.length / TRACK_POINTS) || 1;
    return points.filter((_p, i) => i % step === 0 || i === points.length - 1);
  }
}
