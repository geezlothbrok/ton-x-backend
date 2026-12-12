import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { customerActor, customerView, type CustomerUserView } from '../accounts/views.js';
import { AuditService, type AuditChange } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import type { BookingStop, CustomerPlace, CustomerProfile } from '../generated/prisma/client.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import type { CheckedPhoto } from '../storage/photo.js';
import { StorageService } from '../storage/storage.service.js';
import {
  POLICY_IDS,
  type CustomerSettings,
  type PlaceBody,
  type SaveProfileBody,
} from './customer-account.schemas.js';
import { isOneEach, recentPlaces } from './places.rules.js';
import { isUniqueClash, ReferralsService } from './referrals.service.js';

export const MAX_PLACES = 20;
/** Saving or removing places, per customer per hour. */
const PLACE_WRITES_PER_HOUR = 60;
/** Profile photos sent in an hour (D-107). */
const PHOTOS_PER_HOUR = 10;
/** Recent places come from this many of the customer's newest bookings. */
const RECENT_FROM_BOOKINGS = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const settingsOf = (p: CustomerProfile): CustomerSettings => ({
  tripAlerts: p.tripAlerts,
  textMessages: p.textMessages,
  offers: p.offers,
  general: p.general,
  sound: p.sound,
  vibration: p.vibration,
  emailReceipts: p.emailReceipts,
  language: p.language as CustomerSettings['language'],
  birthdayGreetings: p.birthdayGreetings,
  dateOfBirth: p.dateOfBirth ? p.dateOfBirth.toISOString().slice(0, 10) : null,
});

const placeOf = (p: CustomerPlace) => ({
  id: p.id,
  title: p.title,
  subtitle: p.subtitle,
  ...(p.area && { area: p.area }),
  coord: { lat: p.lat, lng: p.lng },
  kind: p.kind,
  ...(p.note && { note: p.note }),
});

const recentOf = (s: BookingStop) => ({
  id: s.id,
  title: s.title,
  subtitle: s.subtitle,
  ...(s.area && { area: s.area }),
  coord: { lat: s.lat, lng: s.lng },
  kind: 'recent' as const,
  ...(s.note && { note: s.note }),
});

const onOff = (v: boolean) => (v ? 'On' : 'Off');

