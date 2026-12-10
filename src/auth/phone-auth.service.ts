import { Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaService } from '../database/prisma.service.js';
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
import { TokensService, type TokenPair } from './tokens.service.js';

/** How many codes and checks are allowed, per phone number and per network address. */
const LIMITS = {
  codesPerPhone: { limit: 5, windowSec: 60 * 60 },
  codesPerIp: { limit: 30, windowSec: 60 * 60 },
  checksPerIp: { limit: 60, windowSec: 10 * 60 },
};

export interface CustomerUserView {
  id: string;
  phone: string;
  fullName?: string;
  email?: string;
  bookingFor?: 'personal' | 'business';
  businessName?: string;
}

export interface DriverUserView {
  id: string;
  phone: string;
  fullName?: string;
  approval: DriverProfile['approval'];
  welcomed: boolean;
}

export type VerifyResult =
  | { app: 'customer'; tokens: TokenPair; user: CustomerUserView; isNew: boolean }
  | { app: 'driver'; tokens: TokenPair; user: DriverUserView };

const source = (app: PhoneApp): 'customer_app' | 'driver_app' =>
  app === 'customer' ? 'customer_app' : 'driver_app';
const lockKey = (app: PhoneApp, phone: string) => `code:${app}:${phone}`;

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
  ) {}

  async requestCode(
    app: PhoneApp,
    phone: string,
    socialTicket: string | undefined,
    client: ClientInfo,
  ): Promise<{ resendAfterSec: number }> {
    if (socialTicket) throw apiError(400, 'SOCIAL_FAILED');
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

  async verifyCode(
    app: PhoneApp,
    phone: string,
    code: string,
    socialTicket: string | undefined,
    client: ClientInfo,
  ): Promise<VerifyResult> {
    if (socialTicket) throw apiError(400, 'SOCIAL_FAILED');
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

    return this.signIn(app, phone, client);
  }

  private async signIn(app: PhoneApp, phone: string, client: ClientInfo): Promise<VerifyResult> {
    const run = () =>
      this.prisma.$transaction(async (tx) => {
        const now = new Date();
        const user =
          (await tx.user.findUnique({ where: { phone } })) ??
          (await tx.user.create({ data: { phone, phoneVerifiedAt: now } }));
        if (!user.phoneVerifiedAt) {
          await tx.user.update({ where: { id: user.id }, data: { phoneVerifiedAt: now } });
        }
        const profile =
          app === 'customer'
            ? ((await tx.customerProfile.findUnique({ where: { userId: user.id } })) ??
              (await tx.customerProfile.create({ data: { userId: user.id } })))
            : ((await tx.driverProfile.findUnique({ where: { userId: user.id } })) ??
              (await tx.driverProfile.create({ data: { userId: user.id } })));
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
              isNew: !profile.fullName,
            } as const)
          : ({
              app,
              tokens: pair,
              user: driverView(user.id, phone, profile as DriverProfile),
            } as const);
      });
    try {
      return await run();
    } catch (err) {
      // Two first sign-ins for the same new number at the same moment: the other one made
      // the account, so try once more and find it.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return run();
      throw err;
    }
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

function customerView(id: string, phone: string, p: CustomerProfile): CustomerUserView {
  return {
    id,
    phone,
    ...(p.fullName && { fullName: p.fullName }),
    ...(p.email && { email: p.email }),
    ...(p.bookingFor && { bookingFor: p.bookingFor }),
    ...(p.businessName && { businessName: p.businessName }),
  };
}

function driverView(id: string, phone: string, p: DriverProfile): DriverUserView {
  return {
    id,
    phone,
    ...(p.fullName && { fullName: p.fullName }),
    approval: p.approval,
    welcomed: p.welcomedAt !== null,
  };
}
