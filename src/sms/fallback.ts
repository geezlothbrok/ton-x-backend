import { Logger } from '@nestjs/common';
import { SmsSender } from './sms.js';
import { maskPhone } from './twilio.js';

/**
 * Two SMS gateways (D-097): every text goes through the first; when it refuses or does not
 * answer, the second sends it. A gateway that timed out may still deliver late, so the
 * customer can then get the same text twice: better than a sign-in code that never comes.
 */
export class FallbackSmsSender extends SmsSender {
  private readonly logger = new Logger('SMS');

  constructor(
    private readonly first: SmsSender,
    private readonly second: SmsSender,
    private readonly names: [string, string],
  ) {
    super();
  }

  async send(to: string, text: string): Promise<void> {
    try {
      await this.first.send(to, text);
    } catch (e) {
      this.logger.warn(
        `${this.names[0]} failed for ${maskPhone(to)} (${(e as Error).message}); trying ${this.names[1]}`,
      );
      await this.second.send(to, text);
    }
  }
}
