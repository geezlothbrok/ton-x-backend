import { z } from 'zod';

/** Ghana numbers in E.164: +233 then 9 digits (mobile 2x and 5x, fixed lines 3x). */
export const ghanaPhone = z
  .string()
  .trim()
  .regex(/^\+233[2-5]\d{8}$/, 'Use +233 followed by 9 digits');

export const requestCodeBody = z.object({
  phone: ghanaPhone,
  /**
   * The Google ID token from the app's "Continue with Google" (D-043). The phone number is
   * still checked with a code; the token only links the Google account. Apple: not yet.
   */
  socialTicket: z.string().max(4000).optional(),
});
export type RequestCodeBody = z.infer<typeof requestCodeBody>;

export const verifyCodeBody = requestCodeBody.extend({
  code: z.string().regex(/^\d{6}$/, 'The code has 6 digits'),
});
export type VerifyCodeBody = z.infer<typeof verifyCodeBody>;

export const refreshBody = z.object({ refreshToken: z.string().min(20).max(200) });

// ——— Responses (documentation only) ———

export const requestCodeResult = z.object({
  resendAfterSec: z.number().int().describe('Seconds before "Send a new code" is allowed'),
});

export const sessionTokens = z.object({
  accessToken: z.string().describe('Bearer token, 15 minutes'),
  refreshToken: z.string().describe('Single use; swap it at /auth/refresh before it is lost'),
});

export const customerUser = z.object({
  id: z.uuid(),
  phone: z.string(),
  fullName: z.string().optional(),
  email: z.string().optional(),
  bookingFor: z.enum(['personal', 'business']).optional(),
  businessName: z.string().optional(),
});

export const driverUser = z.object({
  id: z.uuid(),
  phone: z.string(),
  fullName: z.string().optional(),
  approval: z.enum(['registering', 'pending', 'needs_fix', 'approved']),
  welcomed: z.boolean(),
});

export const customerVerifyResult = z.object({
  tokens: sessionTokens,
  user: customerUser,
  isNew: z.boolean().describe('No name yet: the app shows the set-up screens'),
});

export const driverVerifyResult = z.object({ tokens: sessionTokens, user: driverUser });

export const errorBody = z.object({ code: z.string() }).catchall(z.unknown());
