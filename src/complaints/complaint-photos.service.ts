import { Injectable } from '@nestjs/common';
import { API_DEFAULT_VERSION, API_GLOBAL_PREFIX } from '../app.setup.js';
import { apiError } from '../common/api-error.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import type { CheckedPhoto } from '../storage/photo.js';
import { StorageService } from '../storage/storage.service.js';
import type { PhotoInfo } from './complaints.schemas.js';

/** How long an upload link works; the phone asks again after. */
const LINK_MINUTES = 30;
/** Upload links per person per hour (a complaint has up to 4 photos, each message 4 more). */
const LINKS_PER_HOUR = 60;

/** One person's own complaint, as the phone apps address it. */
export interface Owner {
  userId: string;
  app: 'customer' | 'driver';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Complaint photos (D-060), the same way as trip photos (D-053): the complaint or message
 * names each photo with its fingerprint (SHA-256) first; the phone then asks for a link on
 * this API, signed for that one photo and fingerprint for 30 minutes, sends the file there,
 * and says it is done. A file whose fingerprint differs is refused. Files stay private;
 * staff with complaints.evidence open them through 5-minute links, and every opening is
 * recorded.
 */
@Injectable()
export class ComplaintPhotosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly storage: StorageService,
    private readonly limits: RateLimitService,
  ) {}

  /** Names the photos of a new complaint or message (same id twice counts once). */
  async declare(
    tx: Prisma.TransactionClient,
    complaintId: string,
    messageId: string | null,
    photos: PhotoInfo[],
  ) {
    const unique = [...new Map(photos.map((p) => [p.id, p])).values()];
    if (!unique.length) return 0;
    const used = await tx.complaintPhoto.count({
      where: { complaintId, phoneId: { in: unique.map((p) => p.id) } },
    });
    if (used) throw apiError(422, 'PHOTO_ID_USED');
    await tx.complaintPhoto.createMany({
      data: unique.map((p) => ({
        complaintId,
        messageId,
        phoneId: p.id,
        sha256: p.sha256,
        bytes: p.bytes,
        takenAt: new Date(p.takenAt),
      })),
    });
    return unique.length;
  }

  /** A photo of this person's own complaint (404 for anyone else's). */
  private async mine(owner: Owner, complaintId: string, phoneId: string) {
    if (!UUID.test(complaintId)) throw apiError(404, 'NOT_FOUND');
    const photo = await this.prisma.complaintPhoto.findFirst({
      where: {
        phoneId,
        complaint: { id: complaintId, fromId: owner.userId, fromRole: owner.app },
      },
    });
    if (!photo) throw apiError(404, 'NOT_FOUND');
    return photo;
  }

  /** POST /complaints/:id/photos/link: where to send the file. */
  async link(owner: Owner, complaintId: string, info: { id: string; sha256: string }) {
    const hit = await this.limits.hit(`complaint-photo:${owner.userId}`, LINKS_PER_HOUR, 3600);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_UPLOADS');
    const photo = await this.mine(owner, complaintId, info.id);
    if (photo.sha256 !== info.sha256) throw apiError(422, 'PHOTO_CHANGED');
    const exp = Math.floor(Date.now() / 1000) + LINK_MINUTES * 60;
    return {
      url: `/${API_GLOBAL_PREFIX}/v${API_DEFAULT_VERSION}/complaint-photos/${photo.id}`,
      headers: { 'X-Upload-Token': `${exp}.${this.signature(photo.id, photo.sha256, exp)}` },
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  /** Checks an upload link before the file is read. */
  async checkLink(id: string, token: string | undefined) {
    const [expText, sig] = (token ?? '').split('.');
    const exp = Number(expText);
    const photo = UUID.test(id)
      ? await this.prisma.complaintPhoto.findUnique({ where: { id } })
      : null;
    if (
      !photo ||
      !Number.isInteger(exp) ||
      exp * 1000 < Date.now() ||
      !sig ||
      !this.crypto.same(sig, this.signature(photo.id, photo.sha256, exp))
    )
      throw apiError(403, 'LINK_ENDED');
    return photo;
  }

  /** PUT /complaint-photos/:id: the file itself. Sending it again is harmless. */
  async upload(id: string, file: CheckedPhoto) {
    const photo = await this.prisma.complaintPhoto.findUniqueOrThrow({ where: { id } });
    if (file.sha256 !== photo.sha256) throw apiError(422, 'PHOTO_CHANGED');
    if (photo.uploadedAt) return;
    const key = `complaints/${photo.complaintId}/${photo.id}.${file.type === 'image/png' ? 'png' : 'jpg'}`;
    await this.storage.put(key, file.bytes, file.type);
    await this.prisma.complaintPhoto.updateMany({
      where: { id, uploadedAt: null },
      data: { storageKey: key, uploadedAt: new Date() },
    });
  }

  /** POST /complaints/:id/photos/:photoId/uploaded. */
  async confirm(owner: Owner, complaintId: string, phoneId: string) {
    const photo = await this.mine(owner, complaintId, phoneId);
    if (!photo.uploadedAt) throw apiError(409, 'NOT_UPLOADED');
  }

  /** A 5-minute link to a photo that has arrived. */
  link5(storageKey: string | null) {
    return storageKey ? this.storage.link(storageKey) : Promise.resolve(undefined);
  }

  private signature(id: string, sha256: string, exp: number) {
    return this.crypto.hash('complaint-photo-upload', `${id}:${sha256}:${exp}`);
  }
}
