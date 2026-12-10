import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import pg from 'pg';
import type { Env } from '../config/env.js';
import { PrismaService } from '../database/prisma.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { LATER_CURRENT_MINUTES } from '../dispatch/rules.js';
import { deliveriesFor, type LiveLookup, type LiveNotice } from './live.routes.js';
import { LiveServer } from './live.server.js';

export const LIVE_CHANNEL = 'tonx_live';
/** Waits before connecting again after losing the database: 1 s, doubling to 30 s. */
const RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** A driver's current trip is looked up at most this often (positions come every 5 s). */
const TRIP_CACHE_MS = 5_000;
/** Trips the customer follows on the map (the same states as their trip screen). */
const UNDER_WAY = ['accepted', 'arrived_pickup', 'in_transit', 'arrived_dropoff'] as const;

/**
 * Listens to the database's `tonx_live` notifications (sent by `live_notify()` when a change
 * commits; see the 20261211090000_live migration) and passes each one to the live channel.
 *
 * One plain `pg` connection per API server, outside Prisma's pool (a listening connection
 * must stay open). If it drops, it connects again with growing waits and tells every app
 * to fetch again, because notifications sent meanwhile are lost. Apps also keep a slow
 * poll, so nothing depends on this alone.
 */
@Injectable()
export class LiveListener implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger(LiveListener.name);
  private readonly url: string;
  private client?: pg.Client;
  private stopped = false;
  private retries = 0;
  private retryTimer?: NodeJS.Timeout;
  private readonly trips = new Map<
    string,
    { at: number; trip: { number: number; customerId: string } | null }
  >();

  private readonly lookup: LiveLookup = {
    parties: (id) =>
      this.prisma.booking.findUnique({
        where: { id },
        select: { number: true, customerId: true, driverId: true },
      }),
    currentTrip: async (driverId) => {
      const hit = this.trips.get(driverId);
      if (hit && Date.now() - hit.at < TRIP_CACHE_MS) return hit.trip;
      const soon = new Date(Date.now() + LATER_CURRENT_MINUTES * 60_000);
      const trip = await this.prisma.booking.findFirst({
        where: {
          driverId,
          status: { in: [...UNDER_WAY] },
          OR: [{ pickupAt: null }, { pickupAt: { lte: soon } }],
        },
        orderBy: { acceptedAt: 'desc' },
        select: { number: true, customerId: true },
      });
      this.trips.set(driverId, { at: Date.now(), trip });
      return trip;
    },
  };

  constructor(
    config: ConfigService<Env, true>,
    private readonly prisma: PrismaService,
    private readonly server: LiveServer,
    private readonly notifications: NotificationsService,
  ) {
    this.url = config.get('DATABASE_URL', { infer: true });
  }

  async onApplicationBootstrap() {
    await this.connect();
  }

  async onApplicationShutdown() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    const c = this.client;
    this.client = undefined;
    await c?.end().catch(() => undefined);
  }

  /** Handles one notification (public for tests). */
  async handle(raw: string) {
    let notice: LiveNotice;
    try {
      notice = JSON.parse(raw) as LiveNotice;
    } catch {
      this.log.warn('Ignored a live notification that was not JSON');
      return;
    }
    if (notice.t === 'session') {
      this.server.endSession(notice.s);
      return;
    }
    // Saved and committed: send its push or text now rather than at the next sweep.
    if (notice.t === 'note') this.notifications.kick();
    // A driver change moves the trip: forget the cached one so the next position is right.
    if (notice.t === 'booking') this.trips.clear();
    for (const d of await deliveriesFor(notice, this.lookup)) this.server.deliver(d);
  }

  private async connect() {
    if (this.stopped) return;
    const client = new pg.Client({ connectionString: this.url });
    client.on('notification', (m) => {
      if (m.channel !== LIVE_CHANNEL || !m.payload) return;
      this.handle(m.payload).catch((e: unknown) =>
        this.log.warn(`Live notification failed: ${String(e)}`),
      );
    });
    client.on('error', (e) => {
      this.log.warn(`Live feed lost: ${e.message}`);
      this.lost(client);
    });
    client.on('end', () => this.lost(client));
    try {
      await client.connect();
      await client.query(`LISTEN ${LIVE_CHANNEL}`);
    } catch (e) {
      this.log.warn(`Live feed could not start: ${String(e)}`);
      this.lost(client);
      return;
    }
    this.client = client;
    // After a gap, apps may have missed news (the first start has nothing to miss).
    if (this.retries > 0) this.server.resyncAll();
    this.retries = 0;
  }

  private lost(client: pg.Client) {
    if (this.stopped || (this.client && this.client !== client)) return;
    if (this.retryTimer) return;
    this.client = undefined;
    client.removeAllListeners('end');
    void client.end().catch(() => undefined);
    const wait = RETRY_MS[Math.min(this.retries, RETRY_MS.length - 1)];
    this.retries += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.connect();
    }, wait);
  }
}
