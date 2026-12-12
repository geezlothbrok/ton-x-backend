import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import nodemailer, { type Transporter } from 'nodemailer';
import type { Env } from '../config/env.js';
import { EmailSender, type Email, type LogEmailSender } from './email.js';

/**
 * Sends through a mail server with a user name and password (D-100), e.g. Gmail
 * (smtp.gmail.com, an app password) or a sending service's SMTP. Port 587 must upgrade to
 * TLS before signing in, so the password never crosses the network in the clear; 465 uses
 * TLS from the start. The password is never logged.
 *
 * Outside production only addresses in EMAIL_ALLOWED_TO get a real email; the rest go to
 * the log, so development and demo accounts never email strangers.
 */
export class SmtpEmailSender extends EmailSender {
  private readonly logger = new Logger('Email');
  private readonly mail: Transporter;
  private readonly from: string;
  private readonly replyTo?: string;
  private readonly allowed: Set<string> | null;

  constructor(
    config: ConfigService<Env, true>,
    private readonly fallback: LogEmailSender,
  ) {
    super();
    const port = config.get('SMTP_PORT', { infer: true });
    this.mail = nodemailer.createTransport({
      host: config.get('SMTP_HOST', { infer: true }),
      port,
      secure: port === 465,
      requireTLS: port !== 465,
      auth: {
        user: config.get('SMTP_USER', { infer: true }),
        pass: config.get('SMTP_PASSWORD', { infer: true }),
      },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
    this.from = config.get('EMAIL_FROM', { infer: true })!;
    this.replyTo = config.get('EMAIL_REPLY_TO', { infer: true });
    this.allowed =
      config.get('NODE_ENV', { infer: true }) === 'production'
        ? null
        : new Set(config.get('EMAIL_ALLOWED_TO', { infer: true }));
  }

  async send(email: Email): Promise<void> {
    if (this.allowed && !this.allowed.has(email.to.toLowerCase())) return this.fallback.send(email);
    try {
      await this.mail.sendMail({
        from: this.from,
        replyTo: this.replyTo,
        to: email.to,
        subject: email.subject,
        text: email.text,
        attachments: email.attachments?.map((a) => ({
          filename: a.fileName,
          contentType: a.contentType,
          content: a.content,
        })),
      });
    } catch (e) {
      // The server's answer only (e.g. "535 Username and Password not accepted"), no address.
      const why = (e as Error).message.replace(/[^\s<>@]+@[^\s<>]+/g, '<address>');
      this.logger.warn(`The mail server refused an email: ${why.slice(0, 200)}`);
      throw new Error(`SMTP: ${why.slice(0, 200)}`, { cause: e });
    }
  }
}
