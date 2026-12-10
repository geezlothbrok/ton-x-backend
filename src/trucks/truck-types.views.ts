import { z } from 'zod';
import { TRUCK_CATEGORIES } from './truck-types.schemas.js';

export const adminTruckType = z.object({
  id: z.uuid(),
  name: z.string(),
  category: z.enum(TRUCK_CATEGORIES),
  canCarry: z.string(),
  goodFor: z.string(),
  licenceClass: z.string(),
  art: z.string().optional(),
  hidden: z.boolean(),
});
export const adminTruckTypes = z.array(adminTruckType);

export const appTruckType = z.object({
  id: z.uuid(),
  name: z.string(),
  category: z.enum(TRUCK_CATEGORIES),
  /** The designed drawing's name; null for a type without one yet. */
  image: z.string().nullable(),
  canCarry: z.string(),
  maxTonnes: z.number().optional(),
});
export const appTruckTypes = z.array(appTruckType);
