import { Global, Injectable, Logger, Module } from '@nestjs/common';

export interface Email {
  to: string;
  subject: string;
  text: string;
}

/** Sends email. A real provider comes in Phase 5 (TODO: choose one). */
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
    this.logger.log(`(not sent, development) to ${email.to}: ${email.subject}\n${email.text}`);
    return Promise.resolve();
  }

  lastEmailTo(to: string): Email | undefined {
    return this.last.get(to);
  }
}

@Global()
@Module({
  providers: [LogEmailSender, { provide: EmailSender, useExisting: LogEmailSender }],
  exports: [EmailSender, LogEmailSender],
})
export class EmailModule {}
