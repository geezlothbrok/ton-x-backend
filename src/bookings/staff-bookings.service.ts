import { regionOf } from '../campaigns/campaign.rules.js';
import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { staffActor } from '../admin-auth/actor.js';
import { AuditService } from '../audit/audit.service.js';
import { apiError } from '../common/api-error.js';
import type { ClientInfo } from '../common/client-info.js';
import { PrismaService } from '../database/prisma.service.js';
import { DispatchService } from '../dispatch/dispatch.service.js';
import { SEARCH_SECONDS } from '../dispatch/rules.js';
import { EligibilityService, journeyOf } from '../eligibility/eligibility.service.js';
import { Prisma, type Staff } from '../generated/prisma/client.js';
import { SAME_PLACE_KM, straightKm } from '../maps/geo.js';
import { PlacesProvider } from '../maps/places.js';
import { toCedis, toPesewas } from '../pricing/money.js';
import { QuotesService } from '../quotes/quotes.service.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import { SmsSender } from '../sms/sms.module.js';
import { BookingsService, DB_GOODS, DB_WEIGHT } from './bookings.service.js';
import {
  STAFF_LATER,
  type PickedPlace,
  type StaffBookingBody,
  type StaffQuoteBody,
} from './staff-bookings.schemas.js';
import { tripNumber } from './trip-number.js';
import { ukDate } from '../common/dates.js';

/** Bookings one staff member can make per hour (a phone desk, not a script). */
const BOOKINGS_PER_HOUR = 60;
/** Place searches per staff member per minute (the search runs as they type). */
const PLACES_PER_MIN = 120;
/** A pickup and drop-off closer than this are the same place. */

const coordOf = (p: { lat: number; lng: number }) => ({ latitude: p.lat, longitude: p.lng });
const hashOf = (body: StaffBookingBody) =>
  createHash('sha256').update(JSON.stringify(body)).digest('hex');

/** "Mon 14 Dec, 9:30 AM" in Ghana time (UTC). */
const whenWords = (d: Date) =>
  ukDate(d, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
  });

/** A later pickup staff may book: 1 hour to 7 days ahead, 6:00 to 20:00 on the half hour. */
function laterPickup(iso: string, now = Date.now()): Date | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  // A minute of slack: the form checks the hour against the clock of the person's computer.
  if (at.getTime() < now + (STAFF_LATER.leadMinutes - 1) * 60_000) return null;
  if (at.getTime() > now + STAFF_LATER.maxDays * 86_400_000) return null;
  const minutes = at.getUTCHours() * 60 + at.getUTCMinutes();
  if (at.getUTCSeconds() || at.getUTCMilliseconds() || minutes % 30) return null;
  if (minutes < STAFF_LATER.firstHour * 60 || minutes > STAFF_LATER.lastHour * 60) return null;
  return at;
}

/**
 * New booking for a caller (ANewBooking, D-040). Staff book for someone on the phone: the
 * caller's account is found or made from their phone number, the price is worked out
 * again from the saved prices and must match what was read to the caller, the journey is
 * checked (Spec §18), and the booking then follows the same path as an app booking:
 * nearby drivers get the offer, or staff give it to a driver themselves.
 */
