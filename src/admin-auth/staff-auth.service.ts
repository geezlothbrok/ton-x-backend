import { randomBytes } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import * as argon2 from 'argon2';
import type { Redis } from 'ioredis';
import { isPermission, type Permission } from '../access/permissions.js';
import { AuditService } from '../audit/audit.service.js';
import { staffActor } from './actor.js';
import { matchTotp } from '../auth/totp.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma, Session, Staff } from '../generated/prisma/client.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import { REDIS } from '../redis/redis.module.js';

export const STAFF_SESSION_MS = 12 * 60 * 60 * 1000;
export const STAFF_IDLE_MS = 30 * 60 * 1000;
const TICKET_TTL_SEC = 5 * 60;
const MAX_TRIES = 5;
const LOCK_MS = 15 * 60 * 1000;
const LOGINS_PER_IP = { limit: 30, windowSec: 15 * 60 };

/** What the dashboard is told about the signed-in person (AdminUser in the dashboard). */
export interface AdminUserView {
  id: string;
  fullName: string;
  email: string;
  role: Staff['role'];
  permissions: Permission[];
  totp: boolean;
}

export type StaffWithSession = { staff: Staff; session: Session };

interface Ticket {
  staffId: string;
  wrong: number;
}

const actorOf = staffActor;

/**
 * Staff sign-in (D-007): email and password (Argon2id), then a code from an authenticator
 * app, then an httpOnly cookie. 5 wrong passwords lock the email for 15 minutes, whether or
 * not the email belongs to staff, so the answers never reveal who works here.
 */
@Injectable()
export class StaffAuthService implements OnModuleInit {
  /** Checked when the email is unknown, so a wrong email takes as long as a wrong password. */
  private dummyHash = '';

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly limits: RateLimitService,
    private readonly audit: AuditService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async onModuleInit() {
    this.dummyHash = await argon2.hash(randomBytes(32), { type: argon2.argon2id });
  }

  static hashPassword(password: string): Promise<string> {
    return argon2.hash(password, { type: argon2.argon2id });
  }

  async login(emailRaw: string, password: string, client: ClientInfo): Promise<{ ticket: string }> {
    const ipHit = await this.limits.hit(
      `staff-login:ip:${client.ip}`,
      LOGINS_PER_IP.limit,
      LOGINS_PER_IP.windowSec,
    );
    if (!ipHit.allowed) throw apiError(429, 'RATE_LIMITED', { retryAfterSec: ipHit.retryAfterSec });

    const email = emailRaw.trim().toLowerCase();
    const lockKey = `staff:${this.crypto.hash('email', email)}`;
    const staff = await this.prisma.staff.findUnique({ where: { email } });

    if (await this.limits.lockedUntil(lockKey)) {
      await this.failed(staff, email, 'locked', client);
      throw apiError(429, 'LOCKED');
    }

    const ok = await argon2.verify(staff?.passwordHash ?? this.dummyHash, password);
    if (!staff || !ok || staff.status !== 'active') {
      const hit = await this.limits.hit(`${lockKey}:wrong`, MAX_TRIES - 1, LOCK_MS / 1000);
      if (!hit.allowed) {
        const until = await this.limits.lock(lockKey, LOCK_MS);
        await this.limits.clear(`${lockKey}:wrong`);
        if (staff) {
          await this.prisma.staff.update({
            where: { id: staff.id },
            data: { lockedUntil: until, failedLogins: { increment: 1 } },
          });
        }
        await this.failed(staff, email, 'locked_now', client);
        throw apiError(429, 'LOCKED');
      }
      if (staff) {
        await this.prisma.staff.update({
          where: { id: staff.id },
          data: { failedLogins: { increment: 1 } },
        });
      }
      await this.failed(staff, email, 'wrong_password', client);
      throw apiError(401, 'WRONG_LOGIN');
    }

    await this.limits.clear(`${lockKey}:wrong`);
    const ticket = this.crypto.token();
    const value: Ticket = { staffId: staff.id, wrong: 0 };
    await this.redis.set(this.ticketKey(ticket), JSON.stringify(value), 'EX', TICKET_TTL_SEC);
    return { ticket };
  }

