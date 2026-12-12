import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it } from 'vitest';
import { TEST_ENV } from '../../test/setup/test-env.js';
import { envSchema, type Env } from '../config/env.js';
import { LogEmailSender } from './email.js';
import { SmtpEmailSender } from './smtp.js';

const ME = 'me@tonx.test';

const base = {
  ...TEST_ENV,
  NODE_ENV: 'development',
  EMAIL_PROVIDER: 'smtp',
  SMTP_HOST: '127.0.0.1',
  SMTP_USER: 'sender@tonx.test',
  SMTP_PASSWORD: 'not-a-real-password',
  EMAIL_FROM: 'TON X <sender@tonx.test>',
  EMAIL_ALLOWED_TO: ME,
};

function config(over: Record<string, string>) {
  const env = envSchema.parse({ ...base, ...over });
  return { get: (k: keyof Env) => env[k] } as unknown as ConfigService<Env, true>;
}

const email = (to: string) => ({ to, subject: 'Hello', text: 'A test' });

describe('SMTP email (D-100)', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  /** A mail server that does not offer TLS, and keeps every line it was sent. */
  async function plainServer() {
    const lines: string[] = [];
    server = createServer((socket: Socket) => {
      socket.write('220 fake ESMTP\r\n');
      socket.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString().split('\r\n').filter(Boolean)) {
          lines.push(line);
          if (/^EHLO/i.test(line)) socket.write('250-fake\r\n250 AUTH PLAIN LOGIN\r\n');
          else if (/^HELO/i.test(line)) socket.write('250 fake\r\n');
          else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
          else socket.write('502 not here\r\n');
        }
      });
    });
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    return { port: (server.address() as AddressInfo).port, lines };
  }

  it('never signs in to a server without TLS on port 587', async () => {
    const s = await plainServer();
    const log = new LogEmailSender();
    const sender = new SmtpEmailSender(config({ SMTP_PORT: String(s.port) }), log);
    await expect(sender.send(email(ME))).rejects.toThrow(/^SMTP: /);
    // The password was never sent: no AUTH line reached the server.
    expect(s.lines.some((l) => /^AUTH/i.test(l))).toBe(false);
    expect(log.lastEmailTo(ME)).toBeUndefined();
  });

  it('outside production, writes emails to anyone else to the log', async () => {
    const log = new LogEmailSender();
    const sender = new SmtpEmailSender(config({ SMTP_PORT: '1' }), log);
    await sender.send(email('stranger@example.com'));
    expect(log.lastEmailTo('stranger@example.com')?.subject).toBe('Hello');
  });

  it('refuses SMTP without its settings, and a web address as the host', () => {
    expect(() => envSchema.parse({ ...base, SMTP_PASSWORD: '' })).toThrow(/SMTP_PASSWORD/);
    expect(() => envSchema.parse({ ...base, SMTP_HOST: 'https://gmail.com' })).toThrow(/host name/);
    expect(envSchema.parse({ ...base, SMTP_HOST: 'smtp.gmail.com' }).SMTP_PORT).toBe(587);
  });
});