@Injectable()
export class StaffBookingsService {
  private readonly logger = new Logger('StaffBookings');

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly quotes: QuotesService,
    private readonly eligibility: EligibilityService,
    private readonly limits: RateLimitService,
    private readonly dispatch: DispatchService,
    private readonly places: PlacesProvider,
    private readonly bookings: BookingsService,
    private readonly sms: SmsSender,
  ) {}

  async searchPlaces(staffId: string, q: string) {
    const hit = await this.limits.hit(`staff-places:${staffId}`, PLACES_PER_MIN, 60);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_SEARCHES', { retryAfter: hit.retryAfterSec });
    if (q.length < 2) return [];
    const found = await this.places.search(q);
    return found.map((p) => ({
      id: p.id,
      title: p.title,
      subtitle: p.subtitle,
      address: p.subtitle ? `${p.title}, ${p.subtitle}` : p.title,
      area: p.area ?? p.title,
      at: { lat: p.coord.latitude, lng: p.coord.longitude },
    }));
  }

  /** Truck types that can be booked now: shown and priced. */
  async trucks() {
    const types = await this.prisma.truckType.findMany({
      where: { hidden: false, price: { isNot: null } },
      orderBy: { sortOrder: 'asc' },
    });
    return types.map((t) => ({
      typeId: t.id,
      name: t.name,
      category: t.category,
      canCarry: t.canCarry,
      ...(t.art && { art: t.art }),
    }));
  }

  async quote(body: StaffQuoteBody) {
    if (straightKm(coordOf(body.pickup), coordOf(body.dropoff)) < SAME_PLACE_KM)
      throw apiError(422, 'SAME_PLACE');
    const price = await this.quotes.priceFor(
      [coordOf(body.pickup), coordOf(body.dropoff)],
      body.typeId,
      body.helpers,
    );
    if (!price) throw apiError(422, 'NO_TRUCK');
    const verdict = (
      await this.eligibility.forTypes(
        [body.typeId],
        journeyOf(price.distanceKm, price.durationMin, body.goods),
      )
    )[body.typeId];
    return {
      km: price.distanceKm,
      minutes: price.durationMin,
      baseFare: toCedis(price.baseP),
      perKm: toCedis(price.perKmP),
      distanceFare: toCedis(price.distanceP),
      helperEach: toCedis(price.helperEachP),
      helpersFare: toCedis(price.helpersP),
      total: toCedis(price.totalP),
      priceVersion: price.priceVersion,
      eligible: verdict?.eligible ?? false,
      ...(verdict?.reason && { reason: verdict.reason }),
      estimate: price.estimate,
    };
  }

  async create(staff: Staff, key: string, body: StaffBookingBody, client: ClientInfo) {
    const requestHash = hashOf(body);
    const again = await this.byKey(body.customerPhone, key, requestHash);
    if (again) return again;

    const hit = await this.limits.hit(`staff-booking:${staff.id}`, BOOKINGS_PER_HOUR, 3600);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_BOOKINGS', { retryAfter: hit.retryAfterSec });

    if (straightKm(coordOf(body.pickup.at), coordOf(body.dropoff.at)) < SAME_PLACE_KM)
      throw apiError(422, 'SAME_PLACE');
    const pickupAt = body.pickupAt ? laterPickup(body.pickupAt) : null;
    if (body.pickupAt && !pickupAt) throw apiError(422, 'INVALID', { field: 'pickupAt' });

    const price = await this.quotes.priceFor(
      [coordOf(body.pickup.at), coordOf(body.dropoff.at)],
      body.typeId,
      body.helpers,
    );
    const type = await this.prisma.truckType.findUnique({ where: { id: body.typeId } });
    if (!price || !type || type.hidden) throw apiError(422, 'NO_TRUCK');
    if (price.priceVersion !== body.priceVersion || toPesewas(body.total) !== price.totalP)
      throw apiError(409, 'PRICE_CHANGED', { total: toCedis(price.totalP) });

    // A load for now with "I will choose the driver" waits for staff; every other load
    // searches as an app booking does (a later one from 30 minutes before pickup).
    const searchNow = !pickupAt && body.findDriver === 'auto';
    try {
      const made = await this.prisma.$transaction(async (tx) => {
        const now = new Date();
        let user = await tx.user.findUnique({
          where: { phone: body.customerPhone },
          include: {
            customer: true,
            blocks: {
              where: {
                scope: 'customer',
                liftedAt: null,
                OR: [{ until: null }, { until: { gt: now } }],
              },
              take: 1,
            },
          },
        });
        const newAccount = !user;
        if (!user) {
          if (!body.customerName) throw apiError(422, 'INVALID', { field: 'customerName' });
          // The number is checked by code when the caller first signs in to the app.
          user = await tx.user.create({
            data: { phone: body.customerPhone },
            include: { customer: true, blocks: true },
          });
        }
        if (user.blocks.length) throw apiError(409, 'CUSTOMER_BLOCKED');
        // A driver calling in, or a customer who never gave a name, gets one now.
        const profile = user.customer
          ? user.customer.fullName || !body.customerName
            ? user.customer
            : await tx.customerProfile.update({
                where: { userId: user.id },
                data: { fullName: body.customerName },
              })
          : await tx.customerProfile.create({
              data: { userId: user.id, fullName: body.customerName ?? null },
            });

        const verdict = (
          await this.eligibility.forTypes(
            [type.id],
            journeyOf(price.distanceKm, price.durationMin, {
              kind: body.goods,
              weight: body.weight,
            }),
            tx,
          )
        )[type.id];
        if (!verdict?.eligible)
          throw apiError(409, 'NOT_ELIGIBLE', { reason: verdict?.reason ?? 'none' });

        const ends: { kind: 'pickup' | 'dropoff'; p: PickedPlace }[] = [
          { kind: 'pickup', p: body.pickup },
          { kind: 'dropoff', p: body.dropoff },
        ];
        const created = await tx.booking.create({
          data: {
            customerId: user.id,
            truckTypeId: type.id,
            pickupRegion: regionOf(body.pickup.at.lat, body.pickup.at.lng),
            pickupAt,
            goodsKind: DB_GOODS[body.goods],
            weight: DB_WEIGHT[body.weight],
            helpers: body.helpers,
            note: body.note ?? '',
            distanceM: price.distanceKm * 1000,
            durationS: price.durationMin * 60,
            estimate: price.estimate,
            baseFareP: price.baseP,
            distanceFareP: price.distanceP,
            helpersFareP: price.helpersP,
            subtotalP: price.totalP,
            totalP: price.totalP,
            feeBasisPoints: price.feeBasisPoints,
            idempotencyKey: key,
            requestHash,
            searchEndsAt: searchNow ? new Date(Date.now() + SEARCH_SECONDS * 1000) : null,
            stops: {
              create: ends.map(({ kind, p }, seq) => ({
                seq,
                kind,
                title: p.title,
                subtitle: p.subtitle,
                area: p.area,
                lat: p.at.lat,
                lng: p.at.lng,
              })),
            },
            events: {
              create: {
                kind: 'created',
                actorType: 'admin',
                actorId: staff.id,
                data: { forCaller: true, findDriver: body.findDriver },
              },
            },
          },
        });
        const id = tripNumber(created.number);
        await this.audit.write(
          {
            actor: staffActor(staff),
            action: 'booking.created',
            category: 'booking',
            resource: { type: 'booking', id: created.id, name: id },
            outcome: 'success',
            source: 'admin_dashboard',
            changes: [
              {
                field: 'customer',
                label: 'Customer',
                before: null,
                after: newAccount
                  ? `${profile.fullName ?? 'Caller'} (new account)`
                  : (profile.fullName ?? 'Customer'),
              },
              { field: 'truck', label: 'Truck', before: null, after: type.name },
              {
                field: 'total',
                label: 'Total',
                before: null,
                after: `GH₵ ${toCedis(price.totalP)}`,
              },
              ...(pickupAt
                ? [
                    {
                      field: 'pickupAt',
                      label: 'Pickup time',
                      before: null,
                      after: pickupAt.toISOString(),
                    },
                  ]
                : []),
            ],
            client,
            related: { bookingId: created.id, customerId: user.id },
          },
          tx,
        );
        return { booking: created, texts: profile.textMessages };
      });

      if (searchNow) await this.dispatch.kick(made.booking.id);
      const id = tripNumber(made.booking.number);
      if (made.texts) await this.tell(body, id, type.name, price.totalP, pickupAt);
      return this.bookings.adminOne(id);
    } catch (e) {
      // The same booking sent twice at once: the second insert hits a unique key.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const done = await this.byKey(body.customerPhone, key, requestHash);
        if (done) return done;
      }
      throw e;
    }
  }

  /** The caller's text with the trip (sent through the SMS provider, Phase 5). */
  private async tell(
    body: StaffBookingBody,
    id: string,
    truck: string,
    totalP: number,
    pickupAt: Date | null,
  ) {
    const when = pickupAt ? ` Pickup ${whenWords(pickupAt)}.` : '';
    // "GHS", not "GH₵": one character outside the SMS alphabet makes every part of the text
    // 70 characters instead of 160, so it would cost twice as much (D-059).
    const text =
      `TON X: trip ${id} is booked, ${body.pickup.area} to ${body.dropoff.area}, ${truck}, ` +
      `GHS ${toCedis(totalP)} cash to the driver.${when} Follow it in the TON X app with this number.`;
    try {
      await this.sms.send(body.customerPhone, text);
    } catch (e) {
      // The booking stands; the person booking has already told the caller the details.
      this.logger.warn(`Booking text for ${id} not sent: ${(e as Error).message}`);
    }
  }

  /** The booking already made with this key for this caller (a retry), or null. */
  private async byKey(phone: string, key: string, requestHash: string) {
    const user = await this.prisma.user.findUnique({ where: { phone }, select: { id: true } });
    if (!user) return null;
    const b = await this.prisma.booking.findUnique({
      where: { customerId_idempotencyKey: { customerId: user.id, idempotencyKey: key } },
    });
    if (!b) return null;
    if (b.requestHash !== requestHash) throw apiError(422, 'IDEMPOTENCY_KEY_REUSED');
    return this.bookings.adminOne(tripNumber(b.number));
  }
}
