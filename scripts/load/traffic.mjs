import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleepFor } from 'node:timers/promises';

/**
 * How often each screen asks the API, from the apps' code (D-061: no faster than every 3 s,
 * each screen's interval spread by up to 10%). `down` is the live channel lost for
 * everyone, so every screen polls at its fast pace; `up` is the normal case (no Socket.IO
 * connections are opened here, so `up` leaves out the cost of the sockets themselves).
 *
 * - driver offer / status / trip: driver-app DriveWatch (2 s → 3 s floor, 5 s, 5 s; 30 s live)
 * - booking status: customer-app searching (1 s → 3 s floor; 5 s live)
 * - customer trip: customer-app trip/[id] (1 s → 3 s floor; 15 s live)
 * - trips list: customer-app Trips tab (15 s, both)
 * - staff bookings list: admin Bookings (30 s; 60 s live)
 * - staff live map: admin LiveMap (5 s; 15 s live)
 */
export const CADENCE = {
  down: {
    driverOffer: 3000,
    driverStatus: 5000,
    driverTrip: 5000,
    bookingStatus: 3000,
    customerTrip: 3000,
    tripsList: 15000,
    staffBookings: 30000,
    staffLive: 5000,
  },
  up: {
    driverOffer: 30000,
    driverStatus: 30000,
    driverTrip: 30000,
    bookingStatus: 5000,
    customerTrip: 15000,
    tripsList: 15000,
    staffBookings: 60000,
    staffLive: 15000,
  },
};

const ACCRA = { latitude: 5.6037, longitude: -0.187 };
const M_PER_DEG = 111_320;
const rand = (a, b) => a + Math.random() * (b - a);
const spread = () => rand(0.9, 1.1);

/** A point `km` away from `from` in direction `deg` (flat-earth, fine at city scale). */
function offset(from, km, deg) {
  const r = (deg * Math.PI) / 180;
  return {
    latitude: from.latitude + (km * 1000 * Math.cos(r)) / M_PER_DEG,
    longitude:
      from.longitude +
      (km * 1000 * Math.sin(r)) / (M_PER_DEG * Math.cos((from.latitude * Math.PI) / 180)),
  };
}
const kmBetween = (a, b) =>
  Math.hypot(
    (a.latitude - b.latitude) * M_PER_DEG,
    (a.longitude - b.longitude) * M_PER_DEG * Math.cos((a.latitude * Math.PI) / 180),
  ) / 1000;
const around = (c, maxKm) => offset(c, Math.sqrt(Math.random()) * maxKm, rand(0, 360));

const place = (title, coord) => ({
  id: `p-${title.toLowerCase().replace(/\W+/g, '-')}`,
  title,
  subtitle: `${title} Road, Accra`,
  area: title,
  coord,
});

/** Shared state of one run: the HTTP caller, the recorder, and the stop signal. */
export class Run {
  constructor({ base, rec, mode, typeId, positionEverySec, acceptP, skipP }) {
    this.base = base;
    this.rec = rec;
    this.cad = CADENCE[mode];
    this.typeId = typeId;
    this.positionEveryMs = positionEverySec * 1000;
    this.acceptP = acceptP;
    this.skipP = skipP;
    this.abort = new AbortController();
  }

  get stopped() {
    return this.abort.signal.aborted;
  }

  stop() {
    this.abort.abort();
  }

  async sleep(ms) {
    try {
      await sleepFor(ms, undefined, { signal: this.abort.signal });
    } catch {
      // stopped
    }
  }