/** The signed-in customer's own account. Every query is scoped to their user id. */
@Injectable()
export class CustomerAccountService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly limits: RateLimitService,
    private readonly referrals: ReferralsService,
    private readonly storage: StorageService,
  ) {}

  /** The customer as the app sees them, with a link to their photo when they have one. */
  private async view(userId: string, phone: string, profile: CustomerProfile) {
    const v = customerView(userId, phone, profile);
    return profile.photoKey ? { ...v, photoUrl: await this.storage.link(profile.photoKey) } : v;
  }

  /**
   * "Change photo" (CEditProfile, D-107): the photo drivers see when they come. Replaces the
   * last one; the old file is removed after the row points to the new one.
   */
  async setPhoto(userId: string, photo: CheckedPhoto, client: ClientInfo) {
    const { phone, profile: before } = await this.load(userId);
    const ext = photo.type === 'image/png' ? 'png' : 'jpg';
    const key = `customers/${userId}/photo/${randomUUID()}.${ext}`;
    await this.storage.put(key, photo.bytes, photo.type);
    let profile: CustomerProfile;
    try {
      profile = await this.savePhoto(userId, before, key, client);
    } catch (e) {
      await this.storage.removeQuietly([key]);
      throw e;
    }
    if (before.photoKey) await this.storage.removeQuietly([before.photoKey]);
    return this.view(userId, phone, profile);
  }

  /** "Remove photo": drivers see the initials again. */
  async removePhoto(userId: string, client: ClientInfo) {
    const { phone, profile: before } = await this.load(userId);
    if (!before.photoKey) return this.view(userId, phone, before);
    const profile = await this.savePhoto(userId, before, null, client);
    await this.storage.removeQuietly([before.photoKey]);
    return this.view(userId, phone, profile);
  }

  /** At most this many photo uploads an hour, per customer. */
  async beforePhoto(userId: string) {
    const hit = await this.limits.hit(`upload:customer-photo:${userId}`, PHOTOS_PER_HOUR, 3600);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_UPLOADS', { retryAfter: hit.retryAfterSec });
    await this.load(userId);
  }

  private savePhoto(
    userId: string,
    before: CustomerProfile,
    photoKey: string | null,
    client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const next = await tx.customerProfile.update({ where: { userId }, data: { photoKey } });
      await this.audit.write(
        {
          actor: customerActor(userId, before.fullName),
          action: 'customer.profile_changed',
          category: 'account',
          resource: { type: 'customer', id: userId, name: before.fullName ?? undefined },
          outcome: 'success',
          source: 'customer_app',
          changes: [
            {
              field: 'photo',
              label: 'Photo',
              before: before.photoKey ? 'A photo' : 'None',
              after: photoKey ? (before.photoKey ? 'A new photo' : 'A photo') : 'None',
              personal: true,
            },
          ],
          client,
          related: { customerId: userId },
        },
        tx,
      );
      return next;
    });
  }

  private async limitPlaceWrites(userId: string) {
    const hit = await this.limits.hit(`places-write:${userId}`, PLACE_WRITES_PER_HOUR, 3600);
    if (!hit.allowed)
      throw apiError(429, 'TOO_MANY_REQUESTS', { retryAfterSec: hit.retryAfterSec });
  }

  private async load(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { customer: true },
    });
    if (!user?.phone || !user.customer) throw apiError(401, 'NOT_SIGNED_IN');
    return { phone: user.phone, profile: user.customer };
  }

  async me(userId: string): Promise<CustomerUserView> {
    const { phone, profile } = await this.load(userId);
    return this.view(userId, phone, profile);
  }

  async saveProfile(userId: string, body: SaveProfileBody, client: ClientInfo) {
    const inviteCode = body.inviteCode?.trim() || undefined;
    if (inviteCode) await this.referrals.checkTries(userId);
    try {
      return await this.writeProfile(userId, body, inviteCode, client);
    } catch (e) {
      // The same code sent twice at once: the other request credited it; this one now
      // finds it (a retry) or is refused.
      if (inviteCode && isUniqueClash(e))
        return this.writeProfile(userId, body, inviteCode, client);
      throw e;
    }
  }

  private async writeProfile(
    userId: string,
    body: SaveProfileBody,
    inviteCode: string | undefined,
    client: ClientInfo,
  ) {
    const { phone, profile: before } = await this.load(userId);
    const data = {
      fullName: body.fullName,
      email: body.email === undefined ? before.email : body.email || null,
      bookingFor: body.bookingFor ?? before.bookingFor,
      businessName:
        (body.bookingFor ?? before.bookingFor) === 'business'
          ? (body.businessName ?? before.businessName)
          : null,
    };
    const changes: AuditChange[] = [
      ['fullName', 'Name', before.fullName, data.fullName, true],
      ['email', 'Email', before.email, data.email, true],
      ['bookingFor', 'Books for', before.bookingFor, data.bookingFor, false],
      ['businessName', 'Business name', before.businessName, data.businessName, false],
    ]
      .filter(([, , a, b]) => a !== b)
      .map(([field, label, a, b, personal]) => ({
        field: field as string,
        label: label as string,
        before: (a as string | null) ?? null,
        after: (b as string | null) ?? null,
        personal: personal as boolean,
      }));
    const profile = await this.prisma.$transaction(async (tx) => {
      const next = await tx.customerProfile.update({ where: { userId }, data });
      if (inviteCode) await this.referrals.attribute(tx, userId, data.fullName, inviteCode, client);
      if (changes.length) {
        await this.audit.write(
          {
            actor: customerActor(userId, data.fullName),
            action: 'customer.profile_changed',
            category: 'account',
            resource: { type: 'customer', id: userId, name: data.fullName },
            outcome: 'success',
            source: 'customer_app',
            changes,
            client,
            related: { customerId: userId },
          },
          tx,
        );
      }
      return next;
    });
    return this.view(userId, phone, profile);
  }

  async settings(userId: string): Promise<CustomerSettings> {
    return settingsOf((await this.load(userId)).profile);
  }

  async saveSettings(userId: string, patch: Partial<CustomerSettings>, client: ClientInfo) {
    const { profile: before } = await this.load(userId);
    const old = settingsOf(before);
    // Greetings need a date of birth; removing the date turns them off (D-062).
    const dob = patch.dateOfBirth === undefined ? old.dateOfBirth : patch.dateOfBirth;
    if (patch.birthdayGreetings && !dob) throw apiError(422, 'INVALID', { field: 'dateOfBirth' });
    if (patch.dateOfBirth === null && old.birthdayGreetings)
      patch = { ...patch, birthdayGreetings: false };
    const changes = (Object.keys(patch) as (keyof CustomerSettings)[])
      .filter((k) => patch[k] !== old[k])
      .map((k) =>
        k === 'dateOfBirth'
          ? // The date itself never goes in the audit log.
            {
              field: k,
              label: k,
              before: old.dateOfBirth ? 'Given' : 'Not given',
              after: patch.dateOfBirth ? 'Given' : 'Not given',
              personal: true,
            }
          : {
              field: k,
              label: k,
              before: typeof old[k] === 'boolean' ? onOff(old[k]) : String(old[k]),
              after: typeof patch[k] === 'boolean' ? onOff(patch[k]) : String(patch[k]),
            },
      );
    const { dateOfBirth, ...rest } = patch;
    const data = {
      ...rest,
      ...(dateOfBirth !== undefined && { dateOfBirth: dateOfBirth ? new Date(dateOfBirth) : null }),
    };
    const profile = await this.prisma.$transaction(async (tx) => {
      const next = await tx.customerProfile.update({ where: { userId }, data });
      // Message and offer choices are consent, so changes are kept in the audit log.
      if (changes.length) {
        await this.audit.write(
          {
            actor: customerActor(userId, before.fullName),
            action: 'customer.settings_changed',
            category: 'account',
            resource: { type: 'customer', id: userId, name: before.fullName ?? undefined },
            outcome: 'success',
            source: 'customer_app',
            changes,
            client,
            related: { customerId: userId },
          },
          tx,
        );
      }
      return next;
    });
    return settingsOf(profile);
  }

  async places(userId: string) {
    await this.load(userId);
    const rows = await this.prisma.customerPlace.findMany({
      where: { customerId: userId },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(placeOf);
  }

  /** CRoute "Saved and recent": places from the customer's newest trips, not already saved. */
  async recentPlaces(userId: string) {
    const { profile } = await this.load(userId);
    const [bookings, saved] = await Promise.all([
      this.prisma.booking.findMany({
        // Trips from before a deleted customer account came back are not offered.
        where: { customerId: userId, createdAt: { gte: profile.createdAt } },
        orderBy: { createdAt: 'desc' },
        take: RECENT_FROM_BOOKINGS,
        // The drop-off first: the pickup is often a place the customer saved.
        select: { stops: { orderBy: { seq: 'desc' } } },
      }),
      this.prisma.customerPlace.findMany({
        where: { customerId: userId },
        select: { lat: true, lng: true },
      }),
    ]);
    return recentPlaces(
      bookings.flatMap((b) => b.stops),
      saved,
    ).map(recentOf);
  }

  /**
   * Saves a place. An id the customer owns changes that place. A home or work when one
   * exists replaces it (one of each). Anything else is a new place, up to 20.
   */
  async savePlace(userId: string, body: PlaceBody) {
    await this.load(userId);
    await this.limitPlaceWrites(userId);
    const data = {
      kind: body.kind,
      title: body.title,
      subtitle: body.subtitle,
      area: body.area ?? null,
      lat: body.coord.lat,
      lng: body.coord.lng,
      note: body.note ?? null,
    };
    const saved = await this.prisma.$transaction(async (tx) => {
      const own =
        body.id && UUID.test(body.id)
          ? await tx.customerPlace.findFirst({ where: { id: body.id, customerId: userId } })
          : null;
      const sameKind =
        !own && isOneEach(body.kind)
          ? await tx.customerPlace.findFirst({ where: { customerId: userId, kind: body.kind } })
          : null;
      const target = own ?? sameKind;
      if (target) return tx.customerPlace.update({ where: { id: target.id }, data });
      if ((await tx.customerPlace.count({ where: { customerId: userId } })) >= MAX_PLACES) {
        throw apiError(409, 'TOO_MANY_PLACES', { most: MAX_PLACES });
      }
      return tx.customerPlace.create({ data: { ...data, customerId: userId } });
    });
    return placeOf(saved);
  }

  async deletePlace(userId: string, id: string) {
    await this.limitPlaceWrites(userId);
    const gone = UUID.test(id)
      ? await this.prisma.customerPlace.deleteMany({ where: { id, customerId: userId } })
      : { count: 0 };
    if (gone.count === 0) throw apiError(404, 'NOT_FOUND');
    return { ok: true as const };
  }

  /** Records the policy versions agreed to at "Before you book" (D-021). */
  async agree(userId: string, documents: string[], client: ClientInfo) {
    const { profile } = await this.load(userId);
    const parsed = documents.map((d) => {
      const at = d.indexOf('@');
      return { policyId: d.slice(0, at), version: d.slice(at + 1) };
    });
    const unknown = parsed.find((p) => !(POLICY_IDS as readonly string[]).includes(p.policyId));
    if (unknown) throw apiError(422, 'UNKNOWN_POLICY', { policyId: unknown.policyId });
    await this.prisma.$transaction(async (tx) => {
      await tx.policyAcceptance.createMany({
        data: parsed.map((p) => ({ ...p, userId, app: 'customer' as const, ip: client.ip })),
        skipDuplicates: true,
      });
      await this.audit.write(
        {
          actor: customerActor(userId, profile.fullName),
          action: 'customer.policies_accepted',
          category: 'account',
          resource: { type: 'customer', id: userId, name: profile.fullName ?? undefined },
          outcome: 'success',
          source: 'customer_app',
          changes: parsed.map((p) => ({
            field: p.policyId,
            label: p.policyId,
            before: null,
            after: p.version,
          })),
          client,
          related: { customerId: userId },
        },
        tx,
      );
    });
    return { ok: true as const };
  }
}
