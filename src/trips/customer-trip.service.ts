import { Injectable, Logger } from '@nestjs/common';
import { numberOf, tripNumber } from '../bookings/trip-number.js';
import { apiError } from '../common/api-error.js';
import { blockedBetween } from '../complaints/blocked.js';
import { PrismaService } from '../database/prisma.service.js';
import { DispatchService, WITH_DRIVER } from '../dispatch/dispatch.service.js';
import type { Booking, BookingStatus } from '../generated/prisma/client.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import { chatMessage, FRESH_FOR_S } from '../notifications/notification.rules.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { freshUntil, tripPeople } from '../notifications/trip-people.js';
import { SmsSender } from '../sms/sms.module.js';
import type { ClientInfo } from '../common/client-info.js';
import { TrackingService } from '../tracking/tracking.service.js';
import { heldHistory, reviewStateOf } from './loading.js';
import { starsOf } from './trip-steps.service.js';
import type { CustomerRatingBody, ShareBody } from './trip.schemas.js';

/** Chat is open while a driver has the load, up to delivery. */
const CHAT_OPEN: BookingStatus[] = [...WITH_DRIVER];
/** Messages per person per minute. */
const MESSAGES_PER_MINUTE = 20;
/** The newest messages a chat shows. */
const CHAT_LIMIT = 200;

const firstName = (full?: string | null) => (full ?? '').trim().split(/\s+/)[0] || '';

/**
 * The customer's side of the trip (D-053): "Loading is done", someone else receives the
 * goods, "I have paid", the rating, and the chat with the driver (both sides).
 */
