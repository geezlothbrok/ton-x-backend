import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import type { LogSmsSender } from './sms.js';
import { SmsSender } from './sms.js';

/** Twilio's answer when a message is refused (https://www.twilio.com/docs/api/errors). */
interface TwilioError {
  code?: number;
  message?: string;
}

/** "+233245550142" → "+233 *** **42": enough to tell numbers apart in the log. */
export const maskPhone = (to: string) => `${to.slice(0, 4)} *** **${to.slice(-2)}`;

/** A refused text, with Twilio's error code (e.g. 21408: country not enabled). */
export class SmsRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: number | undefined,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Sends texts through Twilio Programmable Messaging (D-059): one form POST per message,
 * signed in with an API key (revocable on its own, unlike the Auth Token). Uses Node's
 * built-in fetch: no Twilio package.
 *
 * Outside production, only numbers in SMS_ALLOWED_TO get a real text; the rest go to the
 * log, so development data (made-up numbers that may be real) never texts strangers.
 * Message text is never logged here: it holds sign-in codes.
 */
export class TwilioSmsSender extends SmsSender {
  private readonly logger = new Logger('SMS');
  private readonly url: string;
  private readonly auth: string;
  private readonly sender: Record<string, string>;
  private readonly allowed: Set<string> | null;

  constructor(
    config: ConfigService<Env, true>,
    private readonly fallback: LogSmsSender,
  ) {
    super();
    const sid = config.get('TWILIO_ACCOUNT_SID', { infer: true })!;
    const keySid = config.get('TWILIO_API_KEY_SID', { infer: true })!;
    const keySecret = config.get('TWILIO_API_KEY_SECRET', { infer: true })!;
    const base = config.get('TWILIO_API_BASE', { infer: true }).replace(/\/$/, '');
    this.url = `${base}/2010-04-01/Accounts/${sid}/Messages.json`;
    this.auth = `Basic ${Buffer.from(`${keySid}:${keySecret}`).toString('base64')}`;
    const service = config.get('TWILIO_MESSAGING_SERVICE_SID', { infer: true });
    this.sender = service
      ? { MessagingServiceSid: service }
      : { From: config.get('TWILIO_FROM', { infer: true }) };
    this.allowed =
      config.get('NODE_ENV', { infer: true }) === 'production'
        ? null
        : new Set(config.get('SMS_ALLOWED_TO', { infer: true }));
  }

  async send(to: string, text: string): Promise<void> {
    if (this.allowed && !this.allowed.has(to)) return this.fallback.send(to, text);

    const res = await fetch(this.url, {
      method: 'POST',
      headers: {
        authorization: this.auth,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams({ To: to, Body: text, ...this.sender }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const { sid } = (await res.json().catch(() => ({}))) as { sid?: string };
      this.logger.log(`sent to ${maskPhone(to)} (${sid ?? 'no sid'})`);
      return;
    }
    const err = (await res.json().catch(() => ({}))) as TwilioError;
    this.logger.warn(
      `refused for ${maskPhone(to)}: HTTP ${res.status}, Twilio ${err.code ?? '?'} ${err.message ?? ''}`,
    );
    throw new SmsRefused(res.status, err.code, err.message ?? `HTTP ${res.status}`);
  }
}
