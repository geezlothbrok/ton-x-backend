import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import type { Server as HttpServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Server, type Socket } from 'socket.io';
import { StaffAuthService } from '../admin-auth/staff-auth.service.js';
import { STAFF_COOKIE } from '../admin-auth/staff-auth.guard.js';
import { TokensService } from '../auth/tokens.service.js';
import { readCookie } from '../common/cookies.js';
import type { Env } from '../config/env.js';
import {
  LIVE_PATH,
  LIVE_PROTOCOL,
  type LiveDataOf,
  type LiveRefusal,
  type LiveType,
} from './live.events.js';
import type { Delivery } from './live.routes.js';

/** Sockets one session may hold (a phone reconnecting leaves a stale one for a moment). */
export const MAX_SOCKETS_PER_SESSION = 3;
/** How often an open staff connection checks its session is still usable. */
export const STAFF_RECHECK_MS = 60_000;

type Who =
  | { kind: 'app'; app: 'customer' | 'driver'; userId: string; sessionId: string; exp: number }
  | { kind: 'staff'; staffId: string; sessionId: string };

const refuse = (code: LiveRefusal) => Object.assign(new Error(code), { data: { code } });

/**
 * The live channel's Socket.IO server (D-054), on the API's own HTTP server at
 * `/api/v1/live`, WebSocket only (no long-polling, so no sticky sessions are needed behind
 * a load balancer).
 *
 * Sign-in: the phone apps send their access token in the handshake (`auth.token`); the
 * session is checked like any request, and the connection is closed when the token runs
 * out (the app refreshes and connects again). The dashboard uses its session cookie, and
 * the connection must come from an allowed origin, so another site cannot open it with a
 * signed-in person's cookie. Staff connections recheck their session every minute without
 * counting as activity.
 *
 * Events are emitted to this server's own sockets only: every API server listens to the
 * database itself (LiveListener), so there is nothing to share between servers.
 */
@Injectable()
export class LiveServer implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly log = new Logger(LiveServer.name);
  private readonly origins: Set<string>;
  private io?: Server;

  constructor(
    private readonly host: HttpAdapterHost,
    private readonly tokens: TokensService,
    private readonly staffAuth: StaffAuthService,
    config: ConfigService<Env, true>,
  ) {
    this.origins = new Set(config.get('CORS_ORIGINS', { infer: true }));
  }

  onApplicationBootstrap() {
    const http = this.host.httpAdapter.getHttpServer() as HttpServer;
    const io = new Server(http, {
      path: LIVE_PATH,
      transports: ['websocket'],
      serveClient: false,
      // Clients send nothing; a large frame is a misbehaving client.
      maxHttpBufferSize: 4096,
      pingInterval: 25_000,
      pingTimeout: 20_000,
    });
    io.use((socket, next) => {
      this.signIn(socket).then(
        () => next(),
        (e: unknown) => next(e instanceof Error && 'data' in e ? e : refuse('UNAVAILABLE')),
      );
    });
    io.on('connection', (socket) => this.opened(socket));
    this.io = io;
  }

  /**
   * Before Nest closes the HTTP server: that waits for every open connection, and live
   * connections stay open until closed here, so a restart with phones connected would hang.
   */
  beforeApplicationShutdown() {
    const io = this.io;
    if (!io) return;
    io.local.disconnectSockets(true);
    // Not io.close(): that also closes the HTTP server, which Nest closes itself.
    io.engine.close();
  }

  /** Sends one change to the rooms it is for, on this server. */
  deliver(d: Delivery) {
    if (!this.io) return;
    const envelope = { v: LIVE_PROTOCOL, id: d.id, at: new Date().toISOString(), data: d.data };
    this.io.local.to(d.rooms).emit(d.type, envelope);
  }

  /** A session was revoked (sign-out, block, deletion): close its connections at once. */
  endSession(sessionId: string) {
    if (!this.io) return;
    for (const s of this.io.sockets.sockets.values()) {
      if ((s.data as { who?: Who }).who?.sessionId === sessionId) this.end(s, 'signed_out');
    }
  }

  /** News may have been missed: every app here fetches its screens again. */
  resyncAll() {
    if (!this.io) return;
    this.io.local.emit('resync', this.envelope('resync', {}));
  }

  /** For tests and the health page. */
  connectionCount() {
    return this.io?.sockets.sockets.size ?? 0;
  }

  private envelope<T extends LiveType>(type: T, data: LiveDataOf<T>) {
    return { v: LIVE_PROTOCOL, id: `${type}:${randomUUID()}`, at: new Date().toISOString(), data };
  }

  private async signIn(socket: Socket) {
    const auth = (socket.handshake.auth ?? {}) as { token?: unknown; v?: unknown };
    if (auth.v !== undefined && auth.v !== LIVE_PROTOCOL) throw refuse('UPDATE_REQUIRED');
    let who: Who;
    const rooms: string[] = [];
    if (typeof auth.token === 'string' && auth.token) {
      const claims = await this.tokens.authenticate(auth.token, ['customer', 'driver']);
      if (!claims) throw refuse('NOT_SIGNED_IN');
      who = { kind: 'app', ...claims, exp: claims.expiresAt };
      rooms.push(`${claims.app}:${claims.userId}`);
    } else {
      // A cookie is sent by the browser to any page's connection: check where it came from.
      const origin = socket.handshake.headers.origin;
      if (!origin || !this.origins.has(origin)) throw refuse('BAD_ORIGIN');
      const cookie = readCookie(socket.handshake.headers.cookie, STAFF_COOKIE);
      const found = cookie ? await this.staffAuth.authenticate(cookie) : null;
      if (!found) throw refuse('NOT_SIGNED_IN');
      who = { kind: 'staff', staffId: found.staff.id, sessionId: found.session.id };
      if (found.staff.permissions.includes('bookings.view')) rooms.push('staff:bookings');
      if (found.staff.permissions.includes('live.view')) rooms.push('staff:live');
    }
    let same = 0;
    for (const s of this.io?.sockets.sockets.values() ?? []) {
      if ((s.data as { who?: Who }).who?.sessionId === who.sessionId) same += 1;
    }
    if (same >= MAX_SOCKETS_PER_SESSION) throw refuse('TOO_MANY_CONNECTIONS');
    socket.data = { who, rooms };
  }

  private opened(socket: Socket) {
    const { who, rooms } = socket.data as { who: Who; rooms: string[] };
    void socket.join(rooms);
    socket.emit('hello', this.envelope('hello', { serverTime: new Date().toISOString() }));
    let timer: NodeJS.Timeout;
    if (who.kind === 'app') {
      timer = setTimeout(() => this.end(socket, 'expired'), Math.max(0, who.exp - Date.now()));
    } else {
      timer = setInterval(() => {
        this.staffAuth.stillActive(who.sessionId).then(
          (ok) => {
            if (!ok) this.end(socket, 'expired');
          },
          (e: unknown) => this.log.warn(`Staff session check failed: ${String(e)}`),
        );
      }, STAFF_RECHECK_MS);
    }
    socket.on('disconnect', () => clearTimeout(timer));
  }

  private end(socket: Socket, reason: 'expired' | 'signed_out') {
    socket.emit('session.ended', this.envelope('session.ended', { reason }));
    socket.disconnect(true);
  }
}
