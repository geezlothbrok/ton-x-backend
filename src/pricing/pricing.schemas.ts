import { z } from 'zod';
import { hasTwoDecimals } from './money.js';

const cedis = (min: number, max: number) =>
  z.number().min(min).max(max).refine(hasTwoDecimals, 'At most 2 decimals');

/** APricing "Rules for every trip", with D-033's ranges. */
export const pricingRules = z.object({
  feePct: cedis(0, 30),
  freeLoadingMin: z.number().int().min(0).max(180),
  waitingPerMin: cedis(0, 20),
  helperEach: cedis(0, 500),
  lateCancel: cedis(0, 500),
  busyMax: cedis(1, 3),
});
export type PricingRulesBody = z.infer<typeof pricingRules>;

export const pricingBody = z.object({
  rules: pricingRules,
  trucks: z
    .array(
      z.object({
        typeId: z.uuid(),
        base: cedis(1, 10_000).nullable(),
        perKm: cedis(1, 500).nullable(),
      }),
    )
    .max(200),
  /** The `updatedAt` the admin started from (409 CHANGED_SINCE otherwise). */
  basedOn: z.iso.datetime(),
  /** The admin saw and accepted the big changes (WAdmin). */
  confirmBig: z.boolean(),
});
export type PricingBody = z.infer<typeof pricingBody>;

/** A base fare or price per km changing by more than this asks again (D-033). */
export const BIG_CHANGE = 0.25;