  /**
   * One request. Time is measured from just before fetch to the end of reading the body.
   * Network errors count as ERR and timeouts (30 s, the API's own request limit) as TIMEOUT.
   */
  async call(user, method, path, route, body, extraHeaders) {
    const headers = { 'x-forwarded-for': user.ip, ...extraHeaders };
    if (user.token) headers.authorization = `Bearer ${user.token}`;
    if (user.cookie) {
      headers.cookie = user.cookie;
      headers.origin = user.origin;
    }
    if (body !== undefined) headers['content-type'] = 'application/json';
    const t = performance.now();
    let status;
    let data = null;
    try {
      const res = await fetch(`${this.base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      status = res.status;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
    } catch (e) {
      // The network error's code (ECONNRESET, UND_ERR_SOCKET...) says which side gave up.
      status =
        e?.name === 'TimeoutError' ? 'TIMEOUT' : `ERR:${e?.cause?.code ?? e?.cause?.name ?? '?'}`;
    }
    this.rec.add(route, status, performance.now() - t);
    return { status, data };
  }

  /** Repeats `fn` every `everyMs` (× this loop's own spread) after it finishes, like RTK polling. */
  loop(everyMs, fn, firstDelayMs = 0) {
    const s = spread();
    return (async () => {
      await this.sleep(firstDelayMs);
      while (!this.stopped) {
        try {
          await fn();
        } catch (e) {
          this.rec.count(`script_error: ${e?.message ?? e}`.slice(0, 80));
        }
        await this.sleep(everyMs * s);
      }
    })();
  }
}

/**
 * A driver online in Accra: positions along a plausible path (6–10 m/s, gentle turns,
 * staying within 8 km of the centre, so no point is a jump), plus the app's polls of the
 * offer, status and trip. Offers are accepted, skipped or left to run out.
 */
export class Driver {
  constructor(run, user) {
    this.run = run;
    this.user = user;
    this.pos = around(ACCRA, 6);
    this.heading = rand(0, 360);
    this.speed = rand(6, 10);
    this.lastMove = Date.now();
    this.busy = false;
    this.seen = new Set();
  }

  point() {
    const now = Date.now();
    const dt = (now - this.lastMove) / 1000;
    this.lastMove = now;
    this.heading = (this.heading + rand(-20, 20) + 360) % 360;
    if (kmBetween(this.pos, ACCRA) > 8) {
      // Turn back towards the centre.
      const back =
        (Math.atan2(
          (ACCRA.longitude - this.pos.longitude) * Math.cos((ACCRA.latitude * Math.PI) / 180),
          ACCRA.latitude - this.pos.latitude,
        ) *
          180) /
        Math.PI;
      this.heading = (back + 360) % 360;
    }
    this.pos = offset(this.pos, (this.speed * dt) / 1000, this.heading);
    return {
      latitude: Number(this.pos.latitude.toFixed(6)),
      longitude: Number(this.pos.longitude.toFixed(6)),
      accuracy: Math.round(rand(5, 20)),
      heading: Math.round(this.heading),
      speed: Number(this.speed.toFixed(1)),
      at: new Date(now).toISOString(),
    };
  }

  async start(delayMs) {
    const r = this.run;
    await r.sleep(delayMs);
    if (r.stopped) return;
    const on = await r.call(this.user, 'POST', '/drivers/me/online', 'POST /drivers/me/online', {
      position: this.point(),
    });
    if (on.status !== 200) {
      r.rec.count(`driver_online_failed_${on.status}_${on.data?.code ?? ''}`);
      return;
    }
    r.rec.count('drivers_online');
    const c = r.cad;
    void r.loop(r.positionEveryMs, () => this.position(), rand(0, r.positionEveryMs));
    void r.loop(c.driverOffer, () => this.offer(), rand(0, c.driverOffer));
    void r.loop(c.driverStatus, () => this.status(), rand(0, c.driverStatus));
    void r.loop(c.driverTrip, () => this.trip(), rand(0, c.driverTrip));
  }

  async position() {
    const res = await this.run.call(
      this.user,
      'POST',
      '/drivers/me/location',
      'POST /drivers/me/location',
      { points: [this.point()] },
    );
    if (res.status === 200) {
      this.run.rec.count('points_accepted', res.data.accepted);
      if (res.data.refused) this.run.rec.count('points_refused', res.data.refused);
      if (res.data.onTrip) this.run.rec.count('points_on_trip');
    }
  }

  async status() {
    await this.run.call(this.user, 'GET', '/drivers/me/status', 'GET /drivers/me/status');
  }

  async trip() {
    const res = await this.run.call(this.user, 'GET', '/drivers/me/trip', 'GET /drivers/me/trip');
    if (res.status !== 200) return;
    const t = res.data;
    this.busy = Boolean(t && !['cancelled', 'done'].includes(t.status));
  }

  async offer() {
    // The app stops asking for offers while it has a trip.
    if (this.busy) return;
    const r = this.run;
    const res = await r.call(this.user, 'GET', '/drivers/me/offer', 'GET /drivers/me/offer');
    const offer = res.status === 200 ? res.data : null;
    if (!offer?.id || this.seen.has(offer.id)) return;
    this.seen.add(offer.id);
    r.rec.count('offers_seen');
    const x = Math.random();
    if (x < r.acceptP) {
      await r.sleep(rand(1000, 4000));
      if (r.stopped) return;
      const a = await r.call(
        this.user,
        'POST',
        `/offers/${offer.id}/accept`,
        'POST /offers/:id/accept',
      );
      if (a.status === 200) {
        this.busy = true;
        r.rec.count('offers_accepted');
      } else r.rec.count(`accept_refused_${a.status}_${a.data?.code ?? ''}`);
    } else if (x < r.acceptP + r.skipP) {
      await r.sleep(rand(2000, 6000));
      if (r.stopped) return;
      const s = await r.call(
        this.user,
        'POST',
        `/offers/${offer.id}/skip`,
        'POST /offers/:id/skip',
      );
      r.rec.count(s.status === 200 ? 'offers_skipped' : `skip_refused_${s.status}`);
    } else r.rec.count('offers_ignored');
  }
}

/**
 * A customer: the Trips tab now and then, and when asked to book, the whole flow: a quote,
 * the booking, the "finding a driver" polls, then the trip screen polls, and after 20–40 s
 * the customer cancels the trip (frees the driver for the next load; the run never goes as
 * far as loading PINs, photos and cash).
 */
export class Customer {
  constructor(run, user) {
    this.run = run;
    this.user = user;
    this.busy = false;
  }

  async start(delayMs) {
    const r = this.run;
    await r.sleep(delayMs);
    if (r.stopped) return;
    void r.loop(
      r.cad.tripsList,
      () => r.call(this.user, 'GET', '/trips?scope=active', 'GET /trips?scope=active'),
      rand(0, r.cad.tripsList),
    );
  }

  async book() {
    const r = this.run;
    this.busy = true;
    try {
      const pickup = around(ACCRA, 5);
      const dropoff = offset(pickup, rand(4, 12), rand(0, 360));
      const q = await r.call(this.user, 'POST', '/quotes', 'POST /quotes', { pickup, dropoff });
      const total = q.data?.prices?.[r.typeId]?.total;
      if (q.status !== 200 || total === undefined) {
        r.rec.count(`quote_failed_${q.status}`);
        return;
      }
      const b = await r.call(
        this.user,
        'POST',
        '/bookings',
        'POST /bookings',
        {
          quoteId: q.data.quoteId,
          truckTypeId: r.typeId,
          pickup: place('Pickup', pickup),
          dropoff: place('Dropoff', dropoff),
          stops: [],
          goods: { kind: 'spare-parts', weight: 'under-1t', helpers: 0, note: '', photoCount: 0 },
          when: { mode: 'now' },
          quotedTotal: total,
        },
        { 'idempotency-key': `load_${randomBytes(9).toString('base64url')}` },
      );
      if (b.status !== 201) {
        r.rec.count(`booking_failed_${b.status}_${b.data?.code ?? ''}`);
        return;
      }
      r.rec.count('bookings_created');
      const id = b.data.bookingId;

      const searchStarted = Date.now();
      const s1 = spread();
      for (;;) {
        await r.sleep(r.cad.bookingStatus * s1);
        if (r.stopped) return;
        const s = await r.call(
          this.user,
          'GET',
          `/bookings/${id}/status`,
          'GET /bookings/:id/status',
        );
        const st = s.data?.status;
        if (st === 'driver_found') {
          r.rec.count('bookings_driver_found');
          r.rec.count('search_seconds_sum', Math.round((Date.now() - searchStarted) / 1000));
          break;
        }
        if (st === 'no_driver') return r.rec.count('bookings_no_driver');
        if (st === 'cancelled') return r.rec.count('bookings_cancelled_elsewhere');
        if (Date.now() - searchStarted > 200_000) return r.rec.count('bookings_search_gave_up');
      }

      const holdUntil = Date.now() + rand(20_000, 40_000);
      const s2 = spread();
      while (Date.now() < holdUntil) {
        await r.sleep(r.cad.customerTrip * s2);
        if (r.stopped) return;
        const t = await r.call(this.user, 'GET', `/trips/${id}`, 'GET /trips/:id');
        if (['cancelled', 'driver_cancelled'].includes(t.data?.status)) return;
      }
      const c = await r.call(
        this.user,
        'POST',
        `/trips/${id}/cancel`,
        'POST /trips/:id/cancel',
        {},
      );
      r.rec.count(c.status === 200 ? 'trips_cancelled_by_customer' : `trip_cancel_${c.status}`);
    } finally {
      this.busy = false;
    }
  }
}

/** A dispatcher with the admin Bookings page and the live map open. */
export class Staff {
  constructor(run, user) {
    this.run = run;
    this.user = user;
  }

  async start(delayMs) {
    const r = this.run;
    await r.sleep(delayMs);
    if (r.stopped) return;
    void r.loop(
      r.cad.staffBookings,
      () => r.call(this.user, 'GET', '/admin/bookings?period=today', 'GET /admin/bookings'),
      rand(0, r.cad.staffBookings),
    );
    void r.loop(
      r.cad.staffLive,
      () => r.call(this.user, 'GET', '/admin/live/trucks', 'GET /admin/live/trucks'),
      rand(0, r.cad.staffLive),
    );
  }
}

/**
 * Books at `perMin` bookings a minute on average (random gaps, a Poisson process), each by a
 * customer who has no booking going. Counts when every customer was busy.
 */
export async function bookingLoop(run, customers, perMin) {
  if (perMin <= 0) return;
  const meanMs = 60_000 / perMin;
  while (!run.stopped) {
    await run.sleep(-Math.log(1 - Math.random()) * meanMs);
    if (run.stopped) return;
    const idle = customers.filter((c) => !c.busy);
    if (!idle.length) {
      run.rec.count('bookings_skipped_all_customers_busy');
      continue;
    }
    void idle[Math.floor(Math.random() * idle.length)].book();
  }
}
