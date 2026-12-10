import { z } from 'zod';

export const TRUCK_CATEGORIES = ['light', 'cargo', 'towing', 'container'] as const;

const fields = {
  name: z.string().trim().min(2, 'Enter a name').max(60),
  category: z.enum(TRUCK_CATEGORIES),
  canCarry: z.string().trim().min(2, 'Enter what it can carry').max(80),
  goodFor: z.string().trim().max(120).default(''),
  licenceClass: z.string().trim().max(40).default(''),
};

export const truckTypeBody = z.object(fields);
export type TruckTypeBody = z.infer<typeof truckTypeBody>;

export const truckTypePatch = z
  .object({
    name: fields.name,
    category: fields.category,
    canCarry: fields.canCarry,
    goodFor: z.string().trim().max(120),
    licenceClass: z.string().trim().max(40),
    hidden: z.boolean(),
  })
  .partial()
  .refine((p) => Object.keys(p).length > 0, 'Nothing to change');
export type TruckTypePatch = z.infer<typeof truckTypePatch>;
