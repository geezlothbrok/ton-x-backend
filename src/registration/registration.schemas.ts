import { z } from 'zod';
import { policyAgreement } from '../common/policy-agreement.js';
import { ghanaPhone } from '../auth/auth.schemas.js';
import { todayInGhana } from './papers.js';

/** Minimum age to drive with TON X: 18 until management and legal counsel decide (D-023). */
export const MIN_DRIVER_AGE = 18;

/** Ghana's 16 regions (DJourneys). */
export const REGIONS = [
  'Greater Accra',
  'Ashanti',
  'Central',
  'Eastern',
  'Western',
  'Western North',
  'Volta',
  'Oti',
  'Bono',
  'Bono East',
  'Ahafo',
  'Northern',
  'Savannah',
  'North East',
  'Upper East',
  'Upper West',
] as const;

export const CARGO_TYPES = [
  'general',
  'building',
  'food',
  'cold',
  'livestock',
  'vehicles',
  'containers',
] as const;
export const JOURNEY_TYPES = [
  'local',
  'intercity',
  'interregional',
  'overnight',
  'multiday',
] as const;

/** The policies agreed on the last registration step (D-023, Spec §20). */
export const REGISTRATION_POLICIES = ['safety', 'conduct', 'prohibited-cargo'] as const;

/**
 * Ghana number plate, the same rule as the app (`@tonx/validation`): "gt4821 - 24" is
 * written "GT 4821-24".
 */
export const ghanaPlate = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase().replace(/\s+/g, ' '))
  .refine((v) => /^[A-Z]{1,3}\s?\d{1,4}\s?-\s?(\d{2}|[A-Z])$/.test(v), {
    message: 'Enter the full plate, like GT 4821-24.',
  })
  .transform((v) => {
    const m = /^([A-Z]{1,3})\s?(\d{1,4})\s?-\s?(\d{2}|[A-Z])$/.exec(v)!;
    return `${m[1]} ${m[2]}-${m[3]}`;
  });

/** The plate without spaces or dashes, so "GT 4821-24" and "GT4821-24" are one truck. */
export const plateKey = (plate: string) => plate.replace(/[\s-]/g, '');

const day = z.iso.date('Use YYYY-MM-DD');

/** An end date typed from a paper: today or later (an ended paper is renewed first). */
export const paperEndsOn = day.refine((d) => d >= todayInGhana(), 'This paper has ended');

const distance = z.union([z.literal(50), z.literal(100), z.literal(300), z.literal(600), z.null()]);

function oldEnough(dateOfBirth: string, now = new Date()): boolean {
  const [y, m, d] = dateOfBirth.split('-').map(Number) as [number, number, number];
  const adult = `${String(y + MIN_DRIVER_AGE).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return adult <= todayInGhana(now);
}

export const paperDates = z
  .object({ licence: paperEndsOn, roadworthy: paperEndsOn, insurance: paperEndsOn })
  .partial()
  .default({});

export const registrationBody = z
  .object({
    personal: z.object({
      fullName: z.string().trim().min(3, 'Enter your full name').max(80),
      dateOfBirth: day
        .refine((d) => d > '1900-01-01', 'Check the year')
        .refine((d) => oldEnough(d), `You must be at least ${MIN_DRIVER_AGE} to drive with us.`),
      city: z.string().trim().min(2, 'Enter your city').max(60),
      emergencyName: z.string().trim().min(2, 'Enter a name').max(80),
      emergencyPhone: ghanaPhone,
    }),
    truckTypeId: z.uuid(),
    truck: z
      .object({
        plate: ghanaPlate,
        year: z
          .number()
          .int()
          .min(1970)
          .refine((y) => y <= new Date().getUTCFullYear() + 1, 'Check the year'),
        colour: z.string().trim().min(2, 'Enter the colour').max(30),
        maxLoadTonnes: z.number().positive().max(60),
        owner: z.enum(['me', 'other']),
        ownerName: z.string().trim().min(2).max(80).optional(),
        ownerPhone: ghanaPhone.optional(),
      })
      .refine((t) => t.owner === 'me' || (t.ownerName && t.ownerPhone), {
        path: ['ownerName'],
        message: "Enter the owner's name and phone",
      }),
    journeys: z.object({
      truck: z.object({
        maxDistanceKm: distance,
        cargoTypes: z.array(z.enum(CARGO_TYPES)).min(1, 'Choose at least one').max(7),
        restrictions: z.string().trim().max(300).default(''),
      }),
      driver: z.object({
        longTrips: z.boolean(),
        maxDistanceKm: distance,
        maxHours: z.union([z.literal(4), z.literal(8), z.literal(24), z.literal(72)]),
        journeyTypes: z.array(z.enum(JOURNEY_TYPES)).min(1, 'Choose at least one').max(5),
        regions: z.array(z.enum(REGIONS)).min(1, 'Choose at least one').max(16),
        routes: z.string().trim().max(300).default(''),
      }),
    }),
    /** "page@version" for each policy agreed on the last step. */
    agreed: z.array(policyAgreement).max(20),
    /** End dates read from the papers, if the app asks for them (D-045). */
    papers: paperDates,
  })
  .refine(
    (b) => {
      const truck = b.journeys.truck.maxDistanceKm;
      const driver = b.journeys.driver.maxDistanceKm;
      return truck === null || (driver !== null && driver <= truck);
    },
    {
      path: ['journeys', 'driver', 'maxDistanceKm'],
      message: 'This is further than your truck can go',
    },
  );
export type RegistrationBody = z.infer<typeof registrationBody>;

export const resendBody = z.object({ papers: paperDates }).default({ papers: {} });
