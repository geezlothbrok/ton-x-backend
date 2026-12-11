import { Injectable } from '@nestjs/common';
import { regionOf } from '../campaigns/campaign.rules.js';
import type { z } from 'zod';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { AppSettings, Staff } from '../generated/prisma/client.js';
import {
  DEFAULT_SETTINGS,
  regionId,
  regionsOf,
  settingsChanges,
  settingsProblem,
  valuesOf,
  type SettingsValues,
} from './settings.rules.js';
import type { SettingsBody, settingsView } from './settings.views.js';

/**
 * How long a copy of the settings is used before reading them again. Every copy of the API
 * sees a save within this time; the copy that saved sees it at once.
 */
export const SETTINGS_TTL_MS = 5_000;

export type CurrentSettings = SettingsValues & {
  updatedAt: Date;
  updatedByName: string | null;
};

const pick = (r: AppSettings): CurrentSettings => ({
  regionsOff: r.regionsOff,
  firstSearchKm: r.firstSearchKm,
  acceptSeconds: r.acceptSeconds,
  widestSearchKm: r.widestSearchKm,
  feesDueDay: r.feesDueDay,
  maxDiscountP: r.maxDiscountP,
  supportPhone: r.supportPhone,
  completedTargetPct: r.completedTargetPct,
  pickupTargetMin: r.pickupTargetMin,
  secondAdminOverP: r.secondAdminOverP,
  updatedAt: r.updatedAt,
  updatedByName: r.updatedByName,
});

/**
 * The owner's settings (ASettings, D-037). Dispatch, staff discounts, money changes, driver
 * fees, the admin targets and the apps' public config read
 * them through `current()`, which keeps a copy for a few seconds so it costs nothing per
 * request. Every save is in the audit log with the values before and after.
 */
@Injectable()
export class SettingsService {
  private cached: { at: number; value: Promise<CurrentSettings> } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** The settings now (at most SETTINGS_TTL_MS old). */
  current(): Promise<CurrentSettings> {
    if (this.cached && Date.now() - this.cached.at < SETTINGS_TTL_MS) return this.cached.value;
    const value = this.read();
    this.cached = { at: Date.now(), value };
    // A failed read is not kept: the next caller tries again.
    value.catch(() => {
      if (this.cached?.value === value) this.cached = null;
    });
    return value;
  }

  /**
   * The region of a pickup when staff turned that region off (customers there cannot book,
   * as the Settings page says), or null when it is open. Region = nearest regional capital.
   */
  async closedRegionAt(lat: number, lng: number): Promise<string | null> {
    const { regionsOff } = await this.current();
    if (regionsOff.length === 0) return null;
    const name = regionOf(lat, lng);
    return regionsOff.includes(regionId(name)) ? name : null;
  }

  /** Forget the copy (tests that change the row directly). */
  forget() {
    this.cached = null;
  }

  private async read(): Promise<CurrentSettings> {
    const row = await this.prisma.appSettings.findUnique({ where: { id: 1 } });
    // The migration makes the row; this covers a database where someone removed it.
    return row ? pick(row) : { ...DEFAULT_SETTINGS, updatedAt: new Date(0), updatedByName: null };
  }

  async view(): Promise<z.infer<typeof settingsView>> {
    return viewOf(await this.read());
  }

  async save(
    staff: Staff,
    body: SettingsBody,
    client: ClientInfo,
  ): Promise<z.infer<typeof settingsView>> {
    const problem = settingsProblem(body);
    if (problem) throw apiError(422, problem.code, problem.field ? { field: problem.field } : {});
    const next = valuesOf(body);
    const saved = await this.prisma.$transaction(async (tx) => {
      await tx.appSettings.upsert({
        where: { id: 1 },
        create: { id: 1, ...DEFAULT_SETTINGS, updatedAt: new Date(0) },
        update: {},
      });
      // One save at a time; the row's time says whether someone saved since the page loaded.
      await tx.$queryRaw`SELECT id FROM app_settings WHERE id = 1 FOR UPDATE`;
      const before = pick(await tx.appSettings.findUniqueOrThrow({ where: { id: 1 } }));
      if (Date.parse(body.basedOn) !== before.updatedAt.getTime())
        throw apiError(409, 'CHANGED_SINCE', { by: before.updatedByName ?? 'TON X' });
      const changes = settingsChanges(before, next);
      // Nothing changed: nothing to save or record.
      if (!changes.length) return before;
      const row = await tx.appSettings.update({
        where: { id: 1 },
        data: {
          ...next,
          updatedAt: new Date(),
          updatedById: staff.id,
          updatedByName: staff.fullName,
        },
      });
      await this.audit.write(
        {
          actor: staffActor(staff),
          action: 'settings.changed',
          category: 'administration',
          resource: { type: 'settings', id: 'settings', name: 'Settings' },
          outcome: 'success',
          source: 'admin_dashboard',
          changes,
          client,
        },
        tx,
      );
      return pick(row);
    });
    this.cached = { at: Date.now(), value: Promise.resolve(saved) };
    return viewOf(saved);
  }
}

function viewOf(s: CurrentSettings): z.infer<typeof settingsView> {
  return {
    regions: regionsOf(s.regionsOff),
    firstSearchKm: s.firstSearchKm,
    acceptSeconds: s.acceptSeconds,
    widestSearchKm: s.widestSearchKm,
    feesDueDay: s.feesDueDay,
    maxDiscount: Math.round(s.maxDiscountP / 100),
    supportPhone: s.supportPhone,
    completedTargetPct: s.completedTargetPct,
    pickupTargetMin: s.pickupTargetMin,
    secondAdminOver: Math.round(s.secondAdminOverP / 100),
    updatedAt: s.updatedAt.toISOString(),
    ...(s.updatedByName && { updatedBy: s.updatedByName }),
  };
}
