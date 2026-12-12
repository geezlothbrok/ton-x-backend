/**
 * What trip notifications say about a trip (D-058): its number, the people's first names,
 * the truck's plate and the two ends. One read, inside the caller's transaction.
 */
import { tripNumber } from '../bookings/trip-number.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../database/prisma.service.js';

type Db = PrismaService | Prisma.TransactionClient;

export const firstNameOf = (full: string | null | undefined, fallback: string) =>
  (full ?? '').trim().split(/\s+/)[0] || fallback;

export interface TripPeople {
  trip: string;
  customerId: string;
  driverId: string | null;
  customer: string;
  driver: string;
  plate: string | null;
  pickup: string;
  dropoff: string;
  /** D-098: for a caller's texts: the driver's number, the truck and a later pickup. */
  driverPhone: string | null;
  truck: string;
  pickupAt: Date | null;
}

export async function tripPeople(db: Db, bookingId: string): Promise<TripPeople> {
  const b = await db.booking.findUniqueOrThrow({
    where: { id: bookingId },
    select: {
      number: true,
      customerId: true,
      driverId: true,
      customer: { select: { customer: { select: { fullName: true } } } },
      pickupAt: true,
      driver: { select: { phone: true, driver: { select: { fullName: true } } } },
      vehicle: { select: { plate: true, truckType: { select: { name: true } } } },
      truckType: { select: { name: true } },
      stops: { orderBy: { seq: 'asc' }, select: { title: true } },
    },
  });
  // The stop's own name ("Community 1 Market"), not its area ("Tema").
  const place = (s?: { title: string }) => s?.title ?? '';
  return {
    trip: tripNumber(b.number),
    customerId: b.customerId,
    driverId: b.driverId,
    customer: firstNameOf(b.customer.customer?.fullName, 'The customer'),
    driver: firstNameOf(b.driver?.driver?.fullName, 'Your driver'),
    plate: b.vehicle?.plate ?? null,
    pickup: place(b.stops[0]),
    dropoff: place(b.stops[b.stops.length - 1]),
    driverPhone: b.driver?.driver ? (b.driver.phone ?? null) : null,
    truck: b.vehicle?.truckType.name ?? b.truckType.name,
    pickupAt: b.pickupAt,
  };
}

/** When a push about a trip moment stops being worth sending. */
export const freshUntil = (seconds: number, now = new Date()) =>
  new Date(now.getTime() + seconds * 1000);
