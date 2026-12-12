import type { ConfigService } from '@nestjs/config';
import type { NextFunction, Request, Response } from 'express';
import type { Env } from '../config/env.js';
import { appGateMiddleware } from './app-gate.middleware.js';

/** Runs one request through the gate with these settings: what it answered, or "next". */
function run(values: Partial<Env>, path: string, headers: Record<string, string> = {}) {
  const config = { get: (k: keyof Env) => values[k] } as unknown as ConfigService<Env, true>;
  const req = {
    path,
    header: (name: string) => headers[name.toLowerCase()],
  } as unknown as Request;
  const out: { status?: number; body?: unknown; next?: boolean } = {};
  const res = {
    status(code: number) {
      out.status = code;
      return this;
    },
    json(body: unknown) {
      out.body = body;
      return this;
    },
  } as unknown as Response;
  appGateMiddleware(config)(req, res, (() => {
    out.next = true;
  }) as NextFunction);
  return out;
}
const customer = { 'x-app-platform': 'customer-android', 'x-app-version': '1.0.0' };

describe('app gate middleware (D-094)', () => {
  it('lets everything through by default', () => {
    expect(run({ MAINTENANCE: 'off' }, '/api/v1/quotes', customer)).toEqual({ next: true });
  });

  it('answers maintenance to the apps, but not to a running trip, admin or health', () => {
    const on = { MAINTENANCE: 'on', MAINTENANCE_UNTIL: '2026-12-13T04:00:00.000Z' } as const;
    expect(run(on, '/api/v1/quotes', customer)).toEqual({
      status: 503,
      body: { code: 'MAINTENANCE', until: '2026-12-13T04:00:00.000Z' },
    });
    expect(run(on, '/api/v1/trips/TX-20511', customer)).toEqual({ next: true });
    expect(run(on, '/api/v1/quotes')).toEqual({ next: true });
    expect(run(on, '/health', customer)).toEqual({ next: true });
  });

  it('sends an old app to the store', () => {
    const old = {
      MAINTENANCE: 'off',
      MIN_VERSION_CUSTOMER: '1.2.0',
      STORE_URL_CUSTOMER_IOS: 'https://apps.apple.com/app/id1',
    } as const;
    expect(run(old, '/api/v1/quotes', { ...customer, 'x-app-platform': 'customer-ios' })).toEqual({
      status: 426,
      body: { code: 'UPDATE_REQUIRED', storeUrl: 'https://apps.apple.com/app/id1' },
    });
    expect(run(old, '/api/v1/quotes', { ...customer, 'x-app-version': '1.2.0' })).toEqual({
      next: true,
    });
  });
});
