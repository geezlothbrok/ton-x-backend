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

/** The customer app's truck list (CHome, CTrucks*; D-049). */
export const truckCatalog = z.object({
  categories: z.array(
    z.object({
      id: z.enum(TRUCK_CATEGORIES),
      name: z.string(),
      shortName: z.string(),
      homeImage: z.string(),
      listImage: z.string(),
      /** Chosen when the group opens (as in the designs). */
      defaultTruckTypeId: z.uuid(),
    }),
  ),
  truckTypes: z.array(
    z.object({
      id: z.uuid(),
      categoryId: z.enum(TRUCK_CATEGORIES),
      name: z.string(),
      capacity: z.string(),
      goodFor: z.string(),
      image: z.string(),
      maxTonnes: z.number().optional(),
      baseFare: z.number(),
      perKm: z.number(),
    }),
  ),
  /** GH₵ per loading helper. */
  helperEach: z.number(),
  /** CReview "30 minutes of free loading time. After that, waiting costs GH₵ 1 per minute." */
  freeLoadingMin: z.number().int(),
  waitingPerMin: z.number(),
});
