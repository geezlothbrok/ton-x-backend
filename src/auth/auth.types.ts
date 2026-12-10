/** The two phone apps. Staff use the admin sign-in instead. */
export type PhoneApp = 'customer' | 'driver';

/** Set on the request by AppAuthGuard. */
export interface AppAuthContext {
  userId: string;
  sessionId: string;
  app: PhoneApp;
}

export const ACCESS_TTL_SEC = 15 * 60;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const CODE_TTL_MS = 5 * 60 * 1000;
export const CODE_MAX_TRIES = 5;
export const CODE_RESEND_SEC = 60;
export const CODE_LOCK_MS = 15 * 60 * 1000;

export const actorRole = (app: PhoneApp) => (app === 'customer' ? 'Customer' : 'Driver');
