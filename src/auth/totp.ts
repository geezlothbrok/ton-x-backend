import { createHmac, randomBytes } from 'node:crypto';

/**
 * Authenticator-app codes (TOTP, RFC 6238): HMAC-SHA1, 30-second steps, 6 digits. These are
 * the settings every authenticator app (Google Authenticator, Microsoft, 1Password…) uses.
 */
export const TOTP_STEP_SEC = 30;
const DIGITS = 6;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function newTotpSecret(): Buffer {
  return randomBytes(20);
}

export function base32(data: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** The code for one 30-second step (`counter`). */
export function totpAt(secret: Buffer, counter: number, digits = DIGITS): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secret).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const bin = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(bin).padStart(digits, '0');
}

export const counterAt = (ms: number) => Math.floor(ms / 1000 / TOTP_STEP_SEC);

/**
 * Checks a code against the current step and one step either side (phone clocks drift).
 * Returns the matching step so the caller can refuse the same code twice, or null.
 */
export function matchTotp(secret: Buffer, code: string, nowMs = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = counterAt(nowMs);
  for (const counter of [now, now - 1, now + 1]) {
    if (totpAt(secret, counter) === code) return counter;
  }
  return null;
}

/** The link an authenticator app reads from a QR code. */
export function otpauthUri(secret: Buffer, accountEmail: string): string {
  const label = encodeURIComponent(`TON X:${accountEmail}`);
  return `otpauth://totp/${label}?secret=${base32(secret)}&issuer=TON%20X&algorithm=SHA1&digits=6&period=30`;
}
