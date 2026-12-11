/**
 * Road rules for drivers (ARules, ARuleEdit, DRules, DRule; D-026, D-037), kept apart from
 * the database so they can be tested alone.
 */
import type { AuditChange } from '../audit/audit.service.js';

/** Icons the driver app's list can show (design-system names). New rules use `road`. */
export const RULE_ICONS = ['alert', 'truck', 'box', 'road', 'card', 'doc', 'clock'] as const;
export type RuleIcon = (typeof RULE_ICONS)[number];
export const iconOf = (icon: string): RuleIcon =>
  (RULE_ICONS as readonly string[]).includes(icon) ? (icon as RuleIcon) : 'road';

/** The longest each field may be (the page's limits). */
export const TEXT_MAX = {
  title: 80,
  summary: 600,
  whatToDo: 600,
  appliesTo: 80,
  penalty: 120,
  sourceUrl: 500,
} as const;

/** A rule drivers must confirm shows "New" on ARules for this many days after publishing. */
export const NEW_DAYS = 14;

/**
 * An official link: https on a government site (gov.gh), such as dvla.gov.gh or
 * highways.gov.gh (owner's decision, D-037). No user name or password in it.
 */
export function isOfficialUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      (u.hostname === 'gov.gh' || u.hostname.endsWith('.gov.gh'))
    );
  } catch {
    return false;
  }
}

/** A real calendar day written YYYY-MM-DD. */
export function isDay(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export interface RuleText {
  title: string;
  summary: string;
  whatToDo: string;
  appliesTo: string;
  inForceFrom: string;
  penalty: string;
  sourceUrl: string;
}

/** Trims every field and joins runs of spaces in the one-line fields. */
export function tidy(b: RuleText): RuleText {
  const line = (s: string) => s.trim().replace(/\s+/g, ' ');
  return {
    title: line(b.title),
    summary: b.summary.trim(),
    whatToDo: b.whatToDo.trim(),
    appliesTo: line(b.appliesTo),
    inForceFrom: b.inForceFrom.trim(),
    penalty: line(b.penalty),
    sourceUrl: b.sourceUrl.trim(),
  };
}

/** Why a (tidied) rule cannot be published, or null when it can. */
export function ruleProblem(
  b: RuleText,
): { code: 'INVALID' | 'NOT_OFFICIAL'; field: string } | null {
  for (const f of ['title', 'summary', 'whatToDo', 'appliesTo', 'penalty'] as const)
    if (!b[f] || b[f].length > TEXT_MAX[f]) return { code: 'INVALID', field: f };
  if (!isDay(b.inForceFrom)) return { code: 'INVALID', field: 'inForceFrom' };
  if (b.sourceUrl.length > TEXT_MAX.sourceUrl || !isOfficialUrl(b.sourceUrl))
    return { code: 'NOT_OFFICIAL', field: 'sourceUrl' };
  return null;
}

export interface RuleState {
  draft: boolean;
  mustConfirm: boolean;
  confirmVersion: number;
  confirmFrom: Date | null;
}

/**
 * ARules status: "New" for NEW_DAYS after a publish drivers must confirm, while not every
 * driver has confirmed it; "Live" otherwise.
 */
export function statusOf(
  r: RuleState,
  readBy: number,
  drivers: number,
  now = new Date(),
): 'new' | 'live' {
  if (r.draft || !r.mustConfirm || !r.confirmFrom) return 'live';
  if (drivers > 0 && readBy >= drivers) return 'live';
  return now.getTime() - r.confirmFrom.getTime() < NEW_DAYS * 86_400_000 ? 'new' : 'live';
}

/**
 * DRules "New": the driver must confirm it and has not confirmed this version yet. Stand-in
 * wording is never asked for.
 */
export const isNewFor = (r: RuleState, readVersion: number | null) =>
  !r.draft && r.mustConfirm && (readVersion ?? 0) < r.confirmVersion;

/** What a publish does to the version numbers. */
export function nextVersions(
  before: { version: number; confirmVersion: number; confirmFrom: Date | null } | null,
  mustConfirm: boolean,
  now: Date,
) {
  const version = before ? before.version + 1 : 1;
  return mustConfirm
    ? { version, confirmVersion: version, confirmFrom: now }
    : {
        version,
        confirmVersion: before?.confirmVersion ?? 1,
        confirmFrom: before?.confirmFrom ?? null,
      };
}

const LABELS: [keyof RuleText, string][] = [
  ['title', 'Title'],
  ['summary', 'Plain summary'],
  ['whatToDo', 'What drivers should do'],
  ['appliesTo', 'Applies to'],
  ['inForceFrom', 'In force from'],
  ['penalty', 'Penalty'],
  ['sourceUrl', 'Source'],
];

/** The differences in plain words for the audit log; `before` null for a new rule. */
export function ruleChanges(
  before:
    | (Omit<RuleText, 'inForceFrom' | 'sourceUrl'> & {
        inForceFrom: string | null;
        sourceUrl: string | null;
        draft: boolean;
        mustConfirm: boolean;
      })
    | null,
  after: RuleText & { mustConfirm: boolean },
): AuditChange[] {
  const changes: AuditChange[] = [];
  if (before?.draft)
    changes.push({ field: 'draft', label: 'Wording', before: 'Stand-in', after: 'Official' });
  for (const [k, label] of LABELS) {
    const was = before ? (before[k] ?? null) : null;
    if (was !== after[k]) changes.push({ field: k, label, before: was, after: after[k] });
  }
  const yes = (v: boolean) => (v ? 'Yes' : 'No');
  if (!before || before.mustConfirm !== after.mustConfirm)
    changes.push({
      field: 'mustConfirm',
      label: 'Drivers must confirm',
      before: before ? yes(before.mustConfirm) : null,
      after: yes(after.mustConfirm),
    });
  return changes;
}
