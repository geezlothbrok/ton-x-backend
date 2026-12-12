import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { numberOf } from '../bookings/trip-number.js';
import { apiError } from '../common/api-error.js';
import { PrismaService } from '../database/prisma.service.js';
import type { BookingStatus, PrismaClient } from '../generated/prisma/client.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import type { CheckedPhoto } from '../storage/photo.js';
import { StorageService } from '../storage/storage.service.js';

/** The most photos of the goods on one booking (CGoods lets the customer pick 6). */
export const MAX_LOAD_PHOTOS = 6;
/** Uploads an hour per customer. */
const LOAD_PHOTOS_PER_HOUR = 30;
/** Photos can be added until the trip starts: after that the goods are on the truck. */
const OPEN_FOR_PHOTOS: BookingStatus[] = ['requested', 'offered', 'accepted', 'arrived_pickup'];

/**
 * Photos of the goods (CGoods, D-110): the customer sends them after the booking is saved,
 * one per request. The driver sees them once the trip is theirs, staff on the booking page,
 * both through 5-minute links.
 */
@Injectable()
export class LoadPhotosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly limits: RateLimitService,
  ) {}

  /** Checked before the body is read, so a refused upload costs nothing. */
  async before(userId: string, tripId: string) {
    const hit = await this.limits.hit(`upload:load-photo:${userId}`, LOAD_PHOTOS_PER_HOUR, 3600);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_UPLOADS', { retryAfter: hit.retryAfterSec });
    await this.own(userId, tripId);
  }

  async add(userId: string, tripId: string, photo: CheckedPhoto) {
    const b = await this.own(userId, tripId);
    const ext = photo.type === 'image/png' ? 'png' : 'jpg';
    const key = `trips/${b.id}/load/${randomUUID()}.${ext}`;
    await this.storage.put(key, photo.bytes, photo.type);
    try {
      return await this.prisma.$transaction(async (tx) => {
        // The booking's row lock: two uploads at once cannot both take the sixth place.
        const [row] = await tx.$queryRaw<{ status: BookingStatus }[]>`
          SELECT status::text AS status FROM bookings WHERE id = ${b.id}::uuid FOR UPDATE`;
        if (!row || !OPEN_FOR_PHOTOS.includes(row.status)) throw apiError(409, 'WRONG_STATE');
        const count = await tx.bookingPhoto.count({ where: { bookingId: b.id } });
        if (count >= MAX_LOAD_PHOTOS)
          throw apiError(409, 'TOO_MANY_PHOTOS', { most: MAX_LOAD_PHOTOS });
        const saved = await tx.bookingPhoto.create({
          data: {
            bookingId: b.id,
            storageKey: key,
            contentType: photo.type,
            sizeBytes: photo.bytes.byteLength,
            sha256: photo.sha256,
          },
        });
        return { id: saved.id, count: count + 1 };
      });
    } catch (e) {
      await this.storage.removeQuietly([key]);
      throw e;
    }
  }

  /** The customer's own trip (404 for anyone else's). */
  private async own(userId: string, tripId: string) {
    const b = await this.prisma.booking.findFirst({
      where: { number: numberOf(tripId), customerId: userId },
      select: { id: true },
    });
    if (!b) throw apiError(404, 'NOT_FOUND');
    return b;
  }
}

/**
 * A booking's photos of the goods, oldest first, as 5-minute links. A plain function so the
 * driver's trip and the admin booking page can use it without importing this module.
 */
export async function loadPhotoLinks(
  db: Pick<PrismaClient, 'bookingPhoto'>,
  storage: Pick<StorageService, 'link'>,
  bookingId: string,
): Promise<{ id: string; url: string }[]> {
  const rows = await db.bookingPhoto.findMany({
    where: { bookingId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const out: { id: string; url: string }[] = [];
  for (const r of rows) out.push({ id: r.id, url: await storage.link(r.storageKey) });
  return out;
}
