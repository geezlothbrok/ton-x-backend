import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import type { PushDevice, PushMessage, PushResult } from './push.js';

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TIMEOUT_MS = 10_000;

/** The fields used from a Firebase service account JSON file. */
export interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

/** Firebase's answers that mean the token will never work again. */
const GONE = new Set(['UNREGISTERED', 'SENDER_ID_MISMATCH']);

const b64url = (v: Buffer | string) => Buffer.from(v).toString('base64url');

/** Firebase's message for one Android phone (exported for tests). */
export function fcmMessage(token: string, m: PushMessage, now = Date.now()) {
  const ttl = m.expiresAt ? Math.max(0, Math.floor((m.expiresAt.getTime() - now) / 1000)) : null;
  return {
    message: {
      token,
      notification: { title: m.title, body: m.body },
      data: m.data,
      android: {
        priority: 'HIGH',
        ...(ttl !== null && { ttl: `${ttl}s` }),
        // Kept only as the newest of its kind while the phone is off (the trip's slot).
        ...(m.offlineKey && { collapse_key: m.offlineKey }),
        notification: {
          channel_id: m.channelId,
          // Android 8 and later play the channel's sound; this is for older phones.
          ...(m.sound ? { sound: m.sound.replace(/\.\w+$/, '') } : {}),
          // Replaces the notification with the same tag (one slot per trip).
          ...(m.collapseId && { tag: m.collapseId }),
        },
      },
    },
  };
}

interface FcmError {
  error?: {
    code?: number;
    status?: string;
    message?: string;
    details?: { '@type'?: string; errorCode?: string }[];
  };
}

/**
 * Sends to Android phones through Firebase Cloud Messaging HTTP v1 (D-057), signed in with
 * the project's service account (an OAuth token from a signed JWT, renewed before it ends).
 */
export class FcmClient {
  private readonly key: KeyObject;
  private access?: { token: string; until: number };

  constructor(
    private readonly account: ServiceAccount,
    private readonly http: typeof fetch = fetch,
  ) {
    this.key = createPrivateKey(account.private_key);
  }

  async send(device: PushDevice, m: PushMessage): Promise<PushResult> {
    const res = await this.http(
      `https://fcm.googleapis.com/v1/projects/${this.account.project_id}/messages:send`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await this.accessToken()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(fcmMessage(device.token, m)),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    if (res.ok) return 'sent';
    const err = ((await res.json().catch(() => ({}))) as FcmError).error ?? {};
    const code = err.details?.find((d) => d.errorCode)?.errorCode ?? err.status ?? '';
    if (
      GONE.has(code) ||
      res.status === 404 ||
      (res.status === 400 && /registration token/i.test(err.message ?? ''))
    )
      return 'invalid_token';
    if (res.status === 401) this.access = undefined;
    throw new Error(`FCM ${res.status} ${code}`.trim());
  }

  private async accessToken(now = Date.now()) {
    if (this.access && now < this.access.until) return this.access.token;
    const uri = this.account.token_uri ?? 'https://oauth2.googleapis.com/token';
    const iat = Math.floor(now / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(
      JSON.stringify({
        iss: this.account.client_email,
        scope: SCOPE,
        aud: uri,
        iat,
        exp: iat + 3600,
      }),
    );
    const sig = sign('sha256', Buffer.from(`${head}.${claims}`), this.key);
    const res = await this.http(uri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${head}.${claims}.${b64url(sig)}`,
      }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`FCM sign-in ${res.status}`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    this.access = {
      token: body.access_token,
      until: now + Math.max(60, body.expires_in - 120) * 1000,
    };
    return this.access.token;
  }
}
