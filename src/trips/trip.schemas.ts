import { z } from 'zod';
import { ghanaPhone } from '../auth/auth.schemas.js';

// ——— Requests ———

/** Ids the phone makes for steps and photos ("st-…", "ev-…"). */
const phoneId = z.string().regex(/^[A-Za-z0-9_-]{6,64}$/);

/**
 * Sent with every trip step (D-025, D-053): the phone's id for the step (a repeat is
 * answered without doing it twice), when it happened on the phone, the phone's last known
 * position (checked, never trusted) and whether it was saved without internet.
 */
export const stepMeta = z.object({
  opId: phoneId,
  at: z.iso.datetime({ offset: true }),
  queued: z.boolean().optional(),
  position: z
    .object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      accuracy: z.number().min(0).max(100_000).nullable(),
    })
    .optional(),
});
export type StepMeta = z.infer<typeof stepMeta>;

export const EVIDENCE_KINDS = ['loading_on_truck', 'loading_tied_down', 'delivery'] as const;

/** What a step says about a photo; the file follows by its upload link. */
export const evidenceInfo = z.object({
  id: phoneId,
  kind: z.enum(EVIDENCE_KINDS),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  takenAt: z.iso.datetime({ offset: true }),
  bytes: z
    .number()
    .int()
    .min(1)
    .max(10 * 1024 * 1024),
});
export type EvidenceInfo = z.infer<typeof evidenceInfo>;

/** WArrive "The pin is wrong, I am here": accepted and shown to support. */
export const arriveBody = stepMeta.extend({ force: z.boolean().optional() });
export type ArriveBody = z.infer<typeof arriveBody>;

/** DLoading "Start trip": the PIN the customer reads out and two or more loading photos. */
export const startBody = stepMeta.extend({
  pin: z.string().regex(/^\d{4}$/, 'The PIN has 4 digits'),
  photos: z.array(evidenceInfo).max(6),
});
export type StartBody = z.infer<typeof startBody>;

/**
 * An SVG path from the signature pad: "M x y L x y …". Only path letters, digits, spaces,
 * dots, commas and minus signs: never markup, so it can be drawn as a path's `d` as it is.
 * The proof of delivery checks stored signatures against it again before showing them (D-077).
 */
export const SIGNATURE_PATH = /^M[\d\s.,MLQCZ-]*$/;
export const SIGNATURE_MAX = 20_000;
const signature = z.string().max(SIGNATURE_MAX).regex(SIGNATURE_PATH, 'Not a signature');

/** DProof: who took the goods, the delivery photo and their signature. */
export const deliverBody = stepMeta.extend({
  receivedBy: z.string().trim().min(2).max(60),
  photo: evidenceInfo,
  signature,
});
export type DeliverBody = z.infer<typeof deliverBody>;

export const noPayBody = z.object({
  reason: z.enum(['no_cash', 'price_dispute', 'part_paid', 'customer_gone']),
});
export type NoPayBody = z.infer<typeof noPayBody>;

export const loadIssueBody = z.object({
  reason: z.enum(['too_heavy', 'too_big', 'not_allowed', 'customer_absent', 'more_helpers']),
});
export type LoadIssueBody = z.infer<typeof loadIssueBody>;

/** Stars are checked by the server (422 `BAD_STARS`), so the app can say so plainly. */
const ratingFields = {
  stars: z.number(),
  tags: z.array(z.string().trim().min(1).max(40)).max(10),
  comment: z.string().max(500),
};
export const driverRatingBody = stepMeta.extend(ratingFields);
export type DriverRatingBody = z.infer<typeof driverRatingBody>;
export const customerRatingBody = z.object(ratingFields);
export type CustomerRatingBody = z.infer<typeof customerRatingBody>;

export const messageBody = z.object({ text: z.string().trim().min(1).max(500) });
export type MessageBody = z.infer<typeof messageBody>;

/** CShare: someone else receives the goods. */
export const shareBody = z.object({
  name: z.string().trim().min(2).max(60),
  phone: ghanaPhone,
});
export type ShareBody = z.infer<typeof shareBody>;

// ——— Answers ———

/** Where to send one photo: a PUT of the JPEG with these headers (D-053). */
export const evidenceLink = z.object({
  /** On this API: the app puts its own address in front of a path starting with "/". */
  url: z.string(),
  headers: z.record(z.string(), z.string()),
  expiresAt: z.iso.datetime(),
});

export const ratingResult = z.object({ review: z.enum(['none', 'published', 'held']) });

export const driverChatMessage = z.object({
  id: z.string(),
  from: z.enum(['customer', 'me']),
  text: z.string(),
  at: z.iso.datetime(),
});
export const customerChatMessage = z.object({
  id: z.string(),
  from: z.enum(['driver', 'me']),
  text: z.string(),
  at: z.iso.datetime(),
});

/** DTrips: a trip this driver finished or that ended. */
export const pastTripView = z.object({
  id: z.string(),
  at: z.iso.datetime(),
  status: z.enum(['completed', 'cancelled', 'unpaid']),
  pickup: z.object({ title: z.string(), subtitle: z.string() }),
  dropoff: z.object({ title: z.string(), subtitle: z.string() }),
  customerName: z.string(),
  km: z.number().int(),
  min: z.number().int(),
  cash: z.number(),
  fee: z.number(),
  keep: z.number(),
  /** D-096: a late cancel fee from the customer's earlier trip; part of `cash` and `fee`. */
  lateFee: z.number().optional(),
  /** D-096: the customer cancelled after this driver came; off their fees once paid. */
  lateCancelCredit: z.number().optional(),
  deliveryPhotoUrl: z.string().optional(),
});
