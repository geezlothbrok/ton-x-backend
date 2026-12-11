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
    const trip = await this.views.customerTrip(claim.u, claim.t);
    if (!RECEIPT_STATUSES.has(trip.status)) throw apiError(409, 'NOT_FINISHED');
    const profile = await this.prisma.customerProfile.findUnique({
      where: { userId: claim.u },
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
      })),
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
    });
    return { file, fileName: `TONX-receipt-${trip.id}.pdf` };
  }
}
