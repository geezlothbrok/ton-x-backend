import { z } from 'zod';
import { pricingRules } from './pricing.schemas.js';

export const pricingView = z.object({
  rules: pricingRules,
  trucks: z.array(
    z.object({
      typeId: z.uuid(),
      name: z.string(),
      base: z.number().nullable(),
      perKm: z.number().nullable(),
      hidden: z.boolean(),
    }),
  ),
  updatedAt: z.iso.datetime(),
  updatedBy: z.string(),
});
