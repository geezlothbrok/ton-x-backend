/**
 * The admin Drivers rules (ADrivers, ADriver, ABlock; D-030), kept apart from the database
 * so they can be tested alone. The dashboard's development mock (driversMock.ts) follows
 * the same rules; the server is the one that decides.
 */
import type { BlockLength } from '../generated/prisma/client.js';
import { paperState, type PaperState } from '../registration/papers.js';

export const DRIVER_STATUSES = ['on_trip', 'online', 'offline', 'blocked'] as const;
export type DriverStatusName = (typeof DRIVER_STATUSES)[number];

/** The list's filter: "online" includes drivers on a trip (D-030). */
export const STATUS_FILTERS = ['all', 'online', 'offline', 'blocked'] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

/**
 * A driver's status: blocked, then on a trip (a load accepted up to delivered, now), then
 * online (the app is online), then offline. A blocked driver finishing a trip is "blocked".
 */
export function driverStatus(s: {
  blocked: boolean;
  onTrip: boolean;
  online: boolean;
}): DriverStatusName {
  if (s.blocked) return 'blocked';
  if (s.onTrip) return 'on_trip';
  return s.online ? 'online' : 'offline';
}

/** The list's order (D-030): on a trip, online, offline, blocked; then by trips. */
export const STATUS_RANK: Record<DriverStatusName, number> = {
  on_trip: 0,
  online: 1,
  offline: 2,
  blocked: 3,
};

export function matchesFilter(status: DriverStatusName, filter: StatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'online') return status === 'online' || status === 'on_trip';
  return status === filter;
}

export type DriverPaperState = PaperState | 'checking';

/**
 * A paper's state on ADriver: "checking" while a renewed photo waits for an admin
 * (D-047), otherwise from the end date: ends soon within 12 days, then ended (D-030).
 */
export function driverPaperState(
  endsOn: Date | null,
  renewalWaiting: boolean,
  now = new Date(),
): DriverPaperState {
  return renewalWaiting ? 'checking' : paperState(endsOn, now);
}

export type BlockLengthName = '7d' | '30d' | 'review';

export const LENGTH: Record<BlockLengthName, BlockLength> = {
  '7d': 'days_7',
  '30d': 'days_30',
  review: 'review',
};
export const LENGTH_NAME: Record<BlockLength, BlockLengthName> = {
  days_7: '7d',
  days_30: '30d',
  review: 'review',
};
/** For the audit record: "Blocked for 7 days", "Blocked until reviewed". */
export const LENGTH_WORDS: Record<BlockLengthName, string> = {
  '7d': 'for 7 days',
  '30d': 'for 30 days',
  review: 'until reviewed',
};

/** When a block ends by itself: 7 or 30 days from now; never for "until reviewed". */
export function blockEnd(length: BlockLengthName, now = new Date()): Date | null {
  const days = length === '7d' ? 7 : length === '30d' ? 30 : 0;
  return days ? new Date(now.getTime() + days * 86_400_000) : null;
}

/**
 * The completed share every driver should reach (ADriver "Target is 90%"). The figure is
 * the design's; there is no setting for it yet. For approval.
 */
export const COMPLETED_TARGET_PCT = 90;

/** Average stars to one decimal; null when nobody has rated the driver yet. */
export const scoreOf = (avg: number | null) => (avg === null ? null : Math.round(avg * 10) / 10);

/** ADriver's complaints card: "Open, late arrival" (the newest open complaint's category). */
export const latestComplaintLine = (categoryLabel: string) =>
  `Open, ${categoryLabel.toLowerCase()}`;

/** Search words as a plate: "gt 4821-24" → "GT482124"; null when there is nothing to match. */
export function plateSearch(q: string): string | null {
  const key = q.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return key.length >= 2 ? key : null;
}

/** `%`, `_` and `\` typed into the search are matched as themselves. */
export const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
