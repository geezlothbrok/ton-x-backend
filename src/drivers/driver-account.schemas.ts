import { z } from 'zod';
import { ghanaPhone } from '../auth/auth.schemas.js';
import { LANGUAGES } from '../customers/customer-account.schemas.js';

export const driverProfile = z.object({
  fullName: z.string(),
  phone: z.string(),
  city: z.string(),
  emergency: z.object({ name: z.string(), phone: z.string() }).nullable(),
  rating: z.number().describe('0 until rated trips exist (Phase 4)'),
  truckName: z.string().describe('The registered truck type; empty before registration'),
  photoUrl: z
    .string()
    .optional()
    .describe('The selfie checked at approval, as customers see it (D-108): a 5-minute link'),
});

/** The driver may change the city and the emergency contact; the name only through support. */
export const driverProfilePatch = z
  .object({
    city: z.string().trim().min(2).max(60).optional(),
    emergency: z
      .object({ name: z.string().trim().min(2).max(80), phone: ghanaPhone })
      .nullable()
      .optional(),
  })
  .refine((p) => Object.keys(p).length > 0, 'Nothing to change');
export type DriverProfilePatch = z.infer<typeof driverProfilePatch>;

export const driverSettings = z.object({
  loudRing: z.boolean(),
  voiceDirections: z.boolean(),
  longTrips: z.boolean(),
  sound: z.boolean(),
  vibration: z.boolean(),
  tripUpdates: z.boolean(),
  general: z.boolean(),
  promotions: z.boolean(),
  /** Birthday greetings (D-062), using the date of birth given at registration. Off by default. */
  birthdayGreetings: z.boolean(),
  language: z.enum(LANGUAGES),
});
export const driverSettingsPatch = driverSettings
  .partial()
  .refine((p) => Object.keys(p).length > 0, 'Nothing to change');
export type DriverSettings = z.infer<typeof driverSettings>;
