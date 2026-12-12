/**
 * Whole-app answers for the phone apps (D-027, D-094): maintenance (503 MAINTENANCE) and
 * an app too old to use (426 UPDATE_REQUIRED). Pure, so it is unit-tested on its own.
 *
 * A trip already running is never stopped: the requests it needs pass during maintenance
 * and from an old app, so the driver can finish it and the customer can follow it.
 */

export type AppName = 'customer' | 'driver';

/** "customer-ios" → { app: 'customer', os: 'ios' }; null for anything else (admin, web). */
export function appOf(
  platform: string | undefined,
): { app: AppName; os: 'ios' | 'android' } | null {
  const m = /^(customer|driver)-(ios|android)$/.exec(platform ?? '');
  return m ? { app: m[1] as AppName, os: m[2] as 'ios' | 'android' } : null;
}

/** "1.4.10" against "1.5.0": true when `version` is older. Unreadable versions are not. */
export function olderThan(version: string | undefined, min: string): boolean {
  const parse = (v: string) => (/^\d+(\.\d+){0,2}$/.test(v) ? v.split('.').map(Number) : null);
  const a = parse(version ?? '');
  const b = parse(min);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

/** Paths (after /api/v1) a running trip needs, for each app. */
const TRIP_PATHS: Record<AppName, readonly RegExp[]> = {
  driver: [/^\/drivers\/me\/trip(\/|$)/, /^\/drivers\/me\/location$/, /^\/trip-photos\//],
  customer: [/^\/trips\/[^/]+(\/|$)/],
};
/** Both apps: keeping the session alive, and logging out. */
const ALWAYS = [/^\/auth\/refresh$/, /^\/auth\/logout$/];

export function keepsTripGoing(app: AppName, path: string): boolean {
  return [...ALWAYS, ...TRIP_PATHS[app]].some((p) => p.test(path));
}

export interface GateSettings {
  maintenance: boolean;
  /** When maintenance is expected to end (ISO), if known. */
  maintenanceUntil: string | null;
  minVersion: Partial<Record<AppName, string>>;
  /** Store pages for "Update now", when known (the apps know the Play Store page). */
  storeUrl: Partial<Record<`${AppName}-${'ios' | 'android'}`, string>>;
}

export type GateAnswer =
  | { status: 503; body: { code: 'MAINTENANCE'; until: string | null } }
  | { status: 426; body: { code: 'UPDATE_REQUIRED'; storeUrl: string | null } };

/**
 * What to answer instead of the request, or null to let it through. `path` is after
 * /api/v1. Requests without an app's platform header (admin, web pages) always pass.
 */
export function gateAnswer(
  req: { platform: string | undefined; version: string | undefined; path: string },
  s: GateSettings,
): GateAnswer | null {
  const who = appOf(req.platform);
  if (!who || keepsTripGoing(who.app, req.path)) return null;
  const min = s.minVersion[who.app];
  if (min && olderThan(req.version, min))
    return {
      status: 426,
      body: { code: 'UPDATE_REQUIRED', storeUrl: s.storeUrl[`${who.app}-${who.os}`] ?? null },
    };
  if (s.maintenance)
    return { status: 503, body: { code: 'MAINTENANCE', until: s.maintenanceUntil } };
  return null;
}
