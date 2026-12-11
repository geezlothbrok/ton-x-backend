import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { connect, constants, type ClientHttp2Session } from 'node:http2';
import type { PushDevice, PushMessage, PushResult } from './push.js';

export const APNS_HOSTS = {
  sandbox: 'https://api.sandbox.push.apple.com',
  production: 'https://api.push.apple.com',
} as const;

/** Each app's bundle id: the APNs topic. */
export const APNS_TOPICS = {
  customer: 'com.qickstack.tonx.customer',
  driver: 'com.qickstack.tonx.driver',
} as const;

/** Apple wants a new token between 20 and 60 minutes old. */
const TOKEN_MAX_AGE_MS = 40 * 60_000;
const TIMEOUT_MS = 10_000;

/** Apple's answers that mean the token will never work again (the app was removed). */
const GONE = new Set(['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic']);

export interface ApnsConfig {
  /** The .p8 key's PEM text. */
  key: string;
  keyId: string;
  teamId: string;
  host: string;
}

const b64url = (v: Buffer | string) => Buffer.from(v).toString('base64url');

/** Apple's headers for one notification, apart from the signed token (exported for tests). */
export function apnsHeaders(app: PushDevice['app'], m: PushMessage) {
  const headers: Record<string, string> = {
    'apns-topic': APNS_TOPICS[app],
    'apns-push-type': 'alert',
    'apns-priority': '10',
    'apns-expiration': m.expiresAt ? String(Math.floor(m.expiresAt.getTime() / 1000)) : '0',
  };
  // A later push with the same id replaces this one (Apple allows 64 bytes).
  if (m.collapseId)
    headers['apns-collapse-id'] = Buffer.from(m.collapseId).subarray(0, 64).toString();
  return headers;
}

/**
 * Apple's payload for one notification (exported for tests). The app's data goes under
 * `body`, where expo-notifications reads a remote notification's data on iOS.
 */
export function apnsPayload(m: PushMessage) {
  return {
    aps: {
      alert: { title: m.title, body: m.body },
      ...(m.sound && { sound: m.sound }),
      'interruption-level': m.timeSensitive ? 'time-sensitive' : 'active',
      // Groups the trip's pushes (or its chat) together in Notification Centre.
      ...(m.threadId && { 'thread-id': m.threadId }),
    },
    body: m.data,
  };
}

/**
 * Sends to iPhones through Apple Push Notification service (D-057): HTTP/2, one connection
 * kept open, a token signed with the account's .p8 key (ES256). No third party in between.
 */
export class ApnsClient {
  private readonly key: KeyObject;
  private session?: ClientHttp2Session;
  private token?: { value: string; at: number };

  constructor(private readonly config: ApnsConfig) {
    this.key = createPrivateKey(config.key);
  }

  async send(device: PushDevice, m: PushMessage): Promise<PushResult> {
    const { status, body } = await this.post(device, m);
    if (status === 200) return 'sent';
    const reason = (() => {
      try {
        return (JSON.parse(body) as { reason?: string }).reason ?? '';
      } catch {
        return '';
      }
    })();
    if (status === 410 || GONE.has(reason)) return 'invalid_token';
    if (reason === 'ExpiredProviderToken') this.token = undefined;
    throw new Error(`APNs ${status} ${reason}`.trim());
  }

  close() {
    this.session?.close();
    this.session = undefined;
  }

  /** The signed provider token, renewed every 40 minutes (exported for tests via send). */
  private bearer(now = Date.now()) {
    if (this.token && now - this.token.at < TOKEN_MAX_AGE_MS) return this.token.value;
    const head = b64url(JSON.stringify({ alg: 'ES256', kid: this.config.keyId }));
    const claims = b64url(JSON.stringify({ iss: this.config.teamId, iat: Math.floor(now / 1000) }));
    const sig = sign('sha256', Buffer.from(`${head}.${claims}`), {
      key: this.key,
      dsaEncoding: 'ieee-p1363',
    });
    this.token = { value: `${head}.${claims}.${b64url(sig)}`, at: now };
    return this.token.value;
  }

  private connection() {
    if (this.session && !this.session.closed && !this.session.destroyed) return this.session;
    const s = connect(this.config.host);
    s.on('error', () => s.destroy());
    s.on('goaway', () => s.close());
    s.unref();
    this.session = s;
    return s;
  }

  private post(device: PushDevice, m: PushMessage) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const headers: Record<string, string> = {
        [constants.HTTP2_HEADER_METHOD]: 'POST',
        [constants.HTTP2_HEADER_PATH]: `/3/device/${device.token}`,
        authorization: `bearer ${this.bearer()}`,
        ...apnsHeaders(device.app, m),
        'content-type': 'application/json',
      };
      let req;
      try {
        req = this.connection().request(headers);
      } catch (e) {
        this.close();
        reject(e instanceof Error ? e : new Error(String(e)));
        return;
      }
      let status = 0;
      let body = '';
      req.setTimeout(TIMEOUT_MS, () => req.close(constants.NGHTTP2_CANCEL));
      req.on('response', (h) => (status = Number(h[constants.HTTP2_HEADER_STATUS])));
      req.setEncoding('utf8');
      req.on('data', (c: string) => (body += c));
      req.on('end', () =>
        status ? resolve({ status, body }) : reject(new Error('APNs no answer')),
      );
      req.on('error', (e: Error) => reject(e));
      req.end(JSON.stringify(apnsPayload(m)));
    });
  }
}
