import { z } from 'zod';
import { RULE_ICONS } from './road-rules.rules.js';

/** ARules: one row per rule. */
export const roadRuleRow = z.object({
  id: z.string(),
  title: z.string(),
  appliesTo: z.string(),
  /** Null while the date is not confirmed (stand-in wording). */
  inForceFrom: z.iso.date().nullable(),
  /** Approved drivers who confirmed the version they must confirm. */
  readBy: z.number().int(),
  /** Approved drivers (as on ADrivers). */
  drivers: z.number().int(),
  status: z.enum(['new', 'live']),
  /** Stand-in wording until staff publish the official text. */
  draft: z.boolean(),
});
export const roadRuleList = z.array(roadRuleRow);

/** ARuleEdit. */
export const roadRule = roadRuleRow.extend({
  summary: z.string(),
  whatToDo: z.string(),
  penalty: z.string(),
  sourceUrl: z.string().nullable(),
  mustConfirm: z.boolean(),
  updatedAt: z.iso.datetime(),
  /** Who last published it; missing for the starting stand-in rules. */
  updatedBy: z.string().optional(),
});

export const ruleBody = z.object({
  /** Ignored: the address names the rule. */
  id: z.string().max(64).optional(),
  title: z.string().max(2000),
  summary: z.string().max(2000),
  whatToDo: z.string().max(2000),
  appliesTo: z.string().max(2000),
  /** YYYY-MM-DD from the official source. */
  inForceFrom: z.string().max(20),
  penalty: z.string().max(2000),
  /** An https page on a gov.gh site. */
  sourceUrl: z.string().max(2000),
  mustConfirm: z.boolean(),
});
export type RuleBody = z.infer<typeof ruleBody>;

/** DRules / DRule: one rule as the driver app shows it. */
export const driverRoadRule = z.object({
  id: z.string(),
  title: z.string(),
  icon: z.enum(RULE_ICONS),
  /** Published since the driver last confirmed it: read and confirm before the next trip. */
  isNew: z.boolean(),
  summary: z.string(),
  appliesTo: z.string(),
  /** YYYY-MM-DD, or null while not confirmed. */
  inForceFrom: z.iso.date().nullable(),
  penalty: z.string(),
  whatToDo: z.string(),
  sourceUrl: z.string().nullable(),
  /** Stand-in wording ("Draft wording"). */
  draft: z.boolean(),
});
export const driverRoadRuleList = z.array(driverRoadRule);
