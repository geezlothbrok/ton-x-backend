import { z } from 'zod';

/**
 * One agreed policy as "page@version", the same for every app (D-047). The version is the
 * text the app shows, such as "1.0 · 2027-01-15" or, before legal approval, "1.0 — Draft for
 * review", so it may hold spaces and punctuation; the page id is checked by each route.
 */
export const policyAgreement = z
  .string()
  .max(120)
  .regex(/^[a-z-]+@\S.{0,79}$/, 'Use page@version');
