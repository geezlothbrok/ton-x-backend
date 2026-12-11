import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import {
  GoogleKeySource,
  type GoogleJwk,
  type GoogleKeySet,
} from '../../src/auth/google-id-token.js';
import { TEST_ENV } from './test-env.js';

/**
 * Google sign-in for tests, with no network: a locally made RSA key stands in for Google's,
 * and FakeGoogleKeys hands out its public half as Google's key set would.
 */
export const TEST_GOOGLE_WEB_CLIENT = TEST_ENV.GOOGLE_CLIENT_IDS.split(',')[0];

export interface TestGoogleKey {
  kid: string;
  privateKey: KeyObject;
  jwk: GoogleJwk;
}

export function makeGoogleKey(kid = `test-${randomUUID()}`): TestGoogleKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub = publicKey.export({ format: 'jwk' });
  return {
    kid,
    privateKey,
    jwk: { kty: 'RSA', kid, alg: 'RS256', use: 'sig', n: pub.n, e: pub.e },
  };
}

/** Google's key endpoint, answered locally; counts downloads. */
export class FakeGoogleKeys extends GoogleKeySource {
  fetches = 0;
  constructor(
    public keys: TestGoogleKey[],
    public maxAgeSec: number | undefined = 3600,
  ) {
    super();
  }
  fetch(): Promise<GoogleKeySet> {
    this.fetches += 1;
    return Promise.resolve({ keys: this.keys.map((k) => k.jwk), maxAgeSec: this.maxAgeSec });
  }
}

const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');

/** A Google-style ID token: valid for the test web client unless `claims` says otherwise. */
export function googleToken(
  key: TestGoogleKey,
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
): string {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'RS256', typ: 'JWT', kid: key.kid, ...header });
  const body = b64({
    iss: 'https://accounts.google.com',
    aud: TEST_GOOGLE_WEB_CLIENT,
    azp: TEST_GOOGLE_WEB_CLIENT,
    sub: `1${String(Math.floor(Math.random() * 1e15)).padStart(15, '0')}`,
    email: 'ama.owusu@gmail.com',
    email_verified: true,
    name: 'Ama Owusu',
    iat: now,
    exp: now + 3600,
    ...claims,
  });
  const signature = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key.privateKey);
  return `${head}.${body}.${signature.toString('base64url')}`;
}
