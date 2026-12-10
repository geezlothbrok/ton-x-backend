import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { jwtVerify, SignJWT } from 'jose';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import type { Env } from '../config/env.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import {
  ACCESS_TTL_SEC,
  actorRole,
  REFRESH_RETRY_GRACE_MS,
  REFRESH_TTL_MS,
  type PhoneApp,
} from './auth.types.js';

const ISSUER = 'tonx-api';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

const sessionEnded = () => apiError(401, 'SESSION_ENDED');

/**
 * Tokens for the phone apps (D-041): a signed 15-minute access token, and a random 30-day
 * refresh token stored only as a hash. Every refresh replaces the refresh token. A used one
 * presented again means it was copied, so every session of that person is ended.
 */
@Injectable()
export class TokensService {
  private readonly key: Uint8Array;

  constructor(
    config: ConfigService<Env, true>,
    private readonly crypto: CryptoService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {
    this.key = new TextEncoder().encode(config.get('AUTH_ACCESS_SECRET', { infer: true }));
  }

  signAccess(userId: string, sessionId: string, app: PhoneApp): Promise<string> {
    return new SignJWT({ sid: sessionId })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setIssuer(ISSUER)
      .setAudience(app)
      .setIssuedAt()
      .setExpirationTime(`${ACCESS_TTL_SEC}s`)
      .sign(this.key);
  }

  /** The token's user and session, or null when it is invalid, expired or for another app. */
  async verifyAccess(
    token: string,
    apps: readonly PhoneApp[],
  ): Promise<{ userId: string; sessionId: string; app: PhoneApp; expiresAt: number } | null> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        issuer: ISSUER,
        audience: [...apps],
        algorithms: ['HS256'],
      });
      const app = [payload.aud].flat().find((a): a is PhoneApp => apps.includes(a as PhoneApp));
      if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string' || !app) return null;
      const expiresAt = (payload.exp ?? 0) * 1000;
      return { userId: payload.sub, sessionId: payload.sid, app, expiresAt };
    } catch {
      return null;
    }
  }

  /**
   * A valid access token whose session is still open, or null. The session is looked up
   * every time, so signing out, a copied refresh token or a block ends access at once, not
   * when the 15-minute token runs out. Used by every app route and the live channel.
   */
  async authenticate(token: string, apps: readonly PhoneApp[]) {
    const claims = token ? await this.verifyAccess(token, apps) : null;
    if (!claims) return null;
    const session = await this.prisma.session.findUnique({
      where: { id: claims.sessionId },
      select: { userId: true, app: true, revokedAt: true, expiresAt: true },
    });
    if (
      !session ||
      session.userId !== claims.userId ||
      session.app !== claims.app ||
      session.revokedAt ||
      session.expiresAt <= new Date()
    ) {
      return null;
    }
    return claims;
  }

  /** Opens a session for a signed-in device. Call inside the sign-in transaction. */
  async startSession(
    tx: Prisma.TransactionClient,
    userId: string,
    app: PhoneApp,
    client: ClientInfo,
  ): Promise<TokenPair & { sessionId: string }> {
    const expiresAt = new Date(Date.now() + REFRESH_TTL_MS);
    const session = await tx.session.create({
      data: { app, userId, device: client.device, ip: client.ip, expiresAt },
    });
    const refreshToken = this.crypto.token();
    await tx.refreshToken.create({
      data: {
        sessionId: session.id,
        tokenHash: this.crypto.hash('refresh', refreshToken),
        expiresAt,
      },
    });
    const accessToken = await this.signAccess(userId, session.id, app);
    return { sessionId: session.id, accessToken, refreshToken };
  }

  async refresh(refreshToken: string, client: ClientInfo): Promise<TokenPair> {
    const now = new Date();
    const found = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: this.crypto.hash('refresh', refreshToken) },
      include: { session: true },
    });
    const session = found?.session;
    if (!found || !session?.userId || session.app === 'admin') throw sessionEnded();
    const app = session.app;
    const userId = session.userId;

    if (session.revokedAt || session.expiresAt <= now) {
      if (found.usedAt) await this.reused(userId, app, session.id, client);
      throw sessionEnded();
    }

    if (found.usedAt) {
      // The phone may be trying again after losing the answer: replace the tokens it never
      // got, if they are still unused. Anything else is a copied token.
      const latest = await this.retriedWithinGrace(found, now);
      if (latest && (await this.rotate(latest, session.id, now, client))) {
        await this.audit.write({
          actor: { type: app, id: userId, role: actorRole(app), name: actorRole(app) },
          action: 'auth.refresh_retried',
          category: 'authentication',
          resource: { type: 'session', id: session.id },
          outcome: 'success',
          reason: `A sign-in token was sent again ${Math.round((now.getTime() - found.usedAt.getTime()) / 1000)} s after it was used, before its replacement was used`,
          source: app === 'customer' ? 'customer_app' : 'driver_app',
          client,
          related: app === 'customer' ? { customerId: userId } : { driverId: userId },
        });
        return this.pair(userId, session.id, app, latest.next);
      }
      await this.reused(userId, app, session.id, client);
      throw sessionEnded();
    }
    if (found.expiresAt <= now) throw sessionEnded();

    const swap = { id: found.id, next: this.crypto.token() };
    if (!(await this.rotate(swap, session.id, now, client))) {
      // Two refreshes with one token at the same moment: only one can win.
      await this.reused(userId, app, session.id, client);
      throw sessionEnded();
    }
    return this.pair(userId, session.id, app, swap.next);
  }

  private async pair(userId: string, sessionId: string, app: PhoneApp, refreshToken: string) {
    return { accessToken: await this.signAccess(userId, sessionId, app), refreshToken };
  }

  /**
   * For a used refresh token sent again: its replacement, if the token was used at most
   * REFRESH_RETRY_GRACE_MS ago and the replacement has not been used or expired. A phone
   * that lost the answer never got the replacement, so it cannot have used it.
   */
  private async retriedWithinGrace(
    found: { usedAt: Date | null; replacedById: string | null },
    now: Date,
  ): Promise<{ id: string; next: string } | null> {
    if (!found.usedAt || !found.replacedById) return null;
    if (now.getTime() - found.usedAt.getTime() > REFRESH_RETRY_GRACE_MS) return null;
    const replacement = await this.prisma.refreshToken.findUnique({
      where: { id: found.replacedById },
      select: { id: true, usedAt: true, expiresAt: true },
    });
    if (!replacement || replacement.usedAt || replacement.expiresAt <= now) return null;
    return { id: replacement.id, next: this.crypto.token() };
  }

  /** Marks one refresh token used and stores its replacement; false if it was already used. */
  private async rotate(
    swap: { id: string; next: string },
    sessionId: string,
    now: Date,
    client: ClientInfo,
  ): Promise<boolean> {
    const expiresAt = new Date(now.getTime() + REFRESH_TTL_MS);
    return this.prisma.$transaction(async (tx) => {
      // Only one request can use a refresh token, even when two arrive at the same moment.
      const claimed = await tx.refreshToken.updateMany({
        where: { id: swap.id, usedAt: null },
        data: { usedAt: now },
      });
      if (claimed.count === 0) return false;
      const created = await tx.refreshToken.create({
        data: { sessionId, tokenHash: this.crypto.hash('refresh', swap.next), expiresAt },
      });
      await tx.refreshToken.update({ where: { id: swap.id }, data: { replacedById: created.id } });
      await tx.session.update({
        where: { id: sessionId },
        data: { lastUsedAt: now, expiresAt, ip: client.ip, device: client.device },
      });
      return true;
    });
  }

  async signOut(auth: { userId: string; sessionId: string; app: PhoneApp }, client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      await tx.session.updateMany({
        where: { id: auth.sessionId, revokedAt: null },
        data: { revokedAt: new Date(), revokeReason: 'signed_out' },
      });
      await this.audit.write(
        {
          actor: {
            type: auth.app,
            id: auth.userId,
            role: actorRole(auth.app),
            name: actorRole(auth.app),
          },
          action: 'auth.signed_out',
          category: 'authentication',
          resource: { type: 'session', id: auth.sessionId },
          outcome: 'success',
          source: auth.app === 'customer' ? 'customer_app' : 'driver_app',
          client,
          related:
            auth.app === 'customer' ? { customerId: auth.userId } : { driverId: auth.userId },
        },
        tx,
      );
    });
  }

  /** A used refresh token came back: end every session of this person (D-041). */
  private async reused(userId: string, app: PhoneApp, sessionId: string, client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const ended = await tx.session.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date(), revokeReason: 'refresh_reused' },
      });
      await this.audit.write(
        {
          actor: { type: app, id: userId, role: actorRole(app), name: actorRole(app) },
          action: 'auth.refresh_reused',
          category: 'security',
          resource: { type: 'session', id: sessionId },
          outcome: 'denied',
          reason: `A used sign-in token was presented again; ${ended.count} session(s) ended`,
          security: true,
          source: app === 'customer' ? 'customer_app' : 'driver_app',
          client,
          related: app === 'customer' ? { customerId: userId } : { driverId: userId },
        },
        tx,
      );
    });
  }
}
