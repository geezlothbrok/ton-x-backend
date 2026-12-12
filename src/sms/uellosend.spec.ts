import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it } from 'vitest';
import { TEST_ENV } from '../../test/setup/test-env.js';
import { envSchema, type Env } from '../config/env.js';
import { FallbackSmsSender } from './fallback.js';
import { LogSmsSender, SmsSender } from './sms.js';
import { SmsRefused } from './twilio.js';
import { UelloSendSmsSender } from './uellosend.js';

const ME = '+233200000001';
const STRANGER = '+233245550199';

function config(over: Record<string, string>) {
  const env = envSchema.parse({
    ...TEST_ENV,
    NODE_ENV: 'development',
    SMS_PROVIDER: 'uellosend',
    UELLOSEND_API_KEY: 'test-key',
    UELLOSEND_SENDER_ID: 'TON X Go',
    SMS_ALLOWED_TO: ME,
    ...over,
  });
  return { get: (k: keyof Env) => env[k] } as unknown as ConfigService<Env, true>;
}

describe('UelloSend texts (D-097)', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  /** A local stand-in for UelloSend that answers with `reply` and keeps what it got. */
  async function uello(reply: { status: number; body: object }) {
    const got: { url: string; type?: string; body: Record<string, unknown> }[] = [];
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        got.push({
          url: req.url ?? '',
          type: req.headers['content-type'],
          body: JSON.parse(body) as Record<string, unknown>,
        });
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((done) => server!.listen(0, done));
    return { got, base: `http://localhost:${(server.address() as AddressInfo).port}` };
  }

  const SENT = {
    status: 200,
    body: {
      status: 'Success',
      code: '200',
      desc: [{ status: 'success', recipient: '233200000001', message_id: 'm-1' }],
    },
  };

  it('posts the text as JSON with the key and the sender ID', async () => {
    const { got, base } = await uello(SENT);
    const log = new LogSmsSender();
    const sms = new UelloSendSmsSender(config({ UELLOSEND_API_BASE: base }), log);
    await sms.send(ME, '123456 is your TON X code.');
    expect(got).toHaveLength(1);
    expect(got[0].url).toBe('/quicksend/');
    expect(got[0].type).toBe('application/json');
    expect(got[0].body).toEqual({
      api_key: 'test-key',
      sender_id: 'TON X Go',
      recipient: ME,
      message: '123456 is your TON X code.',
    });
    expect(log.lastMessageTo(ME)).toBeUndefined();
  });

  it('outside production, texts only allowed numbers; the rest go to the log', async () => {
    const { got, base } = await uello(SENT);
    const log = new LogSmsSender();
    const sms = new UelloSendSmsSender(config({ UELLOSEND_API_BASE: base }), log);
    await sms.send(STRANGER, 'Your driver is on the way');
    expect(got).toHaveLength(0);
    expect(log.lastMessageTo(STRANGER)).toBe('Your driver is on the way');
  });

  it('turns a refusal into an error with UelloSend’s words', async () => {
    const { base } = await uello({
      status: 401,
      body: { status: 'Error', code: '401', desc: 'Insufficient credit' },
    });
    const sms = new UelloSendSmsSender(config({ UELLOSEND_API_BASE: base }), new LogSmsSender());
    const err = await sms.send(ME, 'Hi').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SmsRefused);
    expect(err).toMatchObject({ status: 401, message: 'Insufficient credit' });
  });

  it('a 200 that says Error is still a refusal', async () => {
    const { base } = await uello({
      status: 200,
      body: { status: 'Error', code: '404', desc: 'Sender ID not found on your account' },
    });
    const sms = new UelloSendSmsSender(config({ UELLOSEND_API_BASE: base }), new LogSmsSender());
    await expect(sms.send(ME, 'Hi')).rejects.toMatchObject({ status: 404 });
  });

  it('refuses to start without its settings, or with a bad fallback', () => {
    const base = { ...TEST_ENV, SMS_PROVIDER: 'uellosend' };
    const ok = { ...base, UELLOSEND_API_KEY: 'k', UELLOSEND_SENDER_ID: 'TON X Go' };
    expect(envSchema.safeParse(base).success).toBe(false);
    expect(envSchema.safeParse({ ...base, UELLOSEND_API_KEY: 'k' }).success).toBe(false);
    expect(envSchema.safeParse(ok).success).toBe(true);
    expect(envSchema.safeParse({ ...ok, UELLOSEND_SENDER_ID: 'TONX GO NOW!' }).success).toBe(false);
    expect(envSchema.safeParse({ ...ok, SMS_FALLBACK: 'uellosend' }).success).toBe(false);
    // Twilio as the second gateway needs its own settings.
    expect(envSchema.safeParse({ ...ok, SMS_FALLBACK: 'twilio' }).success).toBe(false);
    expect(
      envSchema.safeParse({ ...TEST_ENV, SMS_FALLBACK: 'uellosend', ...ok, SMS_PROVIDER: 'log' })
        .success,
    ).toBe(false);
  });
});

describe('Two gateways (D-097)', () => {
  class Fake extends SmsSender {
    sent: string[] = [];
    constructor(private readonly fails: boolean) {
      super();
    }
    send(to: string): Promise<void> {
      if (this.fails) return Promise.reject(new Error('down'));
      this.sent.push(to);
      return Promise.resolve();
    }
  }

  it('uses the first gateway while it works', async () => {
    const [a, b] = [new Fake(false), new Fake(false)];
    await new FallbackSmsSender(a, b, ['A', 'B']).send(ME, 'Hi');
    expect(a.sent).toEqual([ME]);
    expect(b.sent).toEqual([]);
  });

  it('sends through the second when the first fails', async () => {
    const [a, b] = [new Fake(true), new Fake(false)];
    await new FallbackSmsSender(a, b, ['A', 'B']).send(ME, 'Hi');
    expect(b.sent).toEqual([ME]);
  });

  it('fails when both fail', async () => {
    const sms = new FallbackSmsSender(new Fake(true), new Fake(true), ['A', 'B']);
    await expect(sms.send(ME, 'Hi')).rejects.toThrow('down');
  });
});
