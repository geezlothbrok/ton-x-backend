import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaService } from '../database/prisma.service.js';
import {
  customerView,
  driverView,
  type CustomerUserView,
  type DriverUserView,
} from '../accounts/views.js';
import { Prisma, type CustomerProfile, type DriverProfile } from '../generated/prisma/client.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import { SmsSender } from '../sms/sms.module.js';
import {
  actorRole,
  CODE_LOCK_MS,
  CODE_MAX_TRIES,
  CODE_RESEND_SEC,
  CODE_TTL_MS,
  type PhoneApp,
} from './auth.types.js';
import {
  GoogleIdTokenVerifier,
  GoogleTokenRefused,
  type GoogleIdentity,
} from './google-id-token.js';
import { TokensService, type TokenPair } from './tokens.service.js';

/** How many codes and checks are allowed, per phone number and per network address. */
const LIMITS = {
  codesPerPhone: { limit: 5, windowSec: 60 * 60 },
  codesPerIp: { limit: 30, windowSec: 60 * 60 },
  checksPerIp: { limit: 60, windowSec: 10 * 60 },
};

export type VerifyResult =
  | { app: 'customer'; tokens: TokenPair; user: CustomerUserView; isNew: boolean }
  | { app: 'driver'; tokens: TokenPair; user: DriverUserView };
/** The result for one app, so each sign-in route has its own answer type. */
export type VerifyResultFor<A extends PhoneApp> = Extract<VerifyResult, { app: A }>;

const source = (app: PhoneApp): 'customer_app' | 'driver_app' =>
  app === 'customer' ? 'customer_app' : 'driver_app';
const lockKey = (app: PhoneApp, phone: string) => `code:${app}:${phone}`;

/** The Google account in this sign-in is already linked to another person. */
class GoogleInUse extends Error {
  constructor(readonly identityId: string) {
    super('Google account linked to another person');
  }
}

/** A Google name usable as a customer name (the profile's own rules: 2 to 80 characters). */
function nameFromGoogle(name: string | undefined): string | undefined {
  const n = name?.trim().slice(0, 80).trim();
  return n && n.length >= 2 ? n : undefined;
}

/** A verified Google email usable as the profile email (lower case, like the profile's). */
function emailFromGoogle(email: string | undefined): string | undefined {
  const e = email?.trim().toLowerCase();
  return e && e.length <= 254 && z.email().safeParse(e).success ? e : undefined;
}

/**
 * Sign-in with a text-message code for the customer and driver apps (D-007, D-041):
 * 6 digits, valid 5 minutes, 5 tries, a new one after 60 seconds, 15-minute lock after
 * the 5th wrong try. Codes are stored only as keyed hashes.
 */
@Injectable()
export class PhoneAuthService {
  private readonly logger = new Logger(PhoneAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly limits: RateLimitService,
    private readonly sms: SmsSender,
    private readonly tokens: TokensService,
    private readonly audit: AuditService,
    private readonly google: GoogleIdTokenVerifier,
  ) {}

