import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Staff } from '../generated/prisma/client.js';
import { promoGives, promoStatus } from '../promos/promos.service.js';
import type { GreetingBody, greetingView } from './campaigns.schemas.js';

type App = 'customer' | 'driver';

/** The greetings before staff change them (Spec §24 F examples), off until turned on. */
export const DEFAULT_GREETINGS: Record<App, { title: string; body: string }> = {
  customer: {
    title: 'Happy birthday!',
    body: 'TON X wishes you an amazing year ahead. Celebrate with us and enjoy your special day!',
  },
  driver: {
    title: 'Happy birthday!',
    body: 'Thank you for being part of the TON X driver community. We wish you a wonderful year ahead!',
  },
};

/**
 * Birthday greetings (ABirthdays; Spec §24 F, D-062). Only for people who gave their date of
 * birth and turned birthday greetings on in the app; the date itself is never shown to
 * staff here or to anyone else, only counts.
 */
@Injectable()
export class BirthdaysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(now = new Date()): Promise<z.infer<typeof greetingView>[]> {
    return Promise.all((['customer', 'driver'] as const).map((app) => this.view(app, now)));
  }

  async save(me: Staff, app: App, body: GreetingBody, client: ClientInfo) {
    let promoId: string | null = null;
    if (body.promoCode) {
      if (app === 'driver') throw apiError(422, 'PROMO_FOR_CUSTOMERS', { field: 'promoCode' });
      const p = await this.prisma.promo.findUnique({
        where: { code: body.promoCode.toUpperCase() },
      });
      if (!p) throw apiError(404, 'PROMO_UNKNOWN', { field: 'promoCode' });
      if ((await promoStatus(this.prisma, p)) !== 'live')
        throw apiError(409, 'PROMO_ENDED', { field: 'promoCode' });
      if (p.forCampaignId) throw apiError(409, 'PROMO_TAKEN', { field: 'promoCode' });
      promoId = p.id;
    }
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.birthdayGreeting.findUnique({
        where: { app },
        include: { promo: true },
      });
      const after = await tx.birthdayGreeting.upsert({
        where: { app },
        create: {
          app,
          enabled: body.enabled,
          title: body.title,
          body: body.body,
          promoId,
          updatedById: me.id,
        },
        update: {
          enabled: body.enabled,
          title: body.title,
          body: body.body,
          promoId,
          updatedById: me.id,
        },
        include: { promo: true },
      });
      // A birthday code works only for people greeted in the last 30 days.
      if (after.promoId)
        await tx.promo.update({ where: { id: after.promoId }, data: { forBirthdays: true } });
      if (before?.promoId && before.promoId !== after.promoId)
        await tx.promo.update({ where: { id: before.promoId }, data: { forBirthdays: false } });
      const was = before ?? { enabled: false, title: '', body: '', promo: null };
      const changes = [
        ['enabled', 'Greetings', was.enabled ? 'On' : 'Off', after.enabled ? 'On' : 'Off'],
        ['title', 'Title', was.title, after.title],
        ['body', 'Message', was.body, after.body],
        ['promo', 'Promo code', was.promo?.code ?? 'None', after.promo?.code ?? 'None'],
      ]
        .filter(([, , b, a]) => b !== a)
        .map(([field, label, b, a]) => ({ field: field, label: label, before: b, after: a }));
      await this.audit.write(
        {
          actor: staffActor(me),
          action: 'birthday.greeting_changed',
          category: 'administration',
          resource: {
            type: 'birthday_greeting',
            id: app,
            name: app === 'customer' ? 'Customer birthdays' : 'Driver birthdays',
          },
          outcome: 'success',
          source: 'admin_dashboard',
          changes,
          client,
          related: { staffId: me.id },
        },
        tx,
      );
    });
    return this.view(app);
  }

  private async view(app: App, now = new Date()): Promise<z.infer<typeof greetingView>> {
    const g = await this.prisma.birthdayGreeting.findUnique({
      where: { app },
      include: { promo: true, updatedBy: { select: { fullName: true } } },
    });
    const table = app === 'customer' ? 'customer_profiles' : 'driver_profiles';
    const approved = app === 'driver' ? `AND p.approval = 'approved'` : '';
    // Birthdays in the next 7 days, counted by day of the year (no dates leave the database).
    const [row] = await this.prisma.$queryRawUnsafe<{ opted: bigint; soon: bigint }[]>(
      `SELECT count(*) AS opted,
              count(*) FILTER (WHERE to_char(p.date_of_birth, 'MM-DD') = ANY($1)) AS soon
       FROM ${table} p JOIN users u ON u.id = p.user_id
       WHERE p.birthday_greetings AND p.date_of_birth IS NOT NULL AND u.deleted_at IS NULL ${approved}`,
      Array.from({ length: 7 }, (_, i) =>
        new Date(now.getTime() + i * 86_400_000).toISOString().slice(5, 10),
      ),
    );
    const sentThisYear = await this.prisma.notification.count({
      where: { app, kind: 'birthday', dedupeKey: `birthday:${now.getUTCFullYear()}` },
    });
    const text = g ?? DEFAULT_GREETINGS[app];
    return {
      app,
      enabled: g?.enabled ?? false,
      title: text.title,
      body: text.body,
      promo: g?.promo ? { code: g.promo.code, gives: promoGives(g.promo) } : null,
      optedIn: Number(row?.opted ?? 0),
      nextSevenDays: Number(row?.soon ?? 0),
      sentThisYear,
      updatedBy: g?.updatedBy?.fullName ?? null,
      updatedAt: g?.updatedAt.toISOString() ?? null,
    };
  }
}
