/**
 * The owner's settings (ASettings, D-037), kept apart from the database so they can be
 * tested alone. Money is pesewas inside the server and whole cedis on the page.
 */
import type { AuditChange } from '../audit/audit.service.js';
import { REGION_CAPITALS } from '../campaigns/campaign.rules.js';

/** "Greater Accra" → "greater-accra". */
export const regionId = (name: string) => name.toLowerCase().replace(/\s+/g, '-');

/** Ghana's 16 regions, in the order the campaigns and registration use. */
export const REGION_LIST = REGION_CAPITALS.map((r) => ({ id: regionId(r.region), name: r.region }));

/** The ranges the page offers; the server refuses anything outside them. */
export const LIMITS = {
  firstSearchKm: [1, 20],
  acceptSeconds: [10, 60],
  widestSearchKm: [5, 100],
  /** Owner's choice (D-033, 2026-12-09): adjustable, GH₵ 10 to 500. */
  maxDiscount: [10, 500],
  /** ADriver "Target is …%" (D-064; range for approval). */
  completedTargetPct: [50, 100],
  /** AOverview "Target is … min" (D-064; range for approval). */
  pickupTargetMin: [5, 60],
  /**
   * Trip money changes over this many cedis wait for a second admin (D-032; range for
   * approval). 0: every change waits.
   */
  secondAdminOver: [0, 5000],
} as const;

export const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

/** The stored values, as the server uses them. */
export interface SettingsValues {
  regionsOff: string[];
  firstSearchKm: number;
  acceptSeconds: number;
  widestSearchKm: number;
  feesDueDay: number;
  maxDiscountP: number;
  supportPhone: string | null;
  completedTargetPct: number;
  pickupTargetMin: number;
  secondAdminOverP: number;
}

/**
 * The values the server used before Settings were stored, and the starting row: dispatch
 * (D-049) looks 10 km then 25 km around the pickup and gives each driver 20 seconds; fees
 * are due on Monday (D-055); at most GH₵ 500 off one trip (D-033); every region on; drivers
 * should complete 90% and pickups take 15 minutes on average (D-064); changes over GH₵ 500
 * wait for a second admin (D-032).
 */
export const DEFAULT_SETTINGS: SettingsValues = {
  regionsOff: [],
  firstSearchKm: 10,
  acceptSeconds: 20,
  widestSearchKm: 25,
  feesDueDay: 1,
  maxDiscountP: 50_000,
  supportPhone: null,
  completedTargetPct: 90,
  pickupTargetMin: 15,
  secondAdminOverP: 50_000,
};

/** What the page sends (cedis, regions as a list of switches). */
export interface SettingsInput {
  regions: { id: string; on: boolean }[];
  firstSearchKm: number;
  acceptSeconds: number;
  widestSearchKm: number;
  feesDueDay: number;
  maxDiscount: number;
  supportPhone: string | null;
  completedTargetPct: number;
  pickupTargetMin: number;
  secondAdminOver: number;
}

export interface SettingsProblem {
  code: 'INVALID' | 'NO_REGION';
  field?: string;
}

const inRange = (n: number, [lo, hi]: readonly [number, number]) =>
  Number.isInteger(n) && n >= lo && n <= hi;

/** Why the page's values cannot be saved, or null when they can. */
export function settingsProblem(b: SettingsInput): SettingsProblem | null {
  const known = new Set(REGION_LIST.map((r) => r.id));
  const sent = new Set(b.regions.map((r) => r.id));
  if (
    b.regions.length !== REGION_LIST.length ||
    sent.size !== known.size ||
    [...sent].some((id) => !known.has(id))
  )
    return { code: 'INVALID', field: 'regions' };
  for (const k of Object.keys(LIMITS) as (keyof typeof LIMITS)[])
    if (!inRange(b[k], LIMITS[k])) return { code: 'INVALID', field: k };
  if (b.firstSearchKm >= b.widestSearchKm) return { code: 'INVALID', field: 'widestSearchKm' };
  if (!inRange(b.feesDueDay, [0, 6])) return { code: 'INVALID', field: 'feesDueDay' };
  if (b.supportPhone !== null && !/^\+233\d{9}$/.test(b.supportPhone))
    return { code: 'INVALID', field: 'supportPhone' };
  if (!b.regions.some((r) => r.on)) return { code: 'NO_REGION' };
  return null;
}

/** The page's values as stored (call after settingsProblem). */
export const valuesOf = (b: SettingsInput): SettingsValues => ({
  regionsOff: REGION_LIST.filter((r) => b.regions.find((x) => x.id === r.id)?.on === false).map(
    (r) => r.id,
  ),
  firstSearchKm: b.firstSearchKm,
  acceptSeconds: b.acceptSeconds,
  widestSearchKm: b.widestSearchKm,
  feesDueDay: b.feesDueDay,
  maxDiscountP: b.maxDiscount * 100,
  supportPhone: b.supportPhone,
  completedTargetPct: b.completedTargetPct,
  pickupTargetMin: b.pickupTargetMin,
  secondAdminOverP: b.secondAdminOver * 100,
});

/** The regions as the page shows them: every region, on unless turned off. */
export const regionsOf = (regionsOff: readonly string[]) =>
  REGION_LIST.map((r) => ({ ...r, on: !regionsOff.includes(r.id) }));

const WORDS: [Exclude<keyof SettingsValues, 'regionsOff'>, string, (v: never) => string][] = [
  ['firstSearchKm', 'First search distance', (v: number) => `${v} km`],
  ['acceptSeconds', 'Seconds to accept a load', (v: number) => `${v} s`],
  ['widestSearchKm', 'Widest search', (v: number) => `${v} km`],
  ['feesDueDay', 'Driver fees due', (v: number) => `Every ${WEEKDAYS[v]}`],
  ['maxDiscountP', 'Most discount on one trip', (v: number) => `GH₵ ${v / 100}`],
  ['supportPhone', 'Support phone', (v: string | null) => v ?? 'Not set'],
  ['completedTargetPct', 'Completed target for drivers', (v: number) => `${v}%`],
  ['pickupTargetMin', 'Pickup wait target', (v: number) => `${v} min`],
  ['secondAdminOverP', 'Second admin needed over', (v: number) => `GH₵ ${v / 100}`],
];

/** The page's names for the values kept in pesewas. */
const FIELD: Partial<Record<keyof SettingsValues, string>> = {
  maxDiscountP: 'maxDiscount',
  secondAdminOverP: 'secondAdminOver',
};

/** Every difference in plain words, before and after, for the audit log. */
export function settingsChanges(before: SettingsValues, after: SettingsValues): AuditChange[] {
  const changes: AuditChange[] = [];
  for (const r of REGION_LIST) {
    const was = !before.regionsOff.includes(r.id);
    const now = !after.regionsOff.includes(r.id);
    if (was !== now)
      changes.push({
        field: `regions.${r.id}`,
        label: `${r.name} region`,
        before: was ? 'On' : 'Off',
        after: now ? 'On' : 'Off',
      });
  }
  for (const [k, label, show] of WORDS)
    if (before[k] !== after[k])
      changes.push({
        field: FIELD[k] ?? k,
        label,
        before: show(before[k] as never),
        after: show(after[k] as never),
      });
  return changes;
}
