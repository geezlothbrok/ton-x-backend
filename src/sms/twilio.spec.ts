import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it } from 'vitest';
import { TEST_ENV } from '../../test/setup/test-env.js';
import { envSchema, type Env } from '../config/env.js';
import { LogSmsSender } from './sms.js';
import { maskPhone, SmsRefused, TwilioSmsSender } from './twilio.js';

const SID = `AC${'a'.repeat(32)}`;
const KEY = `SK${'b'.repeat(32)}`;
const ME = '+233200000001';
const STRANGER = '+233245550199';

/** The settings the API would start with, plus the ones a test changes. */
function config(over: Record<string, string>) {
  const env = envSchema.parse({
    ...TEST_ENV,
    NODE_ENV: 'development',
    SMS_PROVIDER: 'twilio',
    TWILIO_ACCOUNT_SID: SID,
    TWILIO_API_KEY_SID: KEY,
    TWILIO_API_KEY_SECRET: 'key-secret',
    TWILIO_FROM: '+15005550006',
    SMS_ALLOWED_TO: ME,
    ...over,
  });
  return { get: (k: keyof Env) => env[k] } as unknown as ConfigService<Env, true>;
}

describe('Twilio texts (D-059)', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  /** A local stand-in for Twilio that answers with `reply` and keeps what it got. */
  async function twilio(reply: { status: number; body: object }) {
    const got: { url: string; headers: IncomingHttpHeaders; form: URLSearchParams }[] = [];
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        got.push({ url: req.url ?? '', headers: req.headers, form: new URLSearchParams(body) });
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((done) => server!.listen(0, done));
    return { got, base: `http://localhost:${(server.address() as AddressInfo).port}` };
  }

  it('posts the text with the API key, from the set sender', async () => {
    const { got, base } = await twilio({ status: 201, body: { sid: 'SM1' } });
    const log = new LogSmsSender();
    const sms = new TwilioSmsSender(config({ TWILIO_API_BASE: base }), log);
    await sms.send(ME, '123456 is your TON X code.');
    expect(got).toHaveLength(1);
    expect(got[0].url).toBe(`/2010-04-01/Accounts/${SID}/Messages.json`);
    expect(got[0].headers.authorization).toBe(
      `Basic ${Buffer.from(`${KEY}:key-secret`).toString('base64')}`,
    );
    expect(Object.fromEntries(got[0].form)).toEqual({
      To: ME,
      Body: '123456 is your TON X code.',
      From: '+15005550006',
    });
    expect(log.lastMessageTo(ME)).toBeUndefined();
  });

  it('uses a Messaging Service when one is set', async () => {
    const { got, base } = await twilio({ status: 201, body: { sid: 'SM2' } });
    const service = `MG${'c'.repeat(32)}`;
    const sms = new TwilioSmsSender(
      config({ TWILIO_API_BASE: base, TWILIO_FROM: '', TWILIO_MESSAGING_SERVICE_SID: service }),
      new LogSmsSender(),
    );
    await sms.send(ME, 'Hi');
    expect(got[0].form.get('MessagingServiceSid')).toBe(service);
    expect(got[0].form.has('From')).toBe(false);
  });

  it('outside production, texts only allowed numbers; the rest go to the log', async () => {
    const { got, base } = await twilio({ status: 201, body: { sid: 'SM3' } });
    const log = new LogSmsSender();
    const sms = new TwilioSmsSender(config({ TWILIO_API_BASE: base }), log);
    await sms.send(STRANGER, 'Your driver is on the way');
    expect(got).toHaveLength(0);
    expect(log.lastMessageTo(STRANGER)).toBe('Your driver is on the way');
  });

  it('turns a refusal into an error with Twilio’s code', async () => {
    const { base } = await twilio({
      status: 400,
      body: { code: 21408, message: 'Permission to send an SMS has not been enabled' },
    });
    const sms = new TwilioSmsSender(config({ TWILIO_API_BASE: base }), new LogSmsSender());
    const err = await sms.send(ME, 'Hi').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SmsRefused);
    expect(err).toMatchObject({ status: 400, code: 21408 });
  });

  it('masks numbers in the log', () => {
    expect(maskPhone('+233245550142')).toBe('+233 *** **42');
  });

  it('refuses to start without its settings', () => {
    const base = { ...TEST_ENV, SMS_PROVIDER: 'twilio' };
    expect(envSchema.safeParse({ ...TEST_ENV }).success).toBe(true);
    expect(envSchema.safeParse(base).success).toBe(false);
    expect(
      envSchema.safeParse({
        ...base,
        TWILIO_ACCOUNT_SID: SID,
        TWILIO_API_KEY_SID: KEY,
        TWILIO_API_KEY_SECRET: 's',
      }).success,
    ).toBe(false);
    expect(
      envSchema.safeParse({
        ...base,
        TWILIO_ACCOUNT_SID: SID,
        TWILIO_API_KEY_SID: KEY,
        TWILIO_API_KEY_SECRET: 's',
        TWILIO_FROM: 'TONX',
        SMS_ALLOWED_TO: 'not-a-number',
      }).success,
    ).toBe(false);
  });
});