  async verifyCode(
    ticket: string,
    code: string,
    client: ClientInfo,
  ): Promise<{ user: AdminUserView; cookieToken: string; expiresAt: Date }> {
    const key = this.ticketKey(ticket);
    const raw = await this.redis.get(key);
    if (!raw) throw apiError(401, 'TICKET_EXPIRED');
    const t = JSON.parse(raw) as Ticket;
    const staff = await this.prisma.staff.findUnique({ where: { id: t.staffId } });
    if (!staff || staff.status !== 'active' || !staff.totpSecret) {
      await this.redis.del(key);
      throw apiError(401, 'TICKET_EXPIRED');
    }

    const step = matchTotp(this.crypto.decrypt(staff.totpSecret), code);
    const lastKey = `totp-last:${staff.id}`;
    const last = Number((await this.redis.get(lastKey)) ?? -1);
    if (step === null || step <= last) {
      t.wrong += 1;
      await this.failed(staff, staff.email, 'wrong_code', client);
      if (t.wrong >= MAX_TRIES) {
        await this.redis.del(key);
        throw apiError(401, 'TICKET_EXPIRED');
      }
      await this.redis.set(key, JSON.stringify(t), 'KEEPTTL', 'XX');
      throw apiError(401, 'WRONG_CODE');
    }
    // A ticket signs in once, even if the right code is sent twice at the same moment.
    if ((await this.redis.del(key)) !== 1) throw apiError(401, 'TICKET_EXPIRED');
    await this.redis.set(lastKey, String(step), 'EX', 120);

    const opened = await this.prisma.$transaction(async (tx) => {
      await tx.staff.update({
        where: { id: staff.id },
        data: { failedLogins: 0, lockedUntil: null },
      });
      return this.openSession(tx, staff, client, 'staff.signed_in');
    });
    return { user: viewOf(staff), ...opened };
  }

  /** Opens a staff session (cookie token stored as a hash) and records it. */
  async openSession(
    tx: Prisma.TransactionClient,
    staff: Staff,
    client: ClientInfo,
    action: 'staff.signed_in' | 'staff.invite_accepted',
  ): Promise<{ cookieToken: string; expiresAt: Date }> {
    const cookieToken = this.crypto.token();
    const expiresAt = new Date(Date.now() + STAFF_SESSION_MS);
    const session = await tx.session.create({
      data: {
        app: 'admin',
        staffId: staff.id,
        tokenHash: this.crypto.hash('staff-session', cookieToken),
        device: client.device,
        ip: client.ip,
        expiresAt,
      },
    });
    await tx.staff.update({ where: { id: staff.id }, data: { lastSeenAt: new Date() } });
    await this.audit.write(
      {
        actor: actorOf(staff),
        action,
        category: 'authentication',
        resource: { type: 'session', id: session.id },
        outcome: 'success',
        source: 'admin_dashboard',
        client,
        related: { staffId: staff.id },
      },
      tx,
    );
    return { cookieToken, expiresAt };
  }

  /** Refuses a code from an authenticator app that was already used (replay). */
  async claimTotpStep(staffId: string, step: number): Promise<boolean> {
    const key = `totp-last:${staffId}`;
    const last = Number((await this.redis.get(key)) ?? -1);
    if (step <= last) return false;
    await this.redis.set(key, String(step), 'EX', 120);
    return true;
  }

  /** The person behind a session cookie, or null. Ends idle and expired sessions. */
  async authenticate(cookieToken: string): Promise<StaffWithSession | null> {
    const session = await this.prisma.session.findUnique({
      where: { tokenHash: this.crypto.hash('staff-session', cookieToken) },
      include: { staff: true },
    });
    const staff = session?.staff;
    const now = Date.now();
    if (!session || !staff || session.app !== 'admin' || session.revokedAt) return null;
    const idle = now - session.lastUsedAt.getTime() > STAFF_IDLE_MS;
    if (session.expiresAt.getTime() <= now || idle || staff.status !== 'active') {
      await this.prisma.session.updateMany({
        where: { id: session.id, revokedAt: null },
        data: {
          revokedAt: new Date(),
          revokeReason: staff.status !== 'active' ? 'staff_off' : idle ? 'idle' : 'expired',
        },
      });
      return null;
    }
    // Note activity at most once a minute.
    if (now - session.lastUsedAt.getTime() > 60_000) {
      await this.prisma.$transaction([
        this.prisma.session.update({ where: { id: session.id }, data: { lastUsedAt: new Date() } }),
        this.prisma.staff.update({ where: { id: staff.id }, data: { lastSeenAt: new Date() } }),
      ]);
    }
    const { staff: _s, ...rest } = session;
    return { staff, session: rest };
  }

