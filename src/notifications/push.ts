import { readFileSync } from 'node:fs';
import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { apnsSet, type Env } from '../config/env.js';
import type { PushPlatform } from '../generated/prisma/client.js';
import { APNS_HOSTS, ApnsClient } from './apns.js';
import { FcmClient, type ServiceAccount } from './fcm.js';

export interface PushDevice {
  token: string;
  platform: PushPlatform;
  app: 'customer' | 'driver';
}

export interface PushMessage {
  title: string;
  body: string;
  /** The notification's event id: the app drops it if the live channel already showed it. */
  eventId: string;
  data: Record<string, string>;
  /** A sound file in the app ("trip_request.wav"), or null for none. */
  sound: string | null;
  /** The Android notification channel the app made for it. */
  channelId: string;
  /** Shown through Focus on iPhone (new loads). */
  timeSensitive: boolean;
  /** Not worth showing after this (a load offer that ran out). */
  expiresAt: Date | null;
  /**
   * A later push with the same id replaces this one on the phone (Apple's
   * `apns-collapse-id`, Android's notification tag). See `pushSlotOf`.
   */
  collapseId?: string;
  /** iPhone groups pushes with the same thread (`aps.thread-id`). */
  threadId?: string;
  /** Firebase keeps only the newest push with this key for a phone that is offline. */
  offlineKey?: string;
}

export type PushResult = 'sent' | 'invalid_token';

/**
 * Sends one push notification to one phone (D-056, D-057). Answers `invalid_token` when the
 * phone no longer accepts pushes (the app was removed): the token is then forgotten. Throws
 * for anything that may work on a later try.
 */
export abstract class PushSender {
  abstract send(device: PushDevice, message: PushMessage): Promise<PushResult>;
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

  send(device: PushDevice, message: PushMessage): Promise<PushResult> {
    if (device.token.startsWith(FAILING_TEST_TOKEN))
      return Promise.reject(new Error('provider unavailable'));
    if (device.token.startsWith(INVALID_TEST_TOKEN)) return Promise.resolve('invalid_token');
    this.logger.log(
      `(not sent, development) ${device.platform} …${device.token.slice(-6)}: ${message.title}`,
    );
    return Promise.resolve('sent');
  }
}

/**
 * Real push (D-057): iPhones through Apple (APNs), Android phones through Firebase Cloud
 * Messaging, straight from this server. Outside production one side may be left unset while
 * its account is being made; that side's pushes then only go to the log.
 */
@Injectable()
export class NativePushSender extends PushSender implements OnModuleDestroy {
  private readonly logger = new Logger('Push');
  private readonly apns?: ApnsClient;
  private readonly fcm?: FcmClient;

  constructor(
    config: ConfigService<Env, true>,
    private readonly fallback: LogPushSender,
  ) {
    super();
    const env = {
      APNS_KEY_FILE: config.get('APNS_KEY_FILE', { infer: true }),
      APNS_KEY_ID: config.get('APNS_KEY_ID', { infer: true }),
      APNS_TEAM_ID: config.get('APNS_TEAM_ID', { infer: true }),
    };
    if (apnsSet(env)) {
      const production =
        (config.get('APNS_ENV', { infer: true }) ??
          (config.get('NODE_ENV', { infer: true }) === 'production' ? 'production' : 'sandbox')) ===
        'production';
      this.apns = new ApnsClient({
        key: readFileSync(env.APNS_KEY_FILE!, 'utf8'),
        keyId: env.APNS_KEY_ID!,
        teamId: env.APNS_TEAM_ID!,
        host: production ? APNS_HOSTS.production : APNS_HOSTS.sandbox,
      });
      this.logger.log(`Apple push on (${production ? 'production' : 'sandbox'})`);
    }
    const fcmFile = config.get('FCM_SERVICE_ACCOUNT_FILE', { infer: true });
    if (fcmFile) {
      const account = JSON.parse(readFileSync(fcmFile, 'utf8')) as ServiceAccount;
      if (!account.project_id || !account.client_email || !account.private_key)
        throw new Error('FCM_SERVICE_ACCOUNT_FILE is not a Firebase service account file');
      this.fcm = new FcmClient(account);
      this.logger.log(`Firebase push on (project ${account.project_id})`);
    }
  }

  send(device: PushDevice, message: PushMessage): Promise<PushResult> {
    const client = device.platform === 'ios' ? this.apns : this.fcm;
    return client ? client.send(device, message) : this.fallback.send(device, message);
  }

  onModuleDestroy() {
    this.apns?.close();
  }
}
