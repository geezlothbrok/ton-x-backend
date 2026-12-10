import type {
  DriverFileKind,
  PaperKind,
  PaperVerdict,
  SendBackReason,
} from '../generated/prisma/client.js';

/**
 * The papers and photos of a driver's registration (DDocs, DTruck, AReview; D-023, D-030).
 * API names use dashes ("ghana-card-front"); the database enums use underscores.
 */

export const FILE_KINDS = [
  'ghana-card-front',
  'ghana-card-back',
  'licence',
  'roadworthy',
  'insurance',
  'registration',
  'selfie',
  'truck-front',
  'truck-side',
  'truck-back',
] as const;
export type FileKindName = (typeof FILE_KINDS)[number];

export const PAPERS = [
  'ghana-card',
  'selfie',
  'licence',
  'roadworthy',
  'insurance',
  'registration',
] as const;
export type PaperName = (typeof PAPERS)[number];

export const toFileKind = (k: FileKindName) => k.replace(/-/g, '_') as DriverFileKind;
export const fromFileKind = (k: DriverFileKind) => k.replace(/_/g, '-') as FileKindName;
export const toPaperKind = (p: PaperName) => p.replace(/-/g, '_') as PaperKind;
export const fromPaperKind = (p: PaperKind) => p.replace(/_/g, '-') as PaperName;

interface PaperInfo {
  title: string;
  /** Words on the photo box in the admin review. */
  photoLabel: string;
  /** The photos that make up this paper, in order. */
  parts: FileKindName[];
  /** Belongs to the truck rather than the person. */
  vehicle: boolean;
  /** Has an end date (D-026: "ends soon" 12 days before). */
  dated: boolean;
  hint?: string;
}

export const PAPER_INFO: Record<PaperName, PaperInfo> = {
  'ghana-card': {
    title: 'Ghana Card',
    photoLabel: 'Card photo',
    parts: ['ghana-card-front', 'ghana-card-back'],
    vehicle: false,
    dated: false,
  },
  selfie: {
    title: 'Selfie',
    photoLabel: 'Selfie photo',
    parts: ['selfie'],
    vehicle: false,
    dated: false,
    hint: 'The face should match the Ghana Card photo.',
  },
  licence: {
    title: 'Driver licence',
    photoLabel: 'Licence photo',
    parts: ['licence'],
    vehicle: false,
    dated: true,
    hint: 'The photo only needs to be clear and in date. Check the licence class in person.',
  },
  roadworthy: {
    title: 'Roadworthy',
    photoLabel: 'Certificate photo',
    parts: ['roadworthy'],
    vehicle: true,
    dated: true,
  },
  insurance: {
    title: 'Insurance',
    photoLabel: 'Policy photo',
    parts: ['insurance'],
    vehicle: true,
    dated: true,
  },
  registration: {
    title: 'Registration and truck photos',
    photoLabel: 'Registration and truck photos',
    parts: ['registration', 'truck-front', 'truck-side', 'truck-back'],
    vehicle: true,
    dated: false,
    hint: 'The plate on the truck photos should match the registration.',
  },
};

export const DATED_PAPERS = PAPERS.filter((p) => PAPER_INFO[p].dated) as (
  'licence' | 'roadworthy' | 'insurance'
)[];

export const paperOfFile = (kind: FileKindName): PaperName =>
  PAPERS.find((p) => PAPER_INFO[p].parts.includes(kind))!;

export const PART_NAMES: Record<FileKindName, string> = {
  'ghana-card-front': 'Ghana Card front',
  'ghana-card-back': 'Ghana Card back',
  licence: 'Driver licence',
  roadworthy: 'Roadworthy',
  insurance: 'Insurance',
  registration: 'Registration',
  selfie: 'Selfie',
  'truck-front': 'Truck front',
  'truck-side': 'Truck side',
  'truck-back': 'Truck back',
};

/** The short line on the driver's "fix this" screen (DRejected), by send-back reason. */
export const SEND_BACK_SHORT: Record<SendBackReason, string> = {
  photo: 'Photo not clear',
  expired: 'Paper has ended',
  name: 'Name does not match',
  truck: 'Truck does not match',
};

/** Days before the end date when a paper "ends soon" (D-026, D-030). */
export const ENDS_SOON_DAYS = 12;

/** Today in Ghana (GMT all year), as "YYYY-MM-DD". */
export const todayInGhana = (now = new Date()) => now.toISOString().slice(0, 10);

/** Whole days from today to `day` (negative once it has passed). */
export function daysUntil(day: Date, now = new Date()): number {
  const today = Date.parse(`${todayInGhana(now)}T00:00:00Z`);
  return Math.round((day.getTime() - today) / 86_400_000);
}

export type PaperState = 'valid' | 'ends_soon' | 'ended';
export function paperState(endsOn: Date | null, now = new Date()): PaperState {
  if (!endsOn) return 'valid';
  const n = daysUntil(endsOn, now);
  return n < 0 ? 'ended' : n <= ENDS_SOON_DAYS ? 'ends_soon' : 'valid';
}

export const isoDay = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

export type { PaperVerdict };