  /**
   * Whether a staff session is still usable, without noting activity: for long-lived
   * connections (the live channel), so an open tab does not keep an idle session alive.
   */
  async stillActive(sessionId: string): Promise<boolean> {
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: {
        revokedAt: true,
        expiresAt: true,
        lastUsedAt: true,
        staff: { select: { status: true } },
      },
    });
    const now = Date.now();
    return Boolean(
      session &&
      !session.revokedAt &&
      session.staff?.status === 'active' &&
      session.expiresAt.getTime() > now &&
      now - session.lastUsedAt.getTime() <= STAFF_IDLE_MS,
    );
  }

  me(staff: Staff): AdminUserView {
    return viewOf(staff);
  }

  async rename(staff: Staff, fullName: string, client: ClientInfo): Promise<AdminUserView> {
    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.staff.update({ where: { id: staff.id }, data: { fullName } });
      await this.audit.write(
        {
          actor: actorOf(staff),
          action: 'staff.profile_changed',
          category: 'account',
          resource: { type: 'staff', id: staff.id, name: fullName },
          outcome: 'success',
          source: 'admin_dashboard',
          changes: [{ field: 'fullName', label: 'Name', before: staff.fullName, after: fullName }],
          client,
          related: { staffId: staff.id },
        },
        tx,
      );
      return next;
    });
    return viewOf(updated);
  }

  async logout({ staff, session }: StaffWithSession, client: ClientInfo): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.session.updateMany({
        where: { id: session.id, revokedAt: null },
        data: { revokedAt: new Date(), revokeReason: 'signed_out' },
      });
      await this.audit.write(
        {
          actor: actorOf(staff),
          action: 'staff.signed_out',
          category: 'authentication',
          resource: { type: 'session', id: session.id },
          outcome: 'success',
          source: 'admin_dashboard',
          client,
          related: { staffId: staff.id },
        },
        tx,
      );
    });
  }

  private ticketKey(ticket: string) {
    return `staff-ticket:${this.crypto.hash('staff-ticket', ticket)}`;
  }

  /**
   * A failed or refused sign-in, as a security record. The typed email is kept only in
   * "What changed" (personal, hidden without audit.view_sensitive), never in the summary.
   */
  private async failed(
    staff: Staff | null,
    email: string,
    why: 'wrong_password' | 'wrong_code' | 'locked' | 'locked_now',
    client: ClientInfo,
  ) {
    await this.audit.write({
      actor: staff ? actorOf(staff) : { type: 'admin', role: 'Unknown', name: 'Unknown' },
      action: why === 'locked_now' ? 'staff.locked' : 'staff.sign_in_failed',
      category: 'security',
      resource: { type: 'staff', id: staff?.id ?? 'unknown' },
      outcome: why === 'locked' || why === 'locked_now' ? 'denied' : 'failure',
      reason: {
        wrong_password: 'Wrong email or password',
        wrong_code: 'Wrong authenticator code',
        locked: 'Signed in while locked',
        locked_now: `${MAX_TRIES} wrong passwords; locked for 15 minutes`,
      }[why],
      security: true,
      source: 'admin_dashboard',
      changes: [{ field: 'email', label: 'Email typed', after: email, personal: true }],
      client,
      related: staff ? { staffId: staff.id } : undefined,
    });
  }
}

export function viewOf(s: Staff): AdminUserView {
  return {
    id: s.id,
    fullName: s.fullName,
    email: s.email,
    role: s.role,
    permissions: s.permissions.filter(isPermission),
    totp: s.totpEnabledAt !== null,
  };
}
