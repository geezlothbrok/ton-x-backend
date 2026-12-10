import { Injectable, Logger } from '@nestjs/common';
import type { PushPlatform } from '../generated/prisma/client.js';

export interface PushDevice {
  token: string;
  platform: PushPlatform;
}

export interface PushMessage {
  title: string;
  body: string;
  /** The notification's event id: the app drops it if the live channel already showed it. */
  eventId: string;
  data: Record<string, string>;
}

/**
 * Sends one push notification to one phone (D-056). The real provider (Apple and Google, or
 * a service in front of them) comes in Phase 5 step 3.
 *
 * Answers `invalid_token` when the phone no longer accepts pushes (the app was removed): the
 * token is then forgotten. Throws for anything that may work on a later try.
 */
export abstract class PushSender {
  abstract send(device: PushDevice, message: PushMessage): Promise<'sent' | 'invalid_token'>;
}

/** Tokens the stand-in answers like a removed app, or like a provider outage (tests). */
export const INVALID_TEST_TOKEN = 'test-invalid-';
export const FAILING_TEST_TOKEN = 'test-failing-';

/**
 * Development and test stand-in: writes the push to the server log and never sends it. The
 * environment check refuses it in production. Test tokens act by their prefix, so every copy
 * of the API (each test file runs its own) answers the same way.
 */
@Injectable()
export class LogPushSender extends PushSender {
  private readonly logger = new Logger('Push');

  send(device: PushDevice, message: PushMessage): Promise<'sent' | 'invalid_token'> {
    if (device.token.startsWith(FAILING_TEST_TOKEN))
      return Promise.reject(new Error('provider unavailable'));
    if (device.token.startsWith(INVALID_TEST_TOKEN)) return Promise.resolve('invalid_token');
    this.logger.log(
      `(not sent, development) ${device.platform} …${device.token.slice(-6)}: ${message.title}`,
    );
    return Promise.resolve('sent');
  }
}
