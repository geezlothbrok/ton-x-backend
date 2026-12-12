import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import { AuditService } from '../audit/audit.service.js';
import { base32, matchTotp, newTotpSecret, otpauthUri } from '../auth/totp.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import type { Env } from '../config/env.js';
import { CryptoService } from '../crypto/crypto.service.js';
import { PrismaService } from '../database/prisma.service.js';
import { EmailOutbox } from '../email/email-outbox.js';
import type { Prisma, Staff } from '../generated/prisma/client.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import { REDIS } from '../redis/redis.module.js';
import { staffActor } from './actor.js';
import { StaffAuthService, viewOf, type AdminUserView } from './staff-auth.service.js';

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const RESET_TTL_MS = 60 * 60 * 1000;
const ENROL_TTL_SEC = 15 * 60;
const MAX_CODE_TRIES = 5;

interface Enrolment {
  staffId: string;
  tokenId: string;
  wrong: number;
}

/**
 * Getting staff into the dashboard: accepting an emailed invite (set a password, then add the
 * authenticator app and confirm one code, which signs them in) and resetting a forgotten
 * password. Links carry a one-time token after `#`, so it never reaches server logs.
 */
@Injectable()
export class StaffOnboardingService {
  private readonly adminUrl: string;

  constructor(
    config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly limits: RateLimitService,
    private readonly email: EmailOutbox,
    private readonly audit: AuditService,
    private readonly auth: StaffAuthService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {
    this.adminUrl = config.get('ADMIN_APP_URL', { infer: true }).replace(/\/$/, '');
  }

  /** Sends the outbox now (after an invite committed). */
  kickEmail() {
    this.email.kick();
  }

  /**
   * Makes an invite link for a new staff member and puts the email in the outbox, in the
   * invite's transaction (D-100). The caller kicks the outbox after the commit.
   */
  async sendInvite(
    staff: Staff,
    invitedBy: Staff,
    db: Pick<Prisma.TransactionClient, 'staffToken' | 'emailOutbox' | 'customerProfile'>,
  ): Promise<void> {
    const token = this.crypto.token();
    await db.staffToken.create({
      data: {
        staffId: staff.id,
        purpose: 'invite',
        tokenHash: this.crypto.hash('staff-token', token),
        expiresAt: new Date(Date.now() + INVITE_TTL_MS),
      },
    });
    await this.email.staff(db, {
      kind: 'staff_invite',
      to: staff.email,
      subject: `${invitedBy.fullName} invited you to TON X`,
      text: [
        `Hello ${staff.fullName},`,
        '',
        `${invitedBy.fullName} invited you to the TON X admin dashboard.`,
        `Accept within 7 days: ${this.adminUrl}/invite#token=${token}`,
        '',
        'You will choose a password and add TON X to an authenticator app.',
        'If you did not expect this, ignore this email.',
      ].join('\n'),
    });
  }

  private async validToken(token: string, purpose: 'invite' | 'password_reset') {
    const row = await this.prisma.staffToken.findUnique({
      where: { tokenHash: this.crypto.hash('staff-token', token) },
      include: { staff: true },
    });
    const wanted = purpose === 'invite' ? 'invited' : 'active';
    if (
      !row ||
      row.purpose !== purpose ||
      row.usedAt ||
      row.expiresAt <= new Date() ||
      row.staff.status !== wanted
    ) {
      throw apiError(410, purpose === 'invite' ? 'INVITE_EXPIRED' : 'RESET_EXPIRED');
    }
    return row;
  }

  /** Who the invite is for, to greet them on the accept page. */
  async checkInvite(token: string, client: ClientInfo) {
    await this.limitIp(client);
    const row = await this.validToken(token, 'invite');
    return { fullName: row.staff.fullName, email: row.staff.email };
  }

  /** Step 1: choose a password. Returns the authenticator link and a ticket for step 2. */
  async acceptInvite(token: string, password: string, client: ClientInfo) {
    await this.limitIp(client);
    const row = await this.validToken(token, 'invite');
    refuseWeak(password, row.staff.email);
    const secret = newTotpSecret();
    await this.prisma.staff.update({
      where: { id: row.staffId },
      data: {
        passwordHash: await StaffAuthService.hashPassword(password),
        totpSecret: this.crypto.encrypt(secret),
        totpEnabledAt: null,
      },
    });
    const ticket = this.crypto.token();
    const value: Enrolment = { staffId: row.staffId, tokenId: row.id, wrong: 0 };
    await this.redis.set(this.enrolKey(ticket), JSON.stringify(value), 'EX', ENROL_TTL_SEC);
    return { ticket, otpauthUri: otpauthUri(secret, row.staff.email), key: base32(secret) };
  }

  /** Step 2: confirm one code from the authenticator app. Activates and signs in. */
  async confirmInvite(
    ticket: string,
    code: string,
    client: ClientInfo,
  ): Promise<{ user: AdminUserView; cookieToken: string; expiresAt: Date }> {
    const key = this.enrolKey(ticket);
    const raw = await this.redis.get(key);
    if (!raw) throw apiError(401, 'TICKET_EXPIRED');
    const e = JSON.parse(raw) as Enrolment;
    const staff = await this.prisma.staff.findUnique({ where: { id: e.staffId } });
    if (!staff || staff.status !== 'invited' || !staff.totpSecret) {
      await this.redis.del(key);
      throw apiError(401, 'TICKET_EXPIRED');
    }
    const step = matchTotp(this.crypto.decrypt(staff.totpSecret), code);
    if (step === null || !(await this.auth.claimTotpStep(staff.id, step))) {
      e.wrong += 1;
      if (e.wrong >= MAX_CODE_TRIES) {
        await this.redis.del(key);
        throw apiError(401, 'TICKET_EXPIRED');
      }
      await this.redis.set(key, JSON.stringify(e), 'KEEPTTL', 'XX');
      throw apiError(401, 'WRONG_CODE');
    }
    if ((await this.redis.del(key)) !== 1) throw apiError(401, 'TICKET_EXPIRED');

    return this.prisma.$transaction(async (tx) => {
      const used = await tx.staffToken.updateMany({
        where: { id: e.tokenId, usedAt: null },
        data: { usedAt: new Date() },
      });
      if (used.count === 0) throw apiError(401, 'TICKET_EXPIRED');
      const active = await tx.staff.update({
        where: { id: staff.id },
        data: { status: 'active', totpEnabledAt: new Date() },
      });
      const opened = await this.auth.openSession(tx, active, client, 'staff.invite_accepted');
      return { user: viewOf(active), ...opened };
    });
  }

  /** "Forgot password": always the same answer; emails a 1-hour link to active staff only. */
  async forgot(emailRaw: string, client: ClientInfo): Promise<{ ok: true }> {
    await this.limitIp(client);
    const email = emailRaw.trim().toLowerCase();
    const perEmail = await this.limits.hit(
      `staff-forgot:${this.crypto.hash('email', email)}`,
      3,
      3600,
    );
    const staff = await this.prisma.staff.findUnique({ where: { email } });
    if (!perEmail.allowed || !staff || staff.status !== 'active') return { ok: true };

    const token = this.crypto.token();
    await this.prisma.$transaction(async (tx) => {
      // Only the newest link works.
      await tx.staffToken.updateMany({
        where: { staffId: staff.id, purpose: 'password_reset', usedAt: null },
        data: { usedAt: new Date() },
      });
      await this.email.staff(tx, {
        kind: 'staff_reset',
        to: staff.email,
        subject: 'Reset your TON X password',
        text: [
          `Hello ${staff.fullName},`,
          '',
          `Choose a new password within 1 hour: ${this.adminUrl}/reset#token=${token}`,
          '',
          'You will still need your authenticator app to sign in.',
          'If you did not ask for this, ignore this email; your password stays the same.',
        ].join('\n'),
      });
      await tx.staffToken.create({
        data: {
          staffId: staff.id,
          purpose: 'password_reset',
          tokenHash: this.crypto.hash('staff-token', token),
          expiresAt: new Date(Date.now() + RESET_TTL_MS),
        },
      });
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'staff.password_reset_requested',
          category: 'security',
          resource: { type: 'staff', id: staff.id, name: staff.fullName },
          outcome: 'success',
          security: true,
          source: 'admin_dashboard',
          client,
          related: { staffId: staff.id },
        },
        tx,
      );
    });
    this.email.kick();
    return { ok: true };
  }

  /** Sets the new password, ends every session of that person, and unlocks the account. */
  async reset(token: string, password: string, client: ClientInfo): Promise<{ ok: true }> {
    await this.limitIp(client);
    const row = await this.validToken(token, 'password_reset');
    refuseWeak(password, row.staff.email);
    const passwordHash = await StaffAuthService.hashPassword(password);
    await this.prisma.$transaction(async (tx) => {
      const used = await tx.staffToken.updateMany({
        where: { id: row.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      if (used.count === 0) throw apiError(410, 'RESET_EXPIRED');
      await tx.staff.update({
        where: { id: row.staffId },
        data: { passwordHash, failedLogins: 0, lockedUntil: null },
      });
      await tx.session.updateMany({
        where: { staffId: row.staffId, revokedAt: null },
        data: { revokedAt: new Date(), revokeReason: 'password_reset' },
      });
      await this.audit.write(
        {
          actor: staffActor(row.staff),
          action: 'staff.password_reset',
          category: 'security',
          resource: { type: 'staff', id: row.staffId, name: row.staff.fullName },
          outcome: 'success',
          reason: 'New password set from an emailed link; all sessions ended',
          security: true,
          source: 'admin_dashboard',
          client,
          related: { staffId: row.staffId },
        },
        tx,
      );
    });
    await this.limits.clear(`staff:${this.crypto.hash('email', row.staff.email)}`);
    return { ok: true };
  }

  private async limitIp(client: ClientInfo) {
    const hit = await this.limits.hit(`staff-links:ip:${client.ip}`, 20, 15 * 60);
    if (!hit.allowed) throw apiError(429, 'RATE_LIMITED', { retryAfterSec: hit.retryAfterSec });
  }

  private enrolKey(ticket: string) {
    return `staff-enrol:${this.crypto.hash('staff-enrol', ticket)}`;
  }
}

/** At least 12 characters, and not built on the email address. */
function refuseWeak(password: string, email: string) {
  if (password.length < 12) throw apiError(422, 'PASSWORD_TOO_SHORT', { least: 12 });
  const local = email.split('@')[0].toLowerCase();
  if (local.length >= 4 && password.toLowerCase().includes(local)) {
    throw apiError(422, 'PASSWORD_HAS_EMAIL');
  }
}
