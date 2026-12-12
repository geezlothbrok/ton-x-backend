import { Injectable } from '@nestjs/common';
import { driverActor } from '../accounts/views.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { StorageService } from '../storage/storage.service.js';
import type { DriverProfile } from '../generated/prisma/client.js';
import type { DriverProfilePatch, DriverSettings } from './driver-account.schemas.js';

const settingsOf = (p: DriverProfile): DriverSettings => ({
  loudRing: p.loudRing,
  voiceDirections: p.voiceDirections,
  longTrips: p.longTrips,
  sound: p.sound,
  vibration: p.vibration,
  tripUpdates: p.tripUpdates,
  general: p.general,
  promotions: p.promotions,
  birthdayGreetings: p.birthdayGreetings,
  language: p.language as DriverSettings['language'],
});

const onOff = (v: unknown) => (typeof v === 'boolean' ? (v ? 'On' : 'Off') : String(v));

/** The signed-in driver's own account (DAccount, DEdit, DSettings, DSafety). */
@Injectable()
export class DriverAccountService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
  ) {}

  private async load(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { driver: { include: { vehicle: { include: { truckType: true } } } } },
    });
    if (!user?.phone || !user.driver) throw apiError(401, 'NOT_SIGNED_IN');
    return { phone: user.phone, profile: user.driver };
  }

  /** The driver's photo is the selfie staff checked against the Ghana Card (D-108). */
  private async photoOf(userId: string): Promise<string | undefined> {
    const selfie = await this.prisma.driverFile.findUnique({
      where: { driverId_kind: { driverId: userId, kind: 'selfie' } },
    });
    return selfie ? await this.storage.link(selfie.storageKey) : undefined;
  }

  private async view(phone: string, p: DriverProfile, truckName: string) {
    const photoUrl = await this.photoOf(p.userId);
    return {
      fullName: p.fullName ?? '',
      phone,
      city: p.city ?? '',
      emergency:
        p.emergencyName && p.emergencyPhone
          ? { name: p.emergencyName, phone: p.emergencyPhone }
          : null,
      rating: 0,
      truckName,
      ...(photoUrl && { photoUrl }),
    };
  }

  async profile(userId: string) {
    const { phone, profile } = await this.load(userId);
    return this.view(phone, profile, profile.vehicle?.truckType.name ?? '');
  }

  async saveProfile(userId: string, patch: DriverProfilePatch, client: ClientInfo) {
    const { phone, profile: before } = await this.load(userId);
    const data = {
      ...(patch.city !== undefined && { city: patch.city }),
      ...(patch.emergency !== undefined && {
        emergencyName: patch.emergency?.name ?? null,
        emergencyPhone: patch.emergency?.phone ?? null,
      }),
    };
    const profile = await this.prisma.$transaction(async (tx) => {
      const next = await tx.driverProfile.update({ where: { userId }, data });
      await this.audit.write(
        {
          actor: driverActor(userId, before.fullName),
          action: 'driver.profile_changed',
          category: 'account',
          resource: { type: 'driver', id: userId, name: before.fullName ?? undefined },
          outcome: 'success',
          source: 'driver_app',
          changes: [
            ...(patch.city !== undefined
              ? [{ field: 'city', label: 'City', before: before.city, after: patch.city }]
              : []),
            ...(patch.emergency !== undefined
              ? [
                  {
                    field: 'emergency',
                    label: 'Emergency contact',
                    before: before.emergencyName
                      ? `${before.emergencyName}, ${before.emergencyPhone}`
                      : null,
                    after: patch.emergency
                      ? `${patch.emergency.name}, ${patch.emergency.phone}`
                      : null,
                    personal: true,
                  },
                ]
              : []),
          ],
          client,
          related: { driverId: userId },
        },
        tx,
      );
      return next;
    });
    return this.view(phone, profile, before.vehicle?.truckType.name ?? '');
  }

  async settings(userId: string) {
    return settingsOf((await this.load(userId)).profile);
  }

  async saveSettings(userId: string, patch: Partial<DriverSettings>, client: ClientInfo) {
    const { profile: before } = await this.load(userId);
    const old = settingsOf(before);
    const changed = (Object.keys(patch) as (keyof DriverSettings)[]).filter(
      (k) => patch[k] !== old[k],
    );
    const profile = await this.prisma.$transaction(async (tx) => {
      const next = await tx.driverProfile.update({ where: { userId }, data: patch });
      if (changed.length) {
        await this.audit.write(
          {
            actor: driverActor(userId, before.fullName),
            action: 'driver.settings_changed',
            category: 'account',
            resource: { type: 'driver', id: userId, name: before.fullName ?? undefined },
            outcome: 'success',
            source: 'driver_app',
            changes: changed.map((k) => ({
              field: k,
              label: k,
              before: onOff(old[k]),
              after: onOff(patch[k]),
            })),
            client,
            related: { driverId: userId },
          },
          tx,
        );
      }
      return next;
    });
    return settingsOf(profile);
  }
}
