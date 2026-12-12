import { Injectable, Logger } from '@nestjs/common';

export interface EmailAttachment {
  fileName: string;
  contentType: string;
  content: Buffer;
}

export interface Email {
  to: string;
  subject: string;
  text: string;
  attachments?: EmailAttachment[];
}

/** Sends one email; throws when the mail server refuses it or does not answer. */
export abstract class EmailSender {
  abstract send(email: Email): Promise<void>;
}

/**
 * Development and test stand-in: writes the email to the server log and sends nothing.
 * The environment check refuses it in production. Tests read the last email.
 */
@Injectable()
export class LogEmailSender extends EmailSender {
  private readonly logger = new Logger('Email');
  private readonly last = new Map<string, Email>();

  send(email: Email): Promise<void> {
    this.last.set(email.to, email);
    const files = email.attachments?.map((a) => ` [${a.fileName}]`).join('') ?? '';
    this.logger.log(
      `(not sent, development) to ${email.to}: ${email.subject}${files}\n${email.text}`,
    );
    return Promise.resolve();
  }

  lastEmailTo(to: string): Email | undefined {
    return this.last.get(to);
  }
}
