import { Global, Injectable, Logger, Module } from '@nestjs/common';

/** Sends text messages. Real providers come in Phase 5 (TODO: choose one). */
export abstract class SmsSender {
  abstract send(to: string, text: string): Promise<void>;
}

/**
 * Development and test stand-in: writes the message to the server log and never sends a
 * text. The environment check refuses it in production. Tests read the last message.
 */
@Injectable()
export class LogSmsSender extends SmsSender {
  private readonly logger = new Logger('SMS');
  private readonly last = new Map<string, string>();

  send(to: string, text: string): Promise<void> {
    this.last.set(to, text);
    this.logger.log(`(not sent, development) to ${to}: ${text}`);
    return Promise.resolve();
  }

  lastMessageTo(to: string): string | undefined {
    return this.last.get(to);
  }
}

@Global()
@Module({
  providers: [LogSmsSender, { provide: SmsSender, useExisting: LogSmsSender }],
  exports: [SmsSender, LogSmsSender],
})
export class SmsModule {}