  async requestCode(
    app: PhoneApp,
    phone: string,
    socialTicket: string | undefined,
    client: ClientInfo,
  ): Promise<{ resendAfterSec: number }> {
    await this.googleIdentity(socialTicket);
    await this.refuseIfLocked(app, phone);

    const last = await this.prisma.phoneCode.findFirst({
      where: { phone, app, purpose: 'sign_in' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    const waited = last ? (Date.now() - last.createdAt.getTime()) / 1000 : Infinity;
    if (waited < CODE_RESEND_SEC) {
      throw apiError(429, 'RESEND_TOO_SOON', {
        retryAfterSec: Math.ceil(CODE_RESEND_SEC - waited),
      });
    }

    for (const [key, rule] of [
      [`codes:phone:${phone}`, LIMITS.codesPerPhone],
      [`codes:ip:${client.ip}`, LIMITS.codesPerIp],
    ] as const) {
      const hit = await this.limits.hit(key, rule.limit, rule.windowSec);
      if (!hit.allowed) throw apiError(429, 'RATE_LIMITED', { retryAfterSec: hit.retryAfterSec });
    }

    const code = this.crypto.code();
    await this.prisma.phoneCode.create({
      data: {
        phone,
        app,
        purpose: 'sign_in',
        codeHash: this.codeHash(app, phone, code),
        maxAttempts: CODE_MAX_TRIES,
        expiresAt: new Date(Date.now() + CODE_TTL_MS),
        ip: client.ip,
      },
    });
    try {
      await this.sms.send(
        phone,
        `${code} is your TON X code. It expires in 5 minutes. Never share it.`,
      );
    } catch (err) {
      this.logger.error(`Could not send the sign-in text: ${(err as Error).message}`);
      throw apiError(503, 'SMS_FAILED');
    }
    return { resendAfterSec: CODE_RESEND_SEC };
  }

  async verifyCode<A extends PhoneApp>(
    app: A,
    phone: string,
    code: string,
    socialTicket: string | undefined,
    client: ClientInfo,
  ): Promise<VerifyResultFor<A>> {
    // Checked again here: the token is the only proof of the Google account, and it is
    // checked before the code so a refused token never uses the code up.
    const google = await this.googleIdentity(socialTicket);
    const hit = await this.limits.hit(
      `checks:ip:${client.ip}`,
      LIMITS.checksPerIp.limit,
      LIMITS.checksPerIp.windowSec,
    );
    if (!hit.allowed) throw apiError(429, 'RATE_LIMITED', { retryAfterSec: hit.retryAfterSec });
    await this.refuseIfLocked(app, phone);

    const latest = await this.prisma.phoneCode.findFirst({
      where: { phone, app, purpose: 'sign_in' },
      orderBy: { createdAt: 'desc' },
    });
    if (!latest || latest.consumedAt || latest.expiresAt <= new Date()) {
      throw apiError(410, 'CODE_EXPIRED');
    }
    if (latest.attempts >= latest.maxAttempts) throw await this.lockNow(app, phone, client);

    if (!this.crypto.same(latest.codeHash, this.codeHash(app, phone, code))) {
      // Count the try in the database itself, so parallel guesses cannot skip the limit.
      const rows = await this.prisma.$queryRaw<{ attempts: number }[]>`
        UPDATE phone_codes SET attempts = attempts + 1
        WHERE id = ${latest.id}::uuid AND attempts < max_attempts AND consumed_at IS NULL
        RETURNING attempts`;
      const attempts = rows[0]?.attempts ?? latest.maxAttempts;
      const triesLeft = latest.maxAttempts - attempts;
      if (triesLeft <= 0) throw await this.lockNow(app, phone, client);
      await this.audit.write({
        actor: { type: app, role: actorRole(app), name: 'Unknown' },
        action: 'auth.code_wrong',
        category: 'authentication',
        resource: { type: app, id: phone, name: 'Phone number' },
        outcome: 'failure',
        security: true,
        source: source(app),
        changes: [{ field: 'phone', label: 'Phone number', after: phone, personal: true }],
        client,
      });
      throw apiError(401, 'CODE_WRONG', { triesLeft });
    }

    const used = await this.prisma.phoneCode.updateMany({
      where: {
        id: latest.id,
        consumedAt: null,
        expiresAt: { gt: new Date() },
        attempts: { lt: latest.maxAttempts },
      },
      data: { consumedAt: new Date() },
    });
    if (used.count === 0) throw apiError(410, 'CODE_EXPIRED');

    // signIn builds the result for the app it is given.
    return (await this.signIn(app, phone, client, google)) as VerifyResultFor<A>;
  }

  /**
   * The Google account behind a `socialTicket` (the app's Google ID token), or nothing when
   * there is none. A token that is not accepted, or Google sign-in not being set up
   * (GOOGLE_CLIENT_IDS empty), gives `400 SOCIAL_FAILED`, never the reason. Apple is not
   * set up yet, so an Apple token is refused the same way.
   */
  private async googleIdentity(ticket: string | undefined): Promise<GoogleIdentity | undefined> {
    if (!ticket) return undefined;
    try {
      return await this.google.verify(ticket);
    } catch (err) {
      const why = err instanceof GoogleTokenRefused ? err.message : 'could not check the token';
      this.logger.warn(`Google sign-in refused: ${why}`);
      throw apiError(400, 'SOCIAL_FAILED');
    }
  }

  private async signIn(
    app: PhoneApp,
    phone: string,
    client: ClientInfo,
    google?: GoogleIdentity,
  ): Promise<VerifyResult> {
    const run = () =>
      this.prisma.$transaction(async (tx) => {
        const now = new Date();
        const user =
          (await tx.user.findUnique({ where: { phone } })) ??
          (await tx.user.create({ data: { phone, phoneVerifiedAt: now } }));
        if (!user.phoneVerifiedAt) {
          await tx.user.update({ where: { id: user.id }, data: { phoneVerifiedAt: now } });
        }
        // Before the session: a Google account that belongs to someone else stops the
        // sign-in, and the transaction leaves nothing behind (no account, no session).
        const linked = google
          ? await tx.userIdentity.findUnique({
              where: { provider_subject: { provider: 'google', subject: google.sub } },
            })
          : null;
        if (linked && linked.userId !== user.id) throw new GoogleInUse(linked.id);

        let profile =
          app === 'customer'
            ? ((await tx.customerProfile.findUnique({ where: { userId: user.id } })) ??
              (await tx.customerProfile.create({ data: { userId: user.id } })))
            : ((await tx.driverProfile.findUnique({ where: { userId: user.id } })) ??
              (await tx.driverProfile.create({ data: { userId: user.id } })));
        // Decided before any Google prefill, so a new customer still sees the set-up screens,
        // with the name and email already filled in.
        const isNew = !profile.fullName;

        if (google && !linked) {
          const identity = await tx.userIdentity.create({
            data: {
              userId: user.id,
              provider: 'google',
              subject: google.sub,
              email: emailFromGoogle(google.email) ?? null,
            },
          });
          // A new customer's empty name and email are filled from Google; nothing a person
          // typed is ever replaced. Driver names change only through support (D-044).
          const prefill: { fullName?: string; email?: string } = {};
          if (app === 'customer' && !profile.fullName) {
            const current = profile as CustomerProfile;
            const fullName = nameFromGoogle(google.name);
            const email = emailFromGoogle(google.email);
            if (fullName) prefill.fullName = fullName;
            if (email && !current.email) prefill.email = email;
            if (prefill.fullName || prefill.email) {
              profile = await tx.customerProfile.update({
                where: { userId: user.id },
                data: prefill,
              });
            }
          }
          await this.audit.write(
            {
              actor: {
                type: app,
                id: user.id,
                role: actorRole(app),
                name: profile.fullName ?? `New ${app}`,
              },
              action: 'auth.google_linked',
              category: 'authentication',
              resource: { type: 'user_identity', id: identity.id, name: 'Google account' },
              outcome: 'success',
              source: source(app),
              changes: [
                ...(identity.email
                  ? [
                      {
                        field: 'email',
                        label: 'Google email',
                        after: identity.email,
                        personal: true,
                      },
                    ]
                  : []),
                ...(prefill.fullName
                  ? [{ field: 'fullName', label: 'Name', after: prefill.fullName, personal: true }]
                  : []),
                ...(prefill.email
                  ? [
                      {
                        field: 'profileEmail',
                        label: 'Email',
                        after: prefill.email,
                        personal: true,
                      },
                    ]
                  : []),
              ],
              client,
              related: app === 'customer' ? { customerId: user.id } : { driverId: user.id },
            },
            tx,
          );
        }

        const tokens = await this.tokens.startSession(tx, user.id, app, client);
        await this.audit.write(
          {
            actor: {
              type: app,
              id: user.id,
              role: actorRole(app),
              name: profile.fullName ?? `New ${app}`,
            },
            action: 'auth.signed_in',
            category: 'authentication',
            resource: { type: 'session', id: tokens.sessionId },
            outcome: 'success',
            source: source(app),
            client,
            related: app === 'customer' ? { customerId: user.id } : { driverId: user.id },
          },
          tx,
        );
        const pair = { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };
        return app === 'customer'
          ? ({
              app,
              tokens: pair,
              user: customerView(user.id, phone, profile as CustomerProfile),
              isNew,
            } as const)
          : ({
              app,
              tokens: pair,
              user: driverView(user.id, phone, profile as DriverProfile),
            } as const);
      });
    try {
      try {
        return await run();
      } catch (err) {
        // Two first sign-ins for the same new number (or the same new Google account) at
        // the same moment: the other one saved first, so try once more and find it.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          return await run();
        }
        throw err;
      }
    } catch (err) {
      if (err instanceof GoogleInUse) throw await this.refuseGoogleInUse(app, phone, err, client);
      throw err;
    }
  }

  /**
   * `409 SOCIAL_IN_USE`: the Google account is linked to another person, so this sign-in
   * is refused (the code was right, but no session is made). Written to the audit log as a
   * security record: it may be someone trying another person's Google account.
   */
  private async refuseGoogleInUse(
    app: PhoneApp,
    phone: string,
    err: GoogleInUse,
    client: ClientInfo,
  ) {
    await this.audit.write({
      actor: { type: app, role: actorRole(app), name: 'Unknown' },
      action: 'auth.google_in_use',
      category: 'security',
      resource: { type: 'user_identity', id: err.identityId, name: 'Google account' },
      outcome: 'denied',
      reason: 'The Google account is linked to another account',
      security: true,
      source: source(app),
      changes: [{ field: 'phone', label: 'Phone number', after: phone, personal: true }],
      client,
    });
    return apiError(409, 'SOCIAL_IN_USE');
  }

  private codeHash(app: PhoneApp, phone: string, code: string) {
    return this.crypto.hash('phone-code', `${app}:${phone}:${code}`);
  }

  private async refuseIfLocked(app: PhoneApp, phone: string) {
    const until = await this.limits.lockedUntil(lockKey(app, phone));
    if (until) throw apiError(429, 'CODE_LOCKED', { lockedUntil: until.toISOString() });
  }

  private async lockNow(app: PhoneApp, phone: string, client: ClientInfo) {
    const until = await this.limits.lock(lockKey(app, phone), CODE_LOCK_MS);
    await this.audit.write({
      actor: { type: app, role: actorRole(app), name: 'Unknown' },
      action: 'auth.code_locked',
      category: 'security',
      resource: { type: app, id: phone, name: 'Phone number' },
      outcome: 'denied',
      reason: `${CODE_MAX_TRIES} wrong codes; locked for 15 minutes`,
      security: true,
      source: source(app),
      changes: [{ field: 'phone', label: 'Phone number', after: phone, personal: true }],
      client,
    });
    return apiError(429, 'CODE_LOCKED', { lockedUntil: until.toISOString() });
  }
}
