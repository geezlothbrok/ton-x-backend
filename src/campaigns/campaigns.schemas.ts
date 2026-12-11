import { z } from 'zod';
import { REGIONS } from './campaign.rules.js';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const category = z.enum([
  'national_holiday',
  'religious',
  'traditional_festival',
  'international',
  'marketing',
  'tonx_event',
]);
const confidence = z.enum(['confirmed', 'estimated', 'to_announce']);
const truckCategory = z.enum(['light', 'cargo', 'towing', 'container']);
const region = z.enum(REGIONS as [string, ...string[]]);
const audience = z.enum([
  'all_customers',
  'all_drivers',
  'drivers_online',
  'selected_customers',
  'selected_drivers',
  'customers_with_trips',
  'customers_lapsed',
]);
const channel = z.enum(['app', 'sms', 'both']);
const status = z.enum([
  'draft',
  'awaiting_approval',
  'scheduled',
  'sending',
  'paused',
  'done',
  'cancelled',
]);

// ——— Occasions ———

export const dateRule = z.object({
  kind: z.enum(['fixed', 'easter', 'nth_weekday', 'islamic', 'months', 'announced']),
  month: z.number().int().min(1).max(12).nullish(),
  day: z.number().int().min(1).max(31).nullish(),
  offsetDays: z.number().int().min(-60).max(60).nullish(),
  weekday: z.number().int().min(0).max(6).nullish(),
  nth: z.union([z.literal(-1), z.number().int().min(1).max(4)]).nullish(),
  islamicMonth: z.number().int().min(1).max(12).nullish(),
  endMonth: z.number().int().min(1).max(12).nullish(),
  lengthDays: z.number().int().min(1).max(45).nullish(),
  usual: z.boolean().nullish(),
});

export const occasionBody = z.object({
  name: z.string().trim().min(2).max(80),
  category,
  publicHoliday: z.boolean().default(false),
  community: z.string().trim().max(80).default(''),
  region: z.union([region, z.literal('')]).default(''),
  source: z.string().trim().max(300).default(''),
  notes: z.string().trim().max(500).default(''),
  rule: dateRule,
});
export type OccasionBody = z.infer<typeof occasionBody>;

export const occasionDateBody = z.object({
  startsOn: ymd,
  endsOn: ymd.optional(),
  observedOn: ymd.optional(),
  note: z.string().trim().max(300).default(''),
});
export type OccasionDateBody = z.infer<typeof occasionDateBody>;

export const occasionView = z.object({
  id: z.uuid(),
  key: z.string().nullable(),
  name: z.string(),
  category,
  publicHoliday: z.boolean(),
  community: z.string(),
  region: z.string(),
  source: z.string(),
  notes: z.string(),
  rule: dateRule,
  /** Staff confirm the day each year before a campaign is scheduled on it. */
  needsConfirming: z.boolean(),
  archived: z.boolean(),
});

/** Where an occasion falls in the year asked for. */
export const occurrenceView = z.object({
  occasionId: z.uuid(),
  name: z.string(),
  category,
  publicHoliday: z.boolean(),
  region: z.string(),
  startsOn: ymd,
  endsOn: ymd,
  observedOn: ymd.optional(),
  confidence,
  /** A day staff confirmed or entered (not only worked out). */
  confirmedBy: z.string().optional(),
  /** The months to look in, when only those are known. */
  window: z.object({ from: ymd, to: ymd }).optional(),
});

export const calendarView = z.object({
  year: z.number().int(),
  occasions: z.array(occasionView),
  dates: z.array(occurrenceView),
});

// ——— Campaigns ———

export const audienceBody = z.object({
  audience,
  channel,
  lapsedDays: z.number().int().min(7).max(730).nullish(),
  regions: z.array(region).max(16).default([]),
  truckCategories: z.array(truckCategory).max(4).default([]),
  /** selected_*: user ids (at most 500). */
  picks: z.array(z.uuid()).max(500).default([]),
});
export type AudienceBody = z.infer<typeof audienceBody>;