@Injectable()
export class CustomerTripService {
  private readonly logger = new Logger('Trips');

  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatch: DispatchService,
    private readonly limits: RateLimitService,
    private readonly sms: SmsSender,
    private readonly notifications: NotificationsService,
    private readonly tracking: TrackingService,
  ) {}

  /** The customer's own trip (404 for anyone else's). */
  private async own(userId: string, id: string) {
    const b = await this.prisma.booking.findFirst({
      where: { number: numberOf(id), customerId: userId },
    });
    if (!b) throw apiError(404, 'NOT_FOUND');
    return b;
  }

  /** CArrived "Loading is done": waiting stops counting. Safe to send twice. */
  async loadingDone(userId: string, id: string) {
    const b = await this.own(userId, id);
    if (b.status !== 'arrived_pickup') throw apiError(409, 'WRONG_STATE');
    const { count } = await this.prisma.booking.updateMany({
      where: { id: b.id, status: 'arrived_pickup', loadingDoneAt: null },
      data: { loadingDoneAt: new Date() },
    });
    if (count)
      await this.prisma.bookingEvent.create({
        data: { bookingId: b.id, kind: 'loading_done', actorType: 'customer', actorId: userId },
      });
  }

  /**
   * CShare: someone else receives the goods; they get a text with the truck, the driver and
   * the trip's tracking link (the same link the customer copies).
   */
  async share(userId: string, id: string, body: ShareBody, client: ClientInfo) {
    const b = await this.own(userId, id);
    if (!['accepted', 'arrived_pickup', 'in_transit', 'arrived_dropoff'].includes(b.status))
      throw apiError(409, 'WRONG_STATE');
    const hit = await this.limits.hit(`share:${b.id}`, 5, 3600);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_REQUESTS');
    const link = await this.prisma.$transaction(async (tx) => {
      await this.dispatch.lockBooking(tx, b.id);
      const held = await tx.booking.findUniqueOrThrow({ where: { id: b.id } });
      if (!['accepted', 'arrived_pickup', 'in_transit', 'arrived_dropoff'].includes(held.status))
        throw apiError(409, 'WRONG_STATE');
      await tx.booking.update({
        where: { id: b.id },
        data: { receiverName: body.name, receiverPhone: body.phone },
      });
      await tx.bookingEvent.create({
        data: { bookingId: b.id, kind: 'receiver_shared', actorType: 'customer', actorId: userId },
      });
      return this.tracking.ensure(tx, held, client);
    });
    await this.tellReceiver(b, body, link.url);
  }

  /** CDelivered "I have paid": kept beside the driver's "I have the cash". */
  async cashPaid(userId: string, id: string) {
    const b = await this.own(userId, id);
    // Also on a trip closed as not paid: support sees the customer says they paid.
    if (!['delivered', 'completed', 'disputed'].includes(b.status))
      throw apiError(409, 'WRONG_STATE');
    const { count } = await this.prisma.booking.updateMany({
      where: { id: b.id, customerPaidAt: null },
      data: { customerPaidAt: new Date() },
    });
    if (count)
      await this.prisma.bookingEvent.create({
        data: { bookingId: b.id, kind: 'customer_paid', actorType: 'customer', actorId: userId },
      });
  }

  /** CRate: completed trips only, once, and never for yourself (Spec §19). */
  async rate(userId: string, id: string, body: CustomerRatingBody) {
    const b = await this.own(userId, id);
    const stars = starsOf(body.stars);
    if (b.status !== 'completed' || !b.driverId) throw apiError(409, 'WRONG_STATE');
    if (b.driverId === userId) throw apiError(409, 'WRONG_STATE');
    const review = reviewStateOf(body.comment);
    try {
      await this.prisma.rating.create({
        data: {
          bookingId: b.id,
          direction: 'customer_to_driver',
          reviewerId: userId,
          revieweeId: b.driverId,
          stars,
          tags: body.tags,
          comment: body.comment.trim(),
          review,
          decisions: heldHistory(review),
        },
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw apiError(409, 'ALREADY_RATED');
      throw e;
    }
    return { review };
  }

  // ——— Chat ———

  async customerMessages(userId: string, id: string) {
    const b = await this.own(userId, id);
    const rows = await this.messages(b.id);
    return rows.map((m) => ({
      id: m.id,
      from: m.fromRole === 'customer' ? ('me' as const) : ('driver' as const),
      text: m.text,
      at: m.at.toISOString(),
    }));
  }

  async customerSend(userId: string, id: string, text: string) {
    const b = await this.own(userId, id);
    const m = await this.send(b, userId, 'customer', text);
    return { id: m.id, from: 'me' as const, text: m.text, at: m.at.toISOString() };
  }

  async driverMessages(driverId: string) {
    const b = await this.dispatch.currentTrip(this.prisma, driverId);
    if (!b) return [];
    const rows = await this.messages(b.id);
    return rows.map((m) => ({
      id: m.id,
      from: m.fromRole === 'driver' ? ('me' as const) : ('customer' as const),
      text: m.text,
      at: m.at.toISOString(),
    }));
  }

  async driverSend(driverId: string, text: string) {
    const b = await this.dispatch.currentTrip(this.prisma, driverId);
    if (!b) throw apiError(409, 'NO_TRIP');
    const m = await this.send(b, driverId, 'driver', text);
    return { id: m.id, from: 'me' as const, text: m.text, at: m.at.toISOString() };
  }

  private async messages(bookingId: string) {
    const rows = await this.prisma.tripMessage.findMany({
      where: { bookingId },
      orderBy: { at: 'desc' },
      take: CHAT_LIMIT,
    });
    return rows.reverse();
  }

  private async send(b: Booking, senderId: string, fromRole: 'customer' | 'driver', text: string) {
    if (!CHAT_OPEN.includes(b.status)) throw apiError(409, 'CHAT_CLOSED');
    // D-018: chat is closed between people who blocked each other.
    if (await blockedBetween(this.prisma, b.customerId, b.driverId))
      throw apiError(409, 'CHAT_CLOSED');
    const hit = await this.limits.hit(`chat:${senderId}`, MESSAGES_PER_MINUTE, 60);
    if (!hit.allowed) throw apiError(429, 'TOO_MANY_REQUESTS');
    return this.prisma.$transaction(async (tx) => {
      const m = await tx.tripMessage.create({
        data: { bookingId: b.id, senderId, fromRole, text },
      });
      // The other person gets it by push when their app is closed (D-058).
      const p = await tripPeople(tx, b.id);
      const to = fromRole === 'customer' ? p.driverId : p.customerId;
      if (to)
        await this.notifications.notify(tx, {
          userId: to,
          app: fromRole === 'customer' ? 'driver' : 'customer',
          draft: chatMessage({
            trip: p.trip,
            from: fromRole === 'customer' ? p.customer : p.driver,
            text: m.text,
            to: fromRole === 'customer' ? 'driver' : 'customer',
          }),
          dedupeKey: `chat:${m.id}`,
          expiresAt: freshUntil(FRESH_FOR_S.chat, m.at),
        });
      return m;
    });
  }

  // ——— Texts ———

  /** A failed text never fails the request: the receiver is saved and the driver sees them. */
  private async tellReceiver(b: Booking, to: ShareBody, trackingUrl: string) {
    try {
      const full = await this.prisma.booking.findUniqueOrThrow({
        where: { id: b.id },
        include: {
          vehicle: true,
          driver: { include: { driver: true } },
          customer: { include: { customer: true } },
        },
      });
      const sender = firstName(full.customer.customer?.fullName) || 'A TON X customer';
      const driver = firstName(full.driver?.driver?.fullName);
      const truck = full.vehicle ? ` Truck ${full.vehicle.plate}` : '';
      const by = driver ? `, driver ${driver}` : '';
      await this.sms.send(
        to.phone,
        `TON X: ${sender} is sending goods to you (trip ${tripNumber(b.number)}).${truck}${by}. The driver will ask for your name and signature. Follow the truck: ${trackingUrl}`,
      );
    } catch (e) {
      this.logger.warn(`Receiver text for ${b.id} failed: ${(e as Error).message}`);
    }
  }
}
