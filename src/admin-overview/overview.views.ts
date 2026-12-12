import { z } from 'zod';

const count = z.number().int();

/** AOverview "Today" (D-028). Money in cedis. */
export const overview = z.object({
  /** The day these numbers are for (Ghana time). */
  date: z.iso.date(),
  /** Bookings made today, and how many of them were delivered (Bookings "Delivered"). */
  bookings: z.object({ total: count, delivered: count }),
  /** Drivers online now (blocked drivers only while finishing a trip), and those on a trip. */
  trucks: z.object({ online: count, onTrip: count }),
  /** Today's paid cash and our fee, as on Payments for today; our fee share now. */
  cash: z.object({ paidToDrivers: z.number(), ourFee: z.number(), feePct: z.number() }),
  /** Booking to truck at the pickup, for loads for now that reached the pickup today. */
  pickupWait: z.object({ averageMin: count, targetMin: count }),
  /** Bookings per hour from 6 AM to at least 5 PM; `hour` is 0–23. */
  byHour: z.array(z.object({ hour: count, bookings: count })),
  needs: z.object({
    toApprove: count,
    oldestWaitingDays: count,
    /**
     * Today's loads with no driver (Bookings "No driver yet"), and the longest wait. Loads
     * kept for staff are not in it: they have their own line (`keptForStaff`).
     */
    noDriver: count,
    noDriverWaitMin: count,
    /**
     * Loads for now booked with "I will choose the driver" that nobody was given yet, from
     * any day (D-099): no search runs for them. The longest wait since booking, and the
     * oldest one's trip number.
     */
    keptForStaff: count,
    keptWaitMin: count,
    keptOldest: z.string().nullable(),
    openComplaints: count,
    urgentComplaints: count,
    /** Papers of approved drivers ending in the next 7 days (Trucks). */
    papersEndingThisWeek: count,
    /** Money changes waiting for a second admin (D-032), not counting the viewer's own. */
    moneyToApprove: count,
  }),
  /** The newest trips under way, up to 10. */
  running: z.array(
    z.object({
      id: z.string(),
      truck: z.string(),
      route: z.string(),
      driver: z.string(),
      minutesLeft: count,
      status: z.enum(['to_pickup', 'at_pickup', 'on_the_way', 'at_dropoff']),
    }),
  ),
});

/**
 * The counts on the sidebar's Support, Complaints and Bookings items: what is waiting for a
 * person.
 * Each is null for staff who may not see that desk.
 */
export const deskCounts = z.object({
  complaints: count
    .nullable()
    .describe('Open complaints nobody has taken yet (the desk’s "New"); needs complaints.view'),
  support: count
    .nullable()
    .describe('Support requests waiting for a reply ("Open"); needs support.view'),
  bookings: count
    .nullable()
    .describe(
      'Loads for now booked with "I will choose the driver" that nobody was given yet (D-099); needs bookings.assign',
    ),
});
