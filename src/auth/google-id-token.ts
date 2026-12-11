import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { Logger } from '@nestjs/common';

/** Google's public signing keys for ID tokens (JWKS). */
export const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
/** Phone and server clocks may differ by this much. */
const SKEW_SEC = 5 * 60;
/**
 * At most one key download per this long, however many tokens arrive with an unknown or
 * made-up key id, so nobody can make the API hammer Google.
 */
export const KEYS_REFETCH_FLOOR_MS = 60_000;
/** When Google's answer has no max-age, and the most a max-age is trusted for. */
const KEYS_DEFAULT_MAX_AGE_SEC = 60 * 60;
const KEYS_MAX_AGE_CAP_SEC = 24 * 60 * 60;

/** What a verified Google ID token says about the person. */
export interface GoogleIdentity {
  /** Google's stable account id: the only thing an account is linked by (D-042). */
  sub: string;
  /** Only set when Google has verified it. */
  email?: string;
  name?: string;
}

/** One key as Google publishes it (RFC 7517). */
export interface GoogleJwk {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
}

export interface GoogleKeySet {
  keys: GoogleJwk[];
  /** From the answer's Cache-Control header. */
  maxAgeSec?: number;
}

/** Downloads Google's signing keys. The e2e tests replace it with a local key set. */
export abstract class GoogleKeySource {
  abstract fetch(): Promise<GoogleKeySet>;
}

/** "public, max-age=19971, must-revalidate" → 19971. */
export function maxAgeOf(cacheControl: string | null): number | undefined {
  const m = /(?:^|[,\s])max-age=(\d+)/i.exec(cacheControl ?? '');
  return m ? Number(m[1]) : undefined;
}

/** The real key source: Google's JWKS over HTTPS, with Node's built-in fetch. */
export class HttpGoogleKeySource extends GoogleKeySource {
  async fetch(): Promise<GoogleKeySet> {
    const res = await fetch(GOOGLE_CERTS_URL, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`Google keys answered ${res.status}`);
    const body = (await res.json()) as { keys?: unknown };
    if (!Array.isArray(body.keys)) throw new Error('Google keys answer has no keys');
    return {
      keys: body.keys as GoogleJwk[],
      maxAgeSec: maxAgeOf(res.headers.get('cache-control')),
    };
  }
}

/** Why a token was refused. For the server log only: the apps only ever see SOCIAL_FAILED. */
export class GoogleTokenRefused extends Error {}

const refuse = (why: string) => new GoogleTokenRefused(why);

function decodeJson(part: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Falls through to the refusal below.
  }
  throw refuse('not a JWT');
}

/**
 * Checks Google ID tokens from the apps' "Continue with Google" without any extra package:
 * RS256 signatures with node:crypto against Google's published keys, which are kept for as
 * long as Google's Cache-Control allows and downloaded again once when a token names a key
 * id we do not have (Google rotates its keys).
 *
 * Accepted only when: alg RS256, issued by Google, meant for one of our client IDs
 * (GOOGLE_CLIENT_IDS), not expired and not issued in the future (5 minutes of clock skew
 * allowed), with an account id. An email is only passed on when Google says it is verified.
 *
 * A Google token never signs anyone in by itself: the phone number is still checked with a
 * text code, and the token only links the Google account (D-007, D-043).
 */
export class GoogleIdTokenVerifier {
  private readonly logger = new Logger('GoogleSignIn');
  private readonly audiences: Set<string>;
  private keys = new Map<string, KeyObject>();
  private keysExpireAt = 0;
  private lastFetchAt = Number.NEGATIVE_INFINITY;
  private loading: Promise<void> | null = null;

  constructor(
    clientIds: readonly string[],
    private readonly source: GoogleKeySource,
    private readonly now: () => number = Date.now,
  ) {
    this.audiences = new Set(clientIds);
  }

  /** False until GOOGLE_CLIENT_IDS is set: every Google sign-in is then refused. */
  get enabled(): boolean {
    return this.audiences.size > 0;
  }

  async verify(token: string): Promise<GoogleIdentity> {
    if (!this.enabled) throw refuse('GOOGLE_CLIENT_IDS is not set');
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((p) => !p)) throw refuse('not a JWT');
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

    const header = decodeJson(headerPart);
    // Only RS256: "none", HS256 (signed with the public key as a secret) and the rest are refused.
    if (header.alg !== 'RS256') throw refuse(`alg ${String(header.alg)}`);
    if (typeof header.kid !== 'string' || !header.kid) throw refuse('no key id');

    const key = await this.keyFor(header.kid);
    const signed = verify(
      'RSA-SHA256',
      Buffer.from(`${headerPart}.${payloadPart}`),
      key,
      Buffer.from(signaturePart, 'base64url'),
    );
    if (!signed) throw refuse('bad signature');

    const claims = decodeJson(payloadPart);
    if (typeof claims.iss !== 'string' || !ISSUERS.has(claims.iss)) throw refuse('wrong issuer');
    if (typeof claims.aud !== 'string' || !this.audiences.has(claims.aud)) {
      throw refuse('wrong audience');
    }
    const nowSec = this.now() / 1000;
    if (typeof claims.exp !== 'number' || claims.exp + SKEW_SEC <= nowSec) throw refuse('expired');
    if (typeof claims.iat !== 'number' || claims.iat - SKEW_SEC > nowSec) {
      throw refuse('issued in the future');
    }
    if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255) {
      throw refuse('no account id');
    }

    // Google has sent email_verified both as a boolean and as the string "true".
    const verified = claims.email_verified === true || claims.email_verified === 'true';
    const email =
      verified && typeof claims.email === 'string' && claims.email ? claims.email : undefined;
    const name = typeof claims.name === 'string' && claims.name.trim() ? claims.name : undefined;
    return { sub: claims.sub, email, name };
  }

  /** The key for `kid`, downloading the key set when it is stale or does not have it. */
  private async keyFor(kid: string): Promise<KeyObject> {
    const stale = this.now() >= this.keysExpireAt;
    const needed = stale || !this.keys.has(kid);
    // A download already under way is waited for; a new one only after the floor.
    if (needed && (this.loading || this.now() - this.lastFetchAt >= KEYS_REFETCH_FLOOR_MS)) {
      try {
        await this.reload();
      } catch (err) {
        // Keep the keys we have (Google publishes new keys well before using them).
        this.logger.warn(`Could not download Google's keys: ${(err as Error).message}`);
      }
    }
    const key = this.keys.get(kid);
    if (!key) throw refuse('unknown key id');
    return key;
  }

  /** One download at a time; requests arriving meanwhile wait for the same one. */
  private reload(): Promise<void> {
    this.loading ??= this.download().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async download(): Promise<void> {
    this.lastFetchAt = this.now();
    const set = await this.source.fetch();
    const next = new Map<string, KeyObject>();
    for (const jwk of set.keys) {
      if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string' || !jwk.n || !jwk.e) continue;
      if (jwk.alg !== undefined && jwk.alg !== 'RS256') continue;
      if (jwk.use !== undefined && jwk.use !== 'sig') continue;
      try {
        next.set(
          jwk.kid,
          createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' }),
        );
      } catch {
        // A key Node cannot read is skipped; the others still work.
      }
    }
    if (next.size === 0) throw new Error('no usable RS256 keys');
    const maxAge = Math.min(set.maxAgeSec ?? KEYS_DEFAULT_MAX_AGE_SEC, KEYS_MAX_AGE_CAP_SEC);
    this.keys = next;
    this.keysExpireAt = this.now() + maxAge * 1000;
  }
}
