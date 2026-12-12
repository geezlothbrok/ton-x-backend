import { z } from 'zod';
import { policyAgreement } from '../common/policy-agreement.js';

export const LANGUAGES = ['en', 'tw', 'gaa', 'ee', 'ha', 'fr'] as const;

/** Policy pages a person can agree to (docs/policies, D-021), plus Terms and Privacy. */
export const POLICY_IDS = [
  'safety',
  'conduct',
  'prohibited-cargo',
  'reporting',
  'emergency',
  'terms',
  'privacy',
] as const;

const name = z.string().trim().min(2, 'Enter a name').max(80);

export const saveProfileBody = z
  .object({
    fullName: name,
    email: z
      .string()
      .trim()
      .max(254)
      .transform((e) => e.toLowerCase())
      .pipe(z.union([z.email(), z.literal('')]))
      .optional(),
    bookingFor: z.enum(['personal', 'business']).optional(),
    businessName: z.string().trim().max(80).optional(),
    /**
     * Another customer's invite code, typed at set-up (CProfile). Credited once, before the
     * first booking; empty means none.
     */
    inviteCode: z.string().trim().max(20).optional(),
  })
  .refine((b) => b.bookingFor !== 'business' || !!b.businessName, {
    path: ['businessName'],
    message: 'Enter the business name',
  });
export type SaveProfileBody = z.infer<typeof saveProfileBody>;

/** Adults only: a date of birth is for birthday greetings, which are marketing (D-062). */
export const BIRTHDAY_MIN_AGE = 18;
const isAdultDob = (v: string) => {
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) return false;
  const now = new Date();
  const adult = new Date(
    Date.UTC(now.getUTCFullYear() - BIRTHDAY_MIN_AGE, now.getUTCMonth(), now.getUTCDate()),
  );
  return d <= adult && d.getUTCFullYear() >= now.getUTCFullYear() - 110;
};

export const customerSettings = z.object({
  tripAlerts: z.boolean(),
  textMessages: z.boolean(),
  offers: z.boolean(),
  general: z.boolean(),
  sound: z.boolean(),
  vibration: z.boolean(),
  /** D-100: the receipt by email after each completed trip, to the profile's email. */
  emailReceipts: z.boolean(),
  language: z.enum(LANGUAGES),
  /** Birthday greetings (D-062): needs a date of birth; off by default. */
  birthdayGreetings: z.boolean(),
  /** YYYY-MM-DD, given only for birthday greetings; null to remove it. */
  dateOfBirth: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine(isAdultDob, 'Enter a real date of birth, 18 or older')
    .nullable(),
});
export const settingsPatch = customerSettings
  .partial()
  .refine((p) => Object.keys(p).length > 0, 'Nothing to change');
export type CustomerSettings = z.infer<typeof customerSettings>;

const coord = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });

export const placeBody = z.object({
  /** An existing place's id to change it; anything else makes a new place. */
  id: z.string().max(100).optional(),
  title: z.string().trim().min(1, 'Enter a name').max(60),
  subtitle: z.string().trim().max(120).default(''),
  area: z.string().trim().max(60).optional(),
  coord,
  /** One home and one work; shops, warehouses and other saved places can be many. */
  kind: z.enum(['home', 'work', 'shop', 'warehouse', 'saved']),
  note: z.string().trim().max(200).optional(),
});
export type PlaceBody = z.infer<typeof placeBody>;

export const placeView = placeBody.extend({ id: z.uuid() });

/** A pickup or drop-off from the customer's own recent trips (CRoute "Saved and recent"). */
export const recentPlaceView = placeView.extend({ kind: z.literal('recent') });

/** "Invite friends" (CInvite). */
export const referralView = z.object({
  /** 8 letters and digits; the same every time. */
  code: z.string(),
  /** Cedis each side gets. Null: no reward is decided, so the app promises none. */
  reward: z.number().nullable(),
  /** People who joined with this code. */
  joined: z.number().int(),
  /** Of those, people whose goods were delivered at least once. */
  delivered: z.number().int(),
});

export const agreementsBody = z.object({
  /** "safety@1.0", one per page agreed to. */
  documents: z.array(policyAgreement).min(1).max(20),
});

export const customerUser = z.object({
  id: z.uuid(),
  phone: z.string(),
  fullName: z.string().optional(),
  email: z.string().optional(),
  bookingFor: z.enum(['personal', 'business']).optional(),
  businessName: z.string().optional(),
  /** The profile photo (D-107): a short-lived link, absent when there is none. */
  photoUrl: z.string().optional(),
});
