import { generateKeyPairSync, verify } from 'node:crypto';
import { createServer, type Http2Server, type IncomingHttpHeaders } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ApnsClient } from './apns.js';
import { FcmClient } from './fcm.js';
import { pushStyleOf } from './notification.rules.js';
import type { PushMessage } from './push.js';

const message = (over: Partial<PushMessage> = {}): PushMessage => ({
  title: 'New load near you',
  body: 'Kaneshie to Tema. Open TON X to answer.',
  eventId: 'notification:n1',
  data: { eventId: 'notification:n1', kind: 'new_load', link: '{"pathname":"/"}' },
  sound: 'trip_request.wav',
  channelId: 'new_load',
  timeSensitive: true,
  expiresAt: new Date(Date.now() + 20_000),
  collapseId: 'new-load',
  threadId: 'new-load',
  offlineKey: 'new-load',
  ...over,
});

describe('Apple push (APNs)', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  let server: Http2Server | undefined;
  let client: ApnsClient | undefined;
  afterEach(() => {
    client?.close();
    server?.close();
  });

  /** A local stand-in for Apple's server that answers with `reply` and keeps what it got. */
  async function apple(reply: (path: string) => { status: number; reason?: string }) {
    const got: { headers: IncomingHttpHeaders; body: string }[] = [];
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        got.push({ headers: req.headers, body });
        const r = reply(req.headers[':path'] as string);
        res.writeHead(r.status, { 'content-type': 'application/json' });
        res.end(r.reason ? JSON.stringify({ reason: r.reason }) : '');
      });
    });
    await new Promise<void>((done) => server!.listen(0, done));
    client = new ApnsClient({
      key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      keyId: 'ABC123DEFG',
      teamId: 'TEAM123456',
      host: `http://localhost:${(server.address() as AddressInfo).port}`,
    });
    return got;
  }

  it('sends a signed, time-sensitive alert with its sound to the right app', async () => {
    const got = await apple(() => ({ status: 200 }));
    expect(await client!.send({ token: 'abc', platform: 'ios', app: 'driver' }, message())).toBe(
      'sent',
    );
    const [{ headers, body }] = got;
    expect(headers).toMatchObject({
      ':path': '/3/device/abc',
      'apns-topic': 'com.qickstack.tonx.driver',
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-collapse-id': 'new-load',
    });
    expect(Number(headers['apns-expiration'])).toBeGreaterThan(Date.now() / 1000);
    expect(JSON.parse(body)).toEqual({
      aps: {
        alert: { title: 'New load near you', body: 'Kaneshie to Tema. Open TON X to answer.' },
        sound: 'trip_request.wav',
        'interruption-level': 'time-sensitive',
        'thread-id': 'new-load',
      },
      body: { eventId: 'notification:n1', kind: 'new_load', link: '{"pathname":"/"}' },
    });
    // The provider token is an ES256 JWT from the team, signed with the .p8 key.
    const [head, claims, sig] = (headers.authorization as string).slice(7).split('.');
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({
      alg: 'ES256',
      kid: 'ABC123DEFG',
    });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      iss: 'TEAM123456',
    });
    expect(
      verify(
        'sha256',
        Buffer.from(`${head}.${claims}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(sig, 'base64url'),
      ),
    ).toBe(true);
  });

  it('leaves out the sound when Sound is off, and never expires other news', async () => {
    const got = await apple(() => ({ status: 200 }));
    await client!.send(
      { token: 'abc', platform: 'ios', app: 'customer' },
      message({
        sound: null,
        timeSensitive: false,
        expiresAt: null,
        collapseId: undefined,
        threadId: undefined,
        offlineKey: undefined,
      }),
    );
    const [{ headers, body }] = got;
    expect(headers['apns-topic']).toBe('com.qickstack.tonx.customer');
    expect(headers['apns-expiration']).toBe('0');
    expect(headers['apns-collapse-id']).toBeUndefined();
    expect(JSON.parse(body).aps).toEqual({
      alert: expect.any(Object),
      'interruption-level': 'active',
    });
  });

  it('forgets removed apps and retries everything else', async () => {
    await apple((path) =>
      path.endsWith('/gone')
        ? { status: 410, reason: 'Unregistered' }
        : path.endsWith('/bad')
          ? { status: 400, reason: 'BadDeviceToken' }
          : { status: 503, reason: 'ServiceUnavailable' },
    );
    const device = (token: string) => ({ token, platform: 'ios' as const, app: 'driver' as const });
    expect(await client!.send(device('gone'), message())).toBe('invalid_token');
    expect(await client!.send(device('bad'), message())).toBe('invalid_token');
    await expect(client!.send(device('busy'), message())).rejects.toThrow(
      'APNs 503 ServiceUnavailable',
    );
  });
});

describe('Firebase push (FCM)', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const account = {
    project_id: 'tonx-test',
    client_email: 'push@tonx-test.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    token_uri: 'https://oauth2.googleapis.com/token',
  };

  /** A fake fetch: Google sign-in, then `send` answers for each message. */
  function google(send: (body: { message: { token: string } }) => Response) {
    const calls: { url: string; init: RequestInit }[] = [];
    const http = (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url === account.token_uri)
        return Promise.resolve(Response.json({ access_token: 'ya29.test', expires_in: 3600 }));
      return Promise.resolve(send(JSON.parse(init.body as string)));
    };
    return { calls, client: new FcmClient(account, http as unknown as typeof fetch) };
  }

  it('signs in with the service account once and sends on the right channel', async () => {
    const { calls, client } = google(() => Response.json({ name: 'projects/x/messages/1' }));
    const device = { token: 'android-token', platform: 'android' as const, app: 'driver' as const };
    expect(await client.send(device, message())).toBe('sent');
    expect(await client.send(device, message({ sound: null, channelId: 'quiet' }))).toBe('sent');
    expect(calls.map((c) => c.url)).toEqual([
      account.token_uri,
      'https://fcm.googleapis.com/v1/projects/tonx-test/messages:send',
      'https://fcm.googleapis.com/v1/projects/tonx-test/messages:send',
    ]);
    const assertion = new URLSearchParams(calls[0].init.body as string).get('assertion')!;
    const [head, claims, sig] = assertion.split('.');
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      iss: account.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: account.token_uri,
    });
    expect(
      verify('sha256', Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(sig, 'base64url')),
    ).toBe(true);
    expect((calls[1].init.headers as Record<string, string>).authorization).toBe(
      'Bearer ya29.test',
    );
    const sent = JSON.parse(calls[1].init.body as string);
    expect(sent.message).toMatchObject({
      token: 'android-token',
      notification: { title: 'New load near you' },
      data: { eventId: 'notification:n1', kind: 'new_load' },
      android: {
        priority: 'HIGH',
        collapse_key: 'new-load',
        notification: { channel_id: 'new_load', sound: 'trip_request', tag: 'new-load' },
      },
    });
    expect(sent.message.android.ttl).toMatch(/^(19|20)s$/);
    const quiet = JSON.parse(calls[2].init.body as string).message.android.notification;
    expect(quiet).toEqual({ channel_id: 'quiet', tag: 'new-load' });
  });

  it('forgets removed apps and retries everything else', async () => {
    const answers: Record<string, Response> = {
      gone: Response.json(
        {
          error: {
            code: 404,
            status: 'NOT_FOUND',
            details: [
              {
                '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
                errorCode: 'UNREGISTERED',
              },
            ],
          },
        },
        { status: 404 },
      ),
      busy: Response.json({ error: { code: 503, status: 'UNAVAILABLE' } }, { status: 503 }),
    };
    const { client } = google((b) => answers[b.message.token]);
    const device = (token: string) => ({
      token,
      platform: 'android' as const,
      app: 'driver' as const,
    });
    expect(await client.send(device('gone'), message())).toBe('invalid_token');
    await expect(client.send(device('busy'), message())).rejects.toThrow('FCM 503 UNAVAILABLE');
  });
});

describe('push sounds', () => {
  it('follows the Sound and Vibration switches; new loads stay urgent', () => {
    expect(pushStyleOf('new_load', { sound: true, vibration: true })).toEqual({
      sound: 'trip_request.wav',
      channelId: 'new_load',
      timeSensitive: true,
    });
    expect(pushStyleOf('trip_accepted', { sound: true, vibration: false })).toEqual({
      sound: 'booking_accepted.wav',
      channelId: 'driver_found',
      timeSensitive: false,
    });
    expect(pushStyleOf('new_load', { sound: false, vibration: true })).toEqual({
      sound: null,
      channelId: 'quiet',
      timeSensitive: true,
    });
    expect(pushStyleOf('staff_message', { sound: false, vibration: false }).channelId).toBe(
      'silent',
    );
  });
});
