import type { z } from 'zod';
import type { EvidenceKind, RatingDirection, ReviewState } from '../generated/prisma/client.js';
import { metresBetween } from '../maps/geo.js';
import { toCedis } from '../pricing/money.js';
import { SIGNATURE_MAX, SIGNATURE_PATH } from '../trips/trip.schemas.js';
import type { tripProof } from './bookings.views.js';

export type TripProof = z.infer<typeof tripProof>;

/** What the proof of delivery is made from (D-077); read by TripProofService. */
export interface ProofInput {
  id: string;
  booking: {
    status: string;
    totalP: number;
    loadedAt: Date | null;
    deliveredAt: Date | null;
    receivedBy: string | null;
    signature: string | null;
    customerPaidAt: Date | null;
    completedAt: Date | null;
    cashCheckedAt: Date | null;
    cashCheckedHow: string | null;
  };
  /** Who checked the cash, when staff did. */
  cashCheckedBy: string | null;
  events: { kind: string; at: Date; queued: boolean; flag: string | null; data: unknown }[];
  evidence: {
    id: string;
    kind: EvidenceKind;
    takenAt: Date;
    uploadedAt: Date | null;
    storageKey: string | null;
  }[];
  ratings: {
    direction: RatingDirection;
    stars: number;
    tags: string[];
    comment: string;
    review: ReviewState;
    createdAt: Date;
  }[];
  dropoff: { lat: number; lng: number } | null;
  /** The truck's saved point nearest the delivery, within 5 minutes. */
  trackPoint: { lat: number; lng: number; accuracyM: number; recordedAt: Date } | null;
  /** Short-lived links by storage key. */
  links: Map<string, string>;
  expiresAt: Date;
}

export const PROOF_LABEL: Record<EvidenceKind, string> = {
  loading_on_truck: 'Goods on the truck',
  loading_tied_down: 'Load tied down',
  delivery: 'Delivery photo',
};

/**
 * A stored signature is shown only if it is still plain SVG path data (as the delivery step
 * checks it), so the dashboard can draw it as a path and nothing else.
 */
export const safeSignature = (s: string | null | undefined): string | null =>
  typeof s === 'string' && s.length <= SIGNATURE_MAX && SIGNATURE_PATH.test(s) ? s : null;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : undefined);

/** The phone's position kept with the delivered step, if it looks like one. */
function phonePosition(data: unknown) {
  const p = (data as { position?: { lat?: unknown; lng?: unknown; accuracy?: unknown } } | null)
    ?.position;
  if (!p || typeof p.lat !== 'number' || typeof p.lng !== 'number') return null;
  return { lat: p.lat, lng: p.lng, accuracy: typeof p.accuracy === 'number' ? p.accuracy : null };
}

/** ABooking "Proof of delivery" from the trip's rows (D-077). */
export function proofOf(input: ProofInput): TripProof {
  const { booking: b, events } = input;
  const photo = (e: ProofInput['evidence'][number]) => {
    const url = e.storageKey ? input.links.get(e.storageKey) : undefined;
    return {
      id: e.id,
      kind: e.kind,
      label: PROOF_LABEL[e.kind],
      takenAt: e.takenAt.toISOString(),
      ...(e.uploadedAt && e.storageKey && { receivedAt: e.uploadedAt.toISOString() }),
      ...(url && { url }),
    };
  };
  // Always "on the truck" then "tied down" (CPhotos), whichever the phone sent first.
  const loading = input.evidence
    .filter((e) => e.kind !== 'delivery')
    .sort(
      (x, y) =>
        (x.kind === y.kind ? 0 : x.kind === 'loading_on_truck' ? -1 : 1) ||
        x.takenAt.getTime() - y.takenAt.getTime(),
    );
  const deliveryPhoto = input.evidence
    .filter((e) => e.kind === 'delivery')
    .sort((x, y) => y.takenAt.getTime() - x.takenAt.getTime())[0];
  const last = (kind: string) => events.filter((e) => e.kind === kind).at(-1);
  const loaded = last('loaded');
  const delivered = last('delivered');
  const noPay = events.find((e) => e.kind === 'no_pay_reported');

  const signature = safeSignature(b.signature);
  const phone = phonePosition(delivered?.data);
  const spot = input.trackPoint
    ? {
        lat: input.trackPoint.lat,
        lng: input.trackPoint.lng,
        accuracyM: input.trackPoint.accuracyM,
        at: input.trackPoint.recordedAt.toISOString(),
        source: 'track' as const,
      }
    : phone
      ? {
          lat: phone.lat,
          lng: phone.lng,
          ...(phone.accuracy !== null && { accuracyM: Math.round(phone.accuracy) }),
          ...(delivered && { at: delivered.at.toISOString() }),
          source: 'phone' as const,
        }
      : null;
  const position =
    spot && input.dropoff
      ? {
          ...spot,
          metresFromDropoff: Math.round(
            metresBetween(
              { latitude: spot.lat, longitude: spot.lng },
              { latitude: input.dropoff.lat, longitude: input.dropoff.lng },
            ),
          ),
        }
      : null;

  const rating = (direction: RatingDirection) => {
    const r = input.ratings.find((x) => x.direction === direction);
    if (!r) return undefined;
    return {
      stars: r.stars,
      tags: r.tags,
      ...(r.comment && { comment: r.comment }),
      review: r.review,
      at: r.createdAt.toISOString(),
    };
  };
  const byCustomer = rating('customer_to_driver');
  const byDriver = rating('driver_to_customer');

  return {
    id: input.id,
    loading: {
      photos: loading.map(photo),
      ...(b.loadedAt && { pinCheckedAt: b.loadedAt.toISOString() }),
      ...(loaded?.queued && { pinQueued: true }),
      ...(loaded?.flag && { pinFlag: loaded.flag }),
      wrongPins: events.filter((e) => e.kind === 'pin_wrong' || e.kind === 'pin_locked').length,
    },
    delivery: {
      ...(b.deliveredAt && { deliveredAt: b.deliveredAt.toISOString() }),
      ...(delivered?.queued && { queued: true }),
      ...(b.receivedBy && { receivedBy: b.receivedBy }),
      ...(signature && { signature }),
      ...(b.signature && !signature && { signatureUnreadable: true }),
      ...(deliveryPhoto && { photo: photo(deliveryPhoto) }),
      ...(position && { position }),
    },
    cash: {
      amount: toCedis(b.totalP),
      ...(b.customerPaidAt && { customerPaidAt: iso(b.customerPaidAt) }),
      ...(b.completedAt && { driverConfirmedAt: iso(b.completedAt) }),
      ...(b.cashCheckedAt && {
        staffChecked: {
          at: b.cashCheckedAt.toISOString(),
          by: input.cashCheckedBy ?? 'Staff',
          ...(b.cashCheckedHow && { how: b.cashCheckedHow }),
        },
      }),
      ...(noPay && { notPaidReportedAt: noPay.at.toISOString() }),
      ...(b.status === 'disputed' && { unpaid: true }),
    },
    ratings: { ...(byCustomer && { byCustomer }), ...(byDriver && { byDriver }) },
    expiresAt: input.expiresAt.toISOString(),
  };
}