export const campaignBody = audienceBody.extend({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(500).default(''),
  occasionId: z.uuid().nullish(),
  occasionOn: ymd.nullish(),
  title: z.string().trim().min(1).max(50),
  body: z.string().trim().min(1).max(500),
  /** An existing promo code to attach (start one first from Promos or the campaign form). */
  promoCode: z.string().trim().max(20).nullish(),
  /** Only people who got this campaign can use the code. */
  promoForRecipientsOnly: z.boolean().default(false),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime().nullish(),
});
export type CampaignBody = z.infer<typeof campaignBody>;

export const reasonBody = z.object({ reason: z.string().trim().min(1).max(300) });

export const countView = z.object({
  /** Everyone the audience describes. */
  intended: z.number().int(),
  /** Of them, people who turned marketing on for this channel: who it would go to. */
  eligible: z.number().int(),
});

export const campaignView = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string(),
  occasion: z.object({ id: z.uuid(), name: z.string(), on: ymd.nullable() }).nullable(),
  audience,
  audienceLabel: z.string(),
  lapsedDays: z.number().int().nullable(),
  regions: z.array(z.string()),
  truckCategories: z.array(truckCategory),
  picks: z.array(z.object({ id: z.uuid(), name: z.string() })),
  channel,
  title: z.string(),
  body: z.string(),
  promo: z
    .object({
      code: z.string(),
      gives: z.string(),
      status: z.enum(['live', 'ended', 'stopped']),
      forRecipientsOnly: z.boolean(),
    })
    .nullable(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime().nullable(),
  status,
  eligibleCount: z.number().int(),
  countedAt: z.iso.datetime().nullable(),
  approval: z.object({
    reasons: z.array(z.object({ code: z.string(), words: z.string() })),
    submittedBy: z.string().nullable(),
    approvedBy: z.string().nullable(),
    approvedAt: z.iso.datetime().nullable(),
    sentBackReason: z.string().nullable(),
  }),
  progress: z.object({
    given: z.number().int(),
    /** People who tapped its app alert (D-075). */
    opened: z.number().int(),
    finishedAt: z.iso.datetime().nullable(),
  }),
  endReason: z.string().nullable(),
  cancelReason: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

const deliveryCounts = z.object({
  queued: z.number().int(),
  sent: z.number().int(),
  failed: z.number().int(),
  /** Not sent on purpose: switched off since, no phone to push to. */
  skipped: z.number().int(),
});

/** ACampaignResults. "Sent" is handed to Apple, Google or the text provider; nothing more is known. */
export const resultsView = z.object({
  id: z.uuid(),
  name: z.string(),
  status,
  intended: z.number().int(),
  eligible: z.number().int(),
  /** People given the campaign (one notification each). */
  given: z.number().int(),
  push: deliveryCounts,
  sms: deliveryCounts,
  /**
   * People who tapped its app alert on their phone, as the apps report it (D-075); never
   * guessed. Null for a text-only campaign: a text's opening cannot be measured.
   */
  opened: z.number().int().nullable(),
  promo: z
    .object({
      code: z.string(),
      uses: z.number().int(),
      /** Uses by people who got this campaign. */
      usesByRecipients: z.number().int(),
      /** GH₵ given in discounts. */
      discountGiven: z.number(),
    })
    .nullable(),
  launchedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
});

// ——— Birthdays ———

export const greetingBody = z.object({
  enabled: z.boolean(),
  title: z.string().trim().min(1).max(50),
  body: z.string().trim().min(1).max(300),
  promoCode: z.string().trim().max(20).nullish(),
});
export type GreetingBody = z.infer<typeof greetingBody>;

export const greetingView = z.object({
  app: z.enum(['customer', 'driver']),
  enabled: z.boolean(),
  title: z.string(),
  body: z.string(),
  promo: z.object({ code: z.string(), gives: z.string() }).nullable(),
  /** People who gave a date of birth and turned birthday greetings on. */
  optedIn: z.number().int(),
  /** Of them, birthdays in the next 7 days. */
  nextSevenDays: z.number().int(),
  /** Greetings given this year. */
  sentThisYear: z.number().int(),
  updatedBy: z.string().nullable(),
  updatedAt: z.iso.datetime().nullable(),
});
