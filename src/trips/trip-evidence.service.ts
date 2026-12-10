import { Injectable } from '@nestjs/common';
import { API_DEFAULT_VERSION, API_GLOBAL_PREFIX } from '../app.setup.js';
import { apiError } from '../common/api-error.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaService } from '../database/prisma.service.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import type { CheckedPhoto } from '../storage/photo.js';
import { StorageService } from '../storage/storage.service.js';
import type { EvidenceInfo } from './trip.schemas.js';

/** How long an upload link works. A weak signal can take a while; the phone asks again after. */
const LINK_MINUTES = 30;
/** Upload links per driver per hour (a trip has three photos). */
const LINKS_PER_HOUR = 60;

/**
 * Trip photos (D-053): the two loading photos and the delivery photo.
 *
 * The step names each photo with its fingerprint (SHA-256) first. The phone then asks for
 * a link and sends the file to it in the background (it keeps going if the driver locks
 * the phone). The link is on this API, signed for that one photo and fingerprint for 30
 * minutes, so it needs no session (a background upload may outlive the session token) and
 * the phone never talks to the storage host. A file whose fingerprint differs from what
 * the step named is refused: the photo cannot be swapped after the step.
 */
@Injectable()
export class TripEvidenceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly storage: StorageService,
    private readonly limits: RateLimitService,
  ) {}

  /** A photo this driver named in a step (the newest, if the phone reused an id). */
  private async mine(driverId: string, phoneId: string) {
    const ev = await this.prisma.tripEvidence.findFirst({
      where: { driverId, phoneId },
      orderBy: { createdAt: 'desc' },
    });
    // The step goes first; until it arrives the phone tries again later.
    if (!ev) throw apiError(409, 'STEP_FIRST');
    return ev;
  }

  /** POST /drivers/me/trip/evidence: where to send the file. */
  async link(driverId: string, info: EvidenceInfo) {
    const hit = await this.limits.hit(`trip-photo:${driverId}`, LINKS_PER_HOUR, 3600);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_UPLOADS');
    const ev = await this.mine(driverId, info.id);
    if (ev.sha256 !== info.sha256) throw apiError(422, 'PHOTO_CHANGED');
    const exp = Math.floor(Date.now() / 1000) + LINK_MINUTES * 60;
    return {
      url: `/${API_GLOBAL_PREFIX}/v${API_DEFAULT_VERSION}/trip-photos/${ev.id}`,
      headers: { 'X-Upload-Token': `${exp}.${this.signature(ev.id, ev.sha256, exp)}` },
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  /** Checks an upload link before the file is read. */
  async checkLink(id: string, token: string | undefined) {
    const [expText, sig] = (token ?? '').split('.');
    const exp = Number(expText);
    const ev = /^[0-9a-f-]{36}$/.test(id)
      ? await this.prisma.tripEvidence.findUnique({ where: { id } })
      : null;
    if (
      !ev ||
      !Number.isInteger(exp) ||
      exp * 1000 < Date.now() ||
      !sig ||
      !this.crypto.same(sig, this.signature(ev.id, ev.sha256, exp))
    )
      throw apiError(403, 'LINK_ENDED');
    return ev;
  }

  /** PUT /trip-photos/:id: the file itself. Sending it again is harmless. */
  async upload(id: string, photo: CheckedPhoto) {
    const ev = await this.prisma.tripEvidence.findUniqueOrThrow({ where: { id } });
    if (photo.sha256 !== ev.sha256) throw apiError(422, 'PHOTO_CHANGED');
    if (ev.uploadedAt) return;
    const key = `trips/${ev.bookingId}/${ev.id}.${photo.type === 'image/png' ? 'png' : 'jpg'}`;
    await this.storage.put(key, photo.bytes, photo.type);
    await this.prisma.tripEvidence.updateMany({
      where: { id, uploadedAt: null },
      data: { storageKey: key, uploadedAt: new Date() },
    });
  }

  /** POST /drivers/me/trip/evidence/:id/uploaded. */
  async confirm(driverId: string, phoneId: string) {
    const ev = await this.mine(driverId, phoneId);
    if (!ev.uploadedAt) throw apiError(409, 'NOT_UPLOADED');
  }

  /** Short-lived links to the trip's photos that have arrived. */
  async links(bookingId: string) {
    const all = await this.prisma.tripEvidence.findMany({
      where: { bookingId },
      orderBy: { takenAt: 'asc' },
    });
    return Promise.all(
      all.map(async (e) => ({
        kind: e.kind,
        url: e.storageKey ? await this.storage.link(e.storageKey) : undefined,
      })),
    );
  }

  private signature(id: string, sha256: string, exp: number) {
    return this.crypto.hash('trip-photo-upload', `${id}:${sha256}:${exp}`);
  }
}
