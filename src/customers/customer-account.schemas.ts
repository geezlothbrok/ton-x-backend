import { z } from 'zod';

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
  })
  .refine((b) => b.bookingFor !== 'business' || !!b.businessName, {
    path: ['businessName'],
    message: 'Enter the business name',
  });
export type SaveProfileBody = z.infer<typeof saveProfileBody>;

export const customerSettings = z.object({
  tripAlerts: z.boolean(),
  textMessages: z.boolean(),
  offers: z.boolean(),
  general: z.boolean(),
  sound: z.boolean(),
  vibration: z.boolean(),
  language: z.enum(LANGUAGES),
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
  kind: z.enum(['home', 'work', 'shop', 'saved']),
  note: z.string().trim().max(200).optional(),
});
export type PlaceBody = z.infer<typeof placeBody>;

export const placeView = placeBody.extend({ id: z.uuid() });

export const agreementsBody = z.object({
  /** "safety@1.0", one per page agreed to. */
  documents: z
    .array(
      z
        .string()
        .max(120)
        .regex(/^[a-z-]+@.{1,80}$/, 'Use page@version'),
    )
    .min(1)
    .max(20),
});

export const customerUser = z.object({
  id: z.uuid(),
  phone: z.string(),
  fullName: z.string().optional(),
  email: z.string().optional(),
  bookingFor: z.enum(['personal', 'business']).optional(),
  businessName: z.string().optional(),
});
