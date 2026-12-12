import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import type { LogSmsSender } from './sms.js';
import { SmsSender } from './sms.js';
import { maskPhone, SmsRefused } from './twilio.js';

/**
 * UelloSend's answer (https://uellosend.com/sms/developers): always this shape. `code` is the
 * HTTP status as text; `desc` is the result (one entry per number) or the error in words.
 */
interface UelloAnswer {
  status?: 'Success' | 'Error';
  code?: string;
  desc?: string | { status?: string; recipient?: string; message_id?: string }[];
}

/**
 * Sends texts through UelloSend, a Ghana SMS gateway (D-097): one JSON POST to /quicksend/
 * per message, with the API key in the body (their only way) and an approved sender ID.
 * Uses Node's built-in fetch: no package.
 *
 * Like Twilio: outside production, only numbers in SMS_ALLOWED_TO get a real text; the rest
 * go to the log. Message text is never logged here: it holds sign-in codes.
 */
export class UelloSendSmsSender extends SmsSender {
  private readonly logger = new Logger('SMS');
  private readonly url: string;
  private readonly apiKey: string;
  private readonly senderId: string;
  private readonly allowed: Set<string> | null;

  constructor(
    config: ConfigService<Env, true>,
    private readonly fallback: LogSmsSender,
  ) {
    super();
    const base = config.get('UELLOSEND_API_BASE', { infer: true }).replace(/\/$/, '');
    this.url = `${base}/quicksend/`;
    this.apiKey = config.get('UELLOSEND_API_KEY', { infer: true })!;
    this.senderId = config.get('UELLOSEND_SENDER_ID', { infer: true })!;
    this.allowed =
      config.get('NODE_ENV', { infer: true }) === 'production'
        ? null
        : new Set(config.get('SMS_ALLOWED_TO', { infer: true }));
  }

  async send(to: string, text: string): Promise<void> {
    if (this.allowed && !this.allowed.has(to)) return this.fallback.send(to, text);

    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        api_key: this.apiKey,
        sender_id: this.senderId,
        recipient: to,
        message: text,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const answer = (await res.json().catch(() => ({}))) as UelloAnswer;
    const sent = Array.isArray(answer.desc) ? answer.desc[0] : undefined;
    if (res.ok && answer.status === 'Success' && sent?.status === 'success') {
      this.logger.log(`sent by UelloSend to ${maskPhone(to)} (${sent.message_id ?? 'no id'})`);
      return;
    }
    const status = Number(answer.code) || res.status;
    const why = typeof answer.desc === 'string' ? answer.desc : `HTTP ${res.status}`;
    this.logger.warn(`UelloSend refused for ${maskPhone(to)}: ${status} ${why}`);
    throw new SmsRefused(status, undefined, why);
  }
}
