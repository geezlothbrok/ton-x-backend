import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { apiError } from '../common/api-error.js';
import { withoutMetadata } from './photo-metadata.js';

/** Largest photo accepted. The apps shrink photos to about 200–400 KB before sending. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/** Anything smaller cannot be a readable photo of a paper. */
export const MIN_PHOTO_BYTES = 1024;

export type PhotoType = 'image/jpeg' | 'image/png';

/** What the bytes really are, from their first bytes, whatever the request claims. */
export function photoTypeOf(bytes: Uint8Array): PhotoType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= 8 && png.every((b, i) => bytes[i] === b)) return 'image/png';
  return null;
}

export interface CheckedPhoto {
  /** What is stored: the photo without its location, time and phone details (D-101). */
  bytes: Uint8Array;
  type: PhotoType;
  /** Of the photo as the phone sent it, to match what the app announced. */
  sha256: string;
}

/**
 * Reads a photo sent as the raw request body (`Content-Type: image/jpeg` or `image/png`)
 * and checks it: size, that the bytes are the type claimed and well formed, and removes
 * the photo's location, time and phone details before it is stored (D-101). Stops reading as soon as
 * the photo is too big, so a huge upload never sits in memory.
 */
export async function readPhoto(req: Request): Promise<CheckedPhoto> {
  const claimed = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (claimed !== 'image/jpeg' && claimed !== 'image/png') {
    throw apiError(415, 'PHOTO_TYPE', { allowed: ['image/jpeg', 'image/png'] });
  }
  const declared = Number(req.headers['content-length'] ?? NaN);
  if (declared > MAX_PHOTO_BYTES) {
    req.resume();
    throw apiError(413, 'PHOTO_TOO_LARGE', { maxBytes: MAX_PHOTO_BYTES });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_PHOTO_BYTES) {
      req.resume();
      throw apiError(413, 'PHOTO_TOO_LARGE', { maxBytes: MAX_PHOTO_BYTES });
    }
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(Buffer.concat(chunks));
  if (bytes.length < MIN_PHOTO_BYTES || photoTypeOf(bytes) !== claimed) {
    throw apiError(422, 'NOT_A_PHOTO');
  }
  // Not well formed: refused, as no one can say what else it carries.
  const clean = withoutMetadata(bytes, claimed);
  if (!clean) throw apiError(422, 'NOT_A_PHOTO');
  return { bytes: clean, type: claimed, sha256: createHash('sha256').update(bytes).digest('hex') };
}
