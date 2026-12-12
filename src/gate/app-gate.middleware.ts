import type { ConfigService } from '@nestjs/config';
import type { NextFunction, Request, Response } from 'express';
import type { Env } from '../config/env.js';
import { gateAnswer, type GateSettings } from './app-gate.rules.js';

/** The API's own prefix; the rules see paths after it. */
const PREFIX = /^\/api\/v\d+/;

/**
 * Maintenance and "update needed" for the phone apps (D-027, D-094), before any route.
 * The apps send `X-App-Platform` (customer-ios, driver-android, ...) and `X-App-Version`.
 */
export function appGateMiddleware(config: ConfigService<Env, true>) {
  const settings: GateSettings = {
    maintenance: config.get('MAINTENANCE', { infer: true }) === 'on',
    maintenanceUntil: config.get('MAINTENANCE_UNTIL', { infer: true }) ?? null,
    minVersion: {
      customer: config.get('MIN_VERSION_CUSTOMER', { infer: true }),
      driver: config.get('MIN_VERSION_DRIVER', { infer: true }),
    },
    storeUrl: {
      'customer-ios': config.get('STORE_URL_CUSTOMER_IOS', { infer: true }),
      'driver-ios': config.get('STORE_URL_DRIVER_IOS', { infer: true }),
    },
  };
  return (req: Request, res: Response, next: NextFunction) => {
    if (!PREFIX.test(req.path)) return next();
    const answer = gateAnswer(
      {
        platform: req.header('x-app-platform'),
        version: req.header('x-app-version'),
        path: req.path.replace(PREFIX, ''),
      },
      settings,
    );
    if (!answer) return next();
    res.status(answer.status).json(answer.body);
  };
}
