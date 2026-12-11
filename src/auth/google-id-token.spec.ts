import { createHmac, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  FakeGoogleKeys,
  googleToken,
  makeGoogleKey,
  TEST_GOOGLE_WEB_CLIENT,
} from '../../test/setup/google.js';
import {
  GoogleIdTokenVerifier,
  GoogleTokenRefused,
  KEYS_REFETCH_FLOOR_MS,
  maxAgeOf,
} from './google-id-token.js';

const IOS_CLIENT = 'test-ios-client.apps.googleusercontent.com';
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');

describe('Google ID token check', () => {
  const key = makeGoogleKey('key-1');

  /** A verifier on the fake key set, with a clock the test can move. */
  function setup(opts: { clientIds?: string[]; maxAgeSec?: number } = {}) {
    const keys = new FakeGoogleKeys([key], opts.maxAgeSec);
    const clock = { now: Date.now() };
    const verifier = new GoogleIdTokenVerifier(
      opts.clientIds ?? [TEST_GOOGLE_WEB_CLIENT, IOS_CLIENT],
      keys,
      () => clock.now,
    );
    return { keys, clock, verifier };
  }

  const refused = async (p: Promise<unknown>, why: RegExp) => {
    const err = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GoogleTokenRefused);
    expect((err as Error).message).toMatch(why);
  };

  it('accepts a good token and gives the account id, verified email and name', async () => {
    const { verifier } = setup();
    const token = googleToken(key, { sub: '1234567890' });
    await expect(verifier.verify(token)).resolves.toEqual({
      sub: '1234567890',
      email: 'ama.owusu@gmail.com',
      name: 'Ama Owusu',
    });
  });

  it('accepts either issuer spelling and the iOS client ID', async () => {
    const { verifier } = setup();
    await expect(
      verifier.verify(googleToken(key, { iss: 'accounts.google.com', aud: IOS_CLIENT })),
    ).resolves.toMatchObject({ sub: expect.any(String) });
  });

  it('drops an email Google has not verified', async () => {
    const { verifier } = setup();
    const id = await verifier.verify(googleToken(key, { email_verified: false }));
    expect(id.email).toBeUndefined();
    // Google has also sent it as a string.
    const again = await verifier.verify(googleToken(key, { email_verified: 'true' }));
    expect(again.email).toBe('ama.owusu@gmail.com');
  });

  it('refuses a token for another app (wrong aud)', async () => {
    const { verifier } = setup();
    await refused(
      verifier.verify(googleToken(key, { aud: 'someone-else.apps.googleusercontent.com' })),
      /audience/,
    );
    await refused(verifier.verify(googleToken(key, { aud: [TEST_GOOGLE_WEB_CLIENT] })), /audience/);
  });

  it('refuses a token from another issuer', async () => {
    const { verifier } = setup();
    await refused(verifier.verify(googleToken(key, { iss: 'https://evil.example.com' })), /issuer/);
  });

  it('refuses an expired token, allowing 5 minutes of clock difference', async () => {
    const { verifier } = setup();
    const now = Math.floor(Date.now() / 1000);
    await refused(
      verifier.verify(googleToken(key, { iat: now - 7200, exp: now - 301 })),
      /expired/,
    );
    await expect(
      verifier.verify(googleToken(key, { iat: now - 3600, exp: now - 200 })),
    ).resolves.toBeDefined();
    await refused(verifier.verify(googleToken(key, { exp: undefined })), /expired/);
  });

  it('refuses a token issued in the future', async () => {
    const { verifier } = setup();
    const now = Math.floor(Date.now() / 1000);
    await refused(verifier.verify(googleToken(key, { iat: now + 301, exp: now + 3900 })), /future/);
    await expect(verifier.verify(googleToken(key, { iat: now + 200 }))).resolves.toBeDefined();
  });

  it('refuses a token without an account id', async () => {
    const { verifier } = setup();
    await refused(verifier.verify(googleToken(key, { sub: '' })), /account id/);
    await refused(verifier.verify(googleToken(key, { sub: 42 })), /account id/);
  });

  it('refuses a bad signature', async () => {
    const { verifier } = setup();
    const token = googleToken(key);
    const [h, p] = token.split('.');
    // Payload changed after signing.
    const forged = b64({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), sub: 'other' });
    await refused(verifier.verify(`${h}.${forged}.${token.split('.')[2]}`), /signature/);
    // Signed by a different key under the same key id.
    const impostor = makeGoogleKey('key-1');
    await refused(verifier.verify(googleToken(impostor)), /signature/);
  });

  it('refuses alg "none" and HS256 signed with the public key', async () => {
    const { verifier } = setup();
    const claims = JSON.parse(
      Buffer.from(googleToken(key).split('.')[1], 'base64url').toString(),
    ) as object;
    const none = `${b64({ alg: 'none', kid: 'key-1' })}.${b64(claims)}.`;
    await refused(verifier.verify(none), /JWT|alg/);
    const noneSigned = `${b64({ alg: 'none', kid: 'key-1' })}.${b64(claims)}.x`;
    await refused(verifier.verify(noneSigned), /alg none/);

    const head = b64({ alg: 'HS256', kid: 'key-1' });
    const body = b64(claims);
    const mac = createHmac('sha256', JSON.stringify(key.jwk))
      .update(`${head}.${body}`)
      .digest('base64url');
    await refused(verifier.verify(`${head}.${body}.${mac}`), /alg HS256/);

    // RS512 with the right key is still not RS256.
    const rs512 = b64({ alg: 'RS512', kid: 'key-1' });
    const sig = sign('RSA-SHA512', Buffer.from(`${rs512}.${body}`), key.privateKey);
    await refused(verifier.verify(`${rs512}.${body}.${sig.toString('base64url')}`), /alg RS512/);
  });

  it('refuses things that are not tokens', async () => {
    const { verifier } = setup();
    await refused(verifier.verify('x'), /JWT/);
    await refused(verifier.verify('a.b.c'), /JWT/);
    await refused(verifier.verify(`${b64({ alg: 'RS256' })}.${b64({})}.x`), /key id/);
  });

  it('keeps the keys for the max-age Google gives, then downloads them again', async () => {
    const { verifier, keys, clock } = setup({ maxAgeSec: 600 });
    await verifier.verify(googleToken(key));
    await verifier.verify(googleToken(key));
    expect(keys.fetches).toBe(1);
    clock.now += 601_000;
    await verifier.verify(googleToken(key, { iat: Math.floor(clock.now / 1000) }));
    expect(keys.fetches).toBe(2);
  });

  it('on an unknown key id, downloads once more, then refuses', async () => {
    const { verifier, keys, clock } = setup();
    await verifier.verify(googleToken(key));
    expect(keys.fetches).toBe(1);
    const stranger = makeGoogleKey('key-unknown');

    // Within the floor: no new download, however many tokens come.
    for (let i = 0; i < 5; i += 1) {
      await refused(verifier.verify(googleToken(stranger)), /unknown key/);
    }
    expect(keys.fetches).toBe(1);

    // After the floor: one download, still unknown, refused.
    clock.now += KEYS_REFETCH_FLOOR_MS;
    const iat = Math.floor(clock.now / 1000);
    await refused(verifier.verify(googleToken(stranger, { iat })), /unknown key/);
    await refused(verifier.verify(googleToken(stranger, { iat })), /unknown key/);
    expect(keys.fetches).toBe(2);

    // Google rotated in a new key: found on the next download.
    keys.keys = [key, stranger];
    clock.now += KEYS_REFETCH_FLOOR_MS;
    await expect(
      verifier.verify(googleToken(stranger, { iat: Math.floor(clock.now / 1000) })),
    ).resolves.toBeDefined();
    expect(keys.fetches).toBe(3);
  });

  it('downloads once for tokens arriving together', async () => {
    const { verifier, keys } = setup();
    await Promise.all([1, 2, 3, 4].map(() => verifier.verify(googleToken(key))));
    expect(keys.fetches).toBe(1);
  });

  it('keeps the keys it has when Google cannot be reached, and refuses with none', async () => {
    const { verifier, keys, clock } = setup({ maxAgeSec: 60 });
    await verifier.verify(googleToken(key));
    keys.fetch = () => Promise.reject(new Error('offline'));
    clock.now += KEYS_REFETCH_FLOOR_MS + 1;
    await expect(
      verifier.verify(googleToken(key, { iat: Math.floor(clock.now / 1000) })),
    ).resolves.toBeDefined();

    const cold = setup();
    cold.keys.fetch = () => Promise.reject(new Error('offline'));
    await refused(cold.verifier.verify(googleToken(key)), /unknown key/);
  });

  it('refuses everything when no client IDs are set', async () => {
    const { verifier, keys } = setup({ clientIds: [] });
    expect(verifier.enabled).toBe(false);
    await refused(verifier.verify(googleToken(key)), /not set/);
    expect(keys.fetches).toBe(0);
  });

  it('reads max-age from Cache-Control', () => {
    expect(maxAgeOf('public, max-age=19971, must-revalidate, no-transform')).toBe(19971);
    expect(maxAgeOf('max-age=60')).toBe(60);
    expect(maxAgeOf('no-store')).toBeUndefined();
    expect(maxAgeOf(null)).toBeUndefined();
  });
});
