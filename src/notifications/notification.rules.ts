/**
 * Notification rules (D-056), kept apart from the database so they can be tested alone.
 */
import type { NotificationKind, NotificationTopic } from '../generated/prisma/client.js';
import { ukDate } from '../common/dates.js';

export type PhoneApp = 'customer' | 'driver';

/** The notification switches each app stores (D-039). */
export interface CustomerSwitches {
  tripAlerts: boolean;
  textMessages: boolean;
  offers: boolean;
  general: boolean;
}
export interface DriverSwitches {
  tripUpdates: boolean;
  general: boolean;
  promotions: boolean;
}

/** Whether the person wants alerts on this topic. Essential ones cannot be turned off. */
export function wants(
  app: PhoneApp,
  topic: NotificationTopic,
  s: CustomerSwitches | DriverSwitches | null,
): boolean {
  if (topic === 'essential') return true;
  if (!s) return false;
  if (app === 'customer') {
    const c = s as CustomerSwitches;
    return topic === 'trip' ? c.tripAlerts : topic === 'general' ? c.general : c.offers;
  }
  const d = s as DriverSwitches;
  return topic === 'trip' ? d.tripUpdates : topic === 'general' ? d.general : d.promotions;
}

/** Customers can turn off text messages; drivers get the texts staff send them. */
export const wantsTexts = (app: PhoneApp, s: CustomerSwitches | DriverSwitches | null) =>
  app === 'driver' ? s !== null : !!s && (s as CustomerSwitches).textMessages;

/** Sending tries: right away, then after 30 s, 2 min, 10 min and 1 hour; then it failed. */
export const RETRY_WAITS_S = [30, 120, 600, 3600] as const;
export const MAX_ATTEMPTS = RETRY_WAITS_S.length + 1;

/** When to try again after `attempts` failed tries, or null when it has failed for good. */
export function nextTry(attempts: number, now: Date): Date | null {
  const wait = RETRY_WAITS_S[attempts - 1];
  return wait === undefined ? null : new Date(now.getTime() + wait * 1000);
}

/** The event id a push carries and the live channel uses, so the app shows it once. */
export const eventIdOf = (notificationId: string) => `notification:${notificationId}`;

export const TOPIC_OF: Record<NotificationKind, NotificationTopic> = {
  trip_accepted: 'trip',
  trip_delivered: 'trip',
  fee_reminder: 'essential',
  fee_received: 'essential',
  staff_message: 'general',
  new_load: 'essential',
  driver_arrived: 'trip',
  trip_started: 'trip',
  chat_message: 'trip',
  driver_cancelled: 'essential',
  no_driver: 'trip',
  customer_cancelled: 'essential',
  trip_assigned: 'essential',
  trip_removed: 'essential',
  // People always hear support's answers to their complaints (D-060).
  complaint_update: 'essential',
  // Support chat (D-038): the person asked a question and waits for the answer, so it is
  // an account message like a complaint update, not "General" news, and is always sent.
  support_reply: 'essential',
  // Money off the next trip from staff (D-033): news about their account, like "General";
  // the app shows the discount when they book anyway.
  discount_given: 'general',
  // Marketing (D-062): only people who turned "Offers" / "Promotions" on.
  campaign: 'promotions',
  // Only people who turned birthday greetings on; "General" off stops them too.
  birthday: 'general',
  // A road rule drivers must confirm (D-037): safety news, always sent (D-034).
  road_rule: 'essential',
  // Staff cancelled or closed a trip: like a driver cancelling, the person must know.
  trip_cancelled: 'essential',
  trip_closed: 'essential',
  // A block decides whether the driver can work, and its end: an account message like the
  // fee reminders (D-056), always sent. The block being lifted is as important.
  driver_blocked: 'essential',
  driver_unblocked: 'essential',
  // Money the driver owes TON X, like the fee reminders (D-056).
  fee_lowered: 'essential',
  // Cash TON X pays back: nothing else in the app says it, and the customer must collect it.
  cash_refund: 'essential',
  // The customer owes money on a trip (D-070): like a cancellation, they must know.
  trip_unpaid: 'essential',
  // Papers decide whether the driver can go online (D-087): account messages, always sent.
  paper_ending: 'essential',
  paper_checked: 'essential',
  // Fees decide whether the driver can go online (D-090), like fee reminders.
  fee_not_found: 'essential',
  // D-098: a later trip is picked up within the hour.
  pickup_reminder: 'trip',
};

/**
 * Kinds sent by push only: never in the notification list or on the live channel, because
 * the screens they are about already show them (the offer, the trip, the chat).
 */
export const PUSH_ONLY: readonly NotificationKind[] = [
  'new_load',
  'driver_arrived',
  'trip_started',
  'chat_message',
];

/** How long a push about a trip moment is worth sending (seconds): later it is old news. */
export const FRESH_FOR_S = { step: 15 * 60, chat: 60 * 60 } as const;

/** Where a notification opens in each app. */
export interface Link {
  pathname: string;
  params?: Record<string, string>;
}

/** Screens the driver app can open from its list. */
export const DRIVER_LINKS = [
  '/account/documents',
  '/earnings',
  '/fees',
  '/',
  '/rules',
  '/trip',
  '/trip/chat',
  '/support/chat',
  // One of the driver's complaints; `params.id` says which.
  '/support/complaints/[id]',
  // "You cannot take loads now" (EDriverBlocked): the block, until when and why.
  '/blocked',
  // Trips; `params.tab` "ahead" opens the loads booked for later (D-098).
  '/trips',
] as const;
export type DriverLink = (typeof DRIVER_LINKS)[number];

/** The link's params (only a complaint has them), as strings. */
export const driverLinkParamsOf = (link: unknown): Record<string, string> | undefined => {
  const params = (link as Link | null)?.params;
  if (!driverLinkOf(link) || !params || typeof params !== 'object') return undefined;
  const out = Object.fromEntries(
    Object.entries(params).filter((e): e is [string, string] => typeof e[1] === 'string'),
  );
  return Object.keys(out).length ? out : undefined;
};

export const driverLinkOf = (link: unknown): DriverLink | null => {
  const p = (link as Link | null)?.pathname;
  return (DRIVER_LINKS as readonly string[]).includes(p ?? '') ? (p as DriverLink) : null;
};

/** "Mon 14 Dec" (Ghana time = UTC). */
export const shortDay = (d: Date) =>
  ukDate(d, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });

/** "8:00 AM" (Ghana time = UTC). */
export const clockOf = (d: Date) =>
  d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });

/** "+233241234567" → "024 123 4567" (as Ghanaians write it); other numbers stay as they are. */
export const localPhone = (e164: string) => {
  const m = /^\+233(\d{2})(\d{3})(\d{4})$/.exec(e164);
  return m ? `0${m[1]} ${m[2]} ${m[3]}` : e164;
};

/** "GH₵ 14.70" or "GH₵ 15". */
export const money = (cedis: number) => `GH₵ ${Number.isInteger(cedis) ? cedis : cedis.toFixed(2)}`;

/** Icons a notification can show (names from the design system). */
export const NOTIFICATION_ICONS = [
  'bell',
  'box',
  'cash',
  'check',
  'doc',
  'mega',
  'road',
  'truck',
] as const;
export type NotificationIcon = (typeof NOTIFICATION_ICONS)[number];
export const iconOf = (icon: string): NotificationIcon =>
  (NOTIFICATION_ICONS as readonly string[]).includes(icon) ? (icon as NotificationIcon) : 'bell';

export interface Draft {
  kind: NotificationKind;
  title: string;
  body: string;
  icon: NotificationIcon;
  link: Link | null;
  /** The trip it is about ("TX-20512"), for one notification slot per trip on the phone. */
  trip?: string;
  /**
   * D-098: the text message for a customer who is not signed in to the app (a caller booked
   * by phone): says everything on its own. "{PIN}" is filled in when it is sent.
   */
  text?: string;
}

/** Marks where the loading PIN goes in a text; filled in when sent, never saved (D-098). */
export const PIN_SLOT = '{PIN}';

/** "+233245550142" → "024 555 0142", for a number in a text. */
const phoneWords = (e164: string | null) => (e164 ? localPhone(e164) : null);

/** "Kwame, Kia Bongo GR 1234-24": who is coming (first name), as a caller can check it. */
const whoComes = (t: { driver: string; truck: string; plate: string | null }) =>
  `${t.driver.trim().split(/\s+/)[0]}, ${t.truck}${t.plate ? ` ${t.plate}` : ''}`;

// Wording for approval (D-056).

export const feeReminder = (f: {
  amount: number;
  reference: string;
  dueOn: Date;
  late: boolean;
}): Draft => ({
  kind: 'fee_reminder',
  title: f.late ? 'Your TON X fees are late' : 'TON X fees are due',
  body: f.late
    ? `${money(f.amount)} was due on ${shortDay(f.dueOn)}. Pay it to go online again. Reference ${f.reference}.`
    : `${money(f.amount)} is due on ${shortDay(f.dueOn)}. Reference ${f.reference}.`,
  icon: 'cash',
  link: { pathname: '/fees' },
});

export const feeReceived = (f: { amount: number; reference: string }): Draft => ({
  kind: 'fee_received',
  title: 'Fees received',
  body: `We received ${money(f.amount)} for ${f.reference}. Thank you.`,
  icon: 'check',
  link: { pathname: '/earnings' },
});

/** Staff could not find the fee payment the driver reported (D-090). Wording for approval. */
export const feeNotFound = (f: { momoId: string; reason: string }): Draft => {
  const reason = f.reason.length > 100 ? `${f.reason.slice(0, 99)}…` : f.reason;
  return {
    kind: 'fee_not_found',
    title: 'We could not find your fee payment',
    body: `MoMo ${f.momoId}: ${reason} Check it and send it again in Earnings.`,
    icon: 'cash',
    link: { pathname: '/earnings' },
  };
};

export const tripAccepted = (t: {
  trip: string;
  driver: string;
  truck: string;
  pickupAt: Date | null;
  /** D-092: the driver took the load while finishing a trip nearby, or offloading there. */
  finishing?: 'trip' | 'offloading';
  /** D-098: for the caller's text. */
  pickup?: string;
  plate?: string | null;
  driverPhone?: string | null;
}): Draft => ({
  kind: 'trip_accepted',
  title: t.pickupAt
    ? `Booking confirmed for ${clockOf(t.pickupAt)}`
    : t.finishing
      ? `${t.driver} is coming next`
      : `${t.driver} is on the way`,
  body: t.pickupAt
    ? `${shortDay(t.pickupAt)}, ${t.truck}`
    : t.finishing
      ? `${t.finishing === 'offloading' ? 'Offloading' : 'Finishing a trip'} nearby first. Trip ${t.trip}`
      : `Trip ${t.trip}`,
  icon: t.pickupAt ? 'box' : 'truck',
  link: t.pickupAt
    ? { pathname: '/scheduled/[id]', params: { id: t.trip } }
    : { pathname: '/trip/[id]', params: { id: t.trip } },
  trip: t.trip,
  text:
    `TON X: ${whoComes({ ...t, plate: t.plate ?? null })} ` +
    (t.pickupAt
      ? `will pick up trip ${t.trip} on ${shortDay(t.pickupAt)} at ${clockOf(t.pickupAt)}`
      : `is coming for trip ${t.trip}`) +
    `${t.pickup ? ` at ${t.pickup}` : ''}.` +
    (t.driverPhone ? ` Driver: ${phoneWords(t.driverPhone)}.` : ''),
});

/** D-098: the driver's later load is picked up within the hour. */
export const driverPickupReminder = (t: {
  trip: string;
  pickup: string;
  dropoff: string;
  pickupAt: Date;
}): Draft => ({
  kind: 'pickup_reminder',
  title: `Pickup at ${clockOf(t.pickupAt)}`,
  body: `${t.pickup} to ${t.dropoff}, trip ${t.trip}. Head to the pickup in time.`,
  icon: 'box',
  link: { pathname: '/trips', params: { tab: 'ahead' } },
  trip: t.trip,
});

/** D-105: the evening before a later trip, for its driver ("the evening before", D-024). */
export const driverEveningReminder = (t: {
  trip: string;
  pickup: string;
  dropoff: string;
  pickupAt: Date;
}): Draft => ({
  kind: 'pickup_reminder',
  title: `Pickup tomorrow at ${clockOf(t.pickupAt)}`,
  body: `${t.pickup} to ${t.dropoff}, trip ${t.trip}. Plan to be there in time.`,
  icon: 'box',
  link: { pathname: '/trips', params: { tab: 'ahead' } },
  trip: t.trip,
});

/** D-098: a later trip is picked up within the hour. */
export const pickupReminder = (t: {
  trip: string;
  driver: string;
  truck: string;
  plate: string | null;
  pickup: string;
  pickupAt: Date;
  driverPhone: string | null;
}): Draft => ({
  kind: 'pickup_reminder',
  title: `Pickup at ${clockOf(t.pickupAt)}`,
  body: `${t.driver} picks up trip ${t.trip} at ${t.pickup}.`,
  icon: 'box',
  link: { pathname: '/scheduled/[id]', params: { id: t.trip } },
  trip: t.trip,
  text:
    `TON X: ${whoComes(t)} picks up trip ${t.trip} at ${t.pickup} at ${clockOf(t.pickupAt)}.` +
    (t.driverPhone ? ` Driver: ${phoneWords(t.driverPhone)}.` : ''),
});

export const tripDelivered = (t: { trip: string; place: string }): Draft => ({
  kind: 'trip_delivered',
  title: `Your goods arrived in ${t.place}`,
  body: `Trip ${t.trip}`,
  icon: 'check',
  // The live trip screen moves on to "Delivered", the cash or the receipt by itself.
  link: { pathname: '/trip/[id]', params: { id: t.trip } },
  trip: t.trip,
});

export const newLoad = (o: { pickup: string; dropoff: string }): Draft => ({
  kind: 'new_load',
  title: 'New load near you',
  body: `${o.pickup} to ${o.dropoff}. Open TON X to answer.`,
  icon: 'truck',
  link: { pathname: '/' },
});

export const staffMessage = (m: { title: string; body: string }): Draft => ({
  kind: 'staff_message',
  title: m.title,
  body: m.body,
  icon: 'mega',
  link: null,
});

// Trip steps and chat (D-058), wording for approval.

const liveTrip = (trip: string): Link => ({ pathname: '/trip/[id]', params: { id: trip } });

export const driverArrived = (t: {
  trip: string;
  driver: string;
  plate: string | null;
  at: 'pickup' | 'dropoff';
  /** D-098: where, for the caller's text. */
  pickup?: string;
}): Draft => ({
  kind: 'driver_arrived',
  title: t.at === 'pickup' ? `${t.driver} is at your pickup` : `${t.driver} is at the drop-off`,
  body:
    t.at === 'pickup'
      ? `${t.plate ? `Check the plate ${t.plate}, then give` : 'Give'} ${t.driver} the loading PIN.`
      : `Trip ${t.trip}`,
  icon: 'truck',
  link: liveTrip(t.trip),
  trip: t.trip,
  // D-098: at the pickup the caller needs the PIN, which is only in the app otherwise.
  ...(t.at === 'pickup' && {
    text: `TON X: ${t.driver} is at ${t.pickup || 'your pickup'} for trip ${t.trip}. ${t.plate ? `Check the plate ${t.plate}, then give` : 'Give'} ${t.driver} the loading PIN ${PIN_SLOT}.`,
  }),
});

export const tripStarted = (t: {
  trip: string;
  driver: string;
  from: string;
  to: string;
}): Draft => ({
  kind: 'trip_started',
  title: 'Your goods are on the way',
  body: `${t.driver} left ${t.from} for ${t.to}.`,
  icon: 'truck',
  link: liveTrip(t.trip),
  trip: t.trip,
});

/** A chat message: the sender's first name and the text (cut to fit a notification). */
export const chatMessage = (m: {
  trip: string;
  from: string;
  text: string;
  to: PhoneApp;
}): Draft => ({
  kind: 'chat_message',
  title: m.from,
  body: m.text.length > 140 ? `${m.text.slice(0, 139)}…` : m.text,
  icon: 'bell',
  link:
    m.to === 'driver'
      ? { pathname: '/trip/chat' }
      : { pathname: '/trip/[id]/chat', params: { id: m.trip } },
  trip: m.trip,
});

export const driverCancelled = (t: { trip: string; driver: string }): Draft => ({
  kind: 'driver_cancelled',
  title: `${t.driver} cancelled`,
  body: `We are finding you another driver for trip ${t.trip}, at the same price.`,
  icon: 'truck',
  link: liveTrip(t.trip),
  trip: t.trip,
  text: `TON X: ${t.driver} cannot do trip ${t.trip}. We are finding you another driver at the same price.`,
});

export const noDriver = (t: { trip: string }): Draft => ({
  kind: 'no_driver',
  title: 'No driver is free right now',
  body: `You have not been charged for trip ${t.trip}. Open TON X to try again.`,
  icon: 'truck',
  link: { pathname: '/no-driver', params: { id: t.trip } },
  trip: t.trip,
  text: `TON X: No driver was free for trip ${t.trip}. You have not been charged. Call us to book again.`,
});

/** `lateFee` (cedis): cancelled after the driver reached the pickup (D-096). */
export const customerCancelled = (t: {
  trip: string;
  customer: string;
  lateFee?: number;
}): Draft => ({
  kind: 'customer_cancelled',
  title: `${t.customer} cancelled the trip`,
  body: t.lateFee
    ? `Trip ${t.trip} is off. ${money(t.lateFee)} comes off your TON X fees once the customer pays it with their next trip. You can take new loads.`
    : `Trip ${t.trip} is off. You can take new loads.`,
  icon: 'truck',
  link: { pathname: '/' },
  trip: t.trip,
});

export const tripAssigned = (t: { trip: string; pickup: string; dropoff: string }): Draft => ({
  kind: 'trip_assigned',
  title: 'Our team gave you a load',
  body: `${t.pickup} to ${t.dropoff}, trip ${t.trip}. Open TON X to start.`,
  icon: 'truck',
  link: { pathname: '/trip' },
  trip: t.trip,
});

export const tripRemoved = (t: { trip: string }): Draft => ({
  kind: 'trip_removed',
  title: 'Trip given to another driver',
  body: `Our team gave trip ${t.trip} to another driver. You can take new loads.`,
  icon: 'truck',
  link: { pathname: '/' },
  trip: t.trip,
});

// Staff trip tools (D-053 follow-ups), wording for approval.

/**
 * Staff cancelled the trip from the trip page. The customer always hears it; the driver
 * hears it when it is not put on the customer (then they get `customer_cancelled`).
 */
export const tripCancelled = (t: { trip: string; to: PhoneApp }): Draft =>
  t.to === 'customer'
    ? {
        kind: 'trip_cancelled',
        title: `Trip ${t.trip} is cancelled`,
        body: 'Our team cancelled this trip. You have not been charged.',
        icon: 'truck',
        link: liveTrip(t.trip),
        trip: t.trip,
        text: `TON X: Our team cancelled trip ${t.trip}. You have not been charged.`,
      }
    : {
        kind: 'trip_cancelled',
        title: `Trip ${t.trip} is cancelled`,
        body: 'Our team cancelled this trip. You can take new loads.',
        icon: 'truck',
        link: { pathname: '/' },
        trip: t.trip,
      };

/** Staff closed the driver's delivered trip: as paid, or as not paid (no fee on it). */
export const tripClosed = (t: { trip: string; paid: boolean }): Draft => ({
  kind: 'trip_closed',
  title: `Trip ${t.trip} is closed`,
  body: t.paid
    ? 'Our team recorded the cash. You can take new loads.'
    : 'Our team closed it as not paid. You owe no TON X fee on it. You can take new loads.',
  icon: t.paid ? 'check' : 'cash',
  link: { pathname: '/' },
  trip: t.trip,
});

// Small gaps after D-070, wording for approval.

/**
 * Staff blocked the driver (D-030). Says how long, never the reason staff wrote: the app's
 * "You cannot take loads now" screen shows it, not the lock screen. A tap opens that screen.
 */
export const driverBlocked = (b: { until: Date | null; days: number | null }): Draft => ({
  kind: 'driver_blocked',
  title: 'You cannot take loads for now',
  body:
    b.until && b.days
      ? `Our team blocked your account for ${b.days} days, until ${shortDay(b.until)}. Open TON X to see why or to ask for a review.`
      : 'Our team blocked your account until they review it. Open TON X to see why or to ask for a review.',
  icon: 'bell',
  link: { pathname: '/blocked' },
});

/** Staff lifted the block (D-030): the driver goes online again themselves. */
export const driverUnblocked = (): Draft => ({
  kind: 'driver_unblocked',
  title: 'You can take loads again',
  body: 'Our team lifted the block on your account. Go online to get loads.',
  icon: 'check',
  link: { pathname: '/' },
});

/** "Lower driver fee" on a delivered trip (D-065): less to pay TON X. A tap opens Fees. */
export const feeLowered = (f: { trip: string; amount: number }): Draft => ({
  kind: 'fee_lowered',
  title: `Lower fee on trip ${f.trip}`,
  body: `Our team took ${money(f.amount)} off the TON X fee you owe for trip ${f.trip}. Your fees show the new amount.`,
  icon: 'cash',
  link: { pathname: '/fees' },
  trip: f.trip,
});

/** "Cash refund at office" (D-065): the customer collects it at the office. Opens the trip. */
export const cashRefund = (r: { trip: string; amount: number }): Draft => ({
  kind: 'cash_refund',
  title: `Cash refund of ${money(r.amount)}`,
  body: `For trip ${r.trip}. You can collect it at the TON X office. Ask TON X support if you have questions.`,
  icon: 'cash',
  link: { pathname: '/trips/[id]', params: { id: r.trip } },
  trip: r.trip,
});

/**
 * Staff closed the customer's delivered trip as not paid (D-070). Calm, no blame (it may be
 * a mistake): what is owed and how to sort it out, by the support phone from Settings when
 * it is set, else the Help chat. A tap opens the Help chat.
 */
export const tripUnpaid = (t: {
  trip: string;
  amount: number;
  supportPhone: string | null;
}): Draft => ({
  kind: 'trip_unpaid',
  title: `Trip ${t.trip} is not paid yet`,
  body: `Our records show ${money(t.amount)} still to pay for this trip. ${
    t.supportPhone
      ? `Please call TON X support on ${localPhone(t.supportPhone)}`
      : 'Please message TON X support in Help'
  } to pay it, or to tell us if this is a mistake.`,
  icon: 'cash',
  link: { pathname: '/help/chat' },
  trip: t.trip,
});

// Complaints (D-060), wording for approval.

/**
 * Support wrote about a complaint: to the person who complained (`theirs`), or to the person
 * it is about. The customer app opens the request; the driver app has no complaint screen
 * yet, and the person it is about cannot open someone else's request, so those have no link.
 */
export const complaintUpdate = (c: {
  complaintId: string;
  reference: string;
  text: string;
  to: PhoneApp;
  theirs: boolean;
}): Draft => ({
  kind: 'complaint_update',
  title: c.theirs ? `Update on your request ${c.reference}` : 'A message from TON X support',
  body: c.text.length > 140 ? `${c.text.slice(0, 139)}…` : c.text,
  icon: 'bell',
  link: c.theirs
    ? {
        pathname: c.to === 'customer' ? '/help/requests/[id]' : '/support/complaints/[id]',
        params: { id: c.complaintId },
      }
    : null,
});

/**
 * Support answered the person's question in the support chat (D-038); a tap opens the chat.
 * Wording for approval.
 */
export const supportReply = (m: { text: string; to: PhoneApp }): Draft => ({
  kind: 'support_reply',
  title: 'TON X support replied',
  body: m.text.length > 140 ? `${m.text.slice(0, 139)}…` : m.text,
  icon: 'bell',
  link: { pathname: m.to === 'customer' ? '/help/chat' : '/support/chat' },
});

/**
 * Staff gave the customer money off their next trip (D-033, wording for approval). A tap
 * opens the app; the discount shows on the price when they book.
 */
export const discountGiven = (d: { amount: number; label: string }): Draft => ({
  kind: 'discount_given',
  title: `${money(d.amount)} off your next trip`,
  body: `${d.label.replace(/[.!?…\s]+$/, '')}. It comes off the price of your next booking.`,
  icon: 'cash',
  link: { pathname: '/' },
});

/**
 * Staff published a road rule drivers must confirm (D-037); a tap opens the road rules.
 * Wording for approval.
 */
export const roadRulePublished = (r: { title: string; changed: boolean }): Draft => ({
  kind: 'road_rule',
  title: r.changed ? 'A road rule changed' : 'New road rule to read',
  body: `${r.title}. Read and confirm it before your next trip.`,
  icon: 'road',
  link: { pathname: '/rules' },
});

/**
 * A licence, roadworthy or insurance ends soon or has ended (D-087); a tap opens My
 * documents. `daysLeft`: 30, 12, 7, 3, 1, 0 (ends today) or -1 (ended yesterday).
 * Wording for approval.
 */
export const paperEnding = (p: { paper: string; endsOn: Date; daysLeft: number }): Draft => ({
  kind: 'paper_ending',
  title:
    p.daysLeft < 0
      ? `Your ${p.paper.toLowerCase()} has ended`
      : p.daysLeft === 0
        ? `Your ${p.paper.toLowerCase()} ends today`
        : `Your ${p.paper.toLowerCase()} ends ${p.daysLeft === 1 ? 'tomorrow' : `in ${p.daysLeft} days`}`,
  body:
    p.daysLeft < 0
      ? 'You cannot go online until TON X checks the new one. Send a photo of it in My documents.'
      : `It ends on ${shortDay(p.endsOn)}. Send a photo of the new one in My documents to keep driving.`,
  icon: 'doc',
  link: { pathname: '/account/documents' },
});

/** Staff checked a renewed paper (D-047, D-087). Wording for approval. */
export const paperChecked = (
  p: { paper: string } & ({ ok: true; endsOn: Date } | { ok: false; message: string }),
): Draft => ({
  kind: 'paper_checked',
  title: p.ok
    ? `Your new ${p.paper.toLowerCase()} looks right`
    : `Send a new photo of your ${p.paper.toLowerCase()}`,
  body: p.ok
    ? `It ends on ${shortDay(p.endsOn)} ${p.endsOn.getUTCFullYear()}.`
    : p.message.length > 140
      ? `${p.message.slice(0, 139)}…`
      : p.message,
  icon: p.ok ? 'check' : 'doc',
  link: { pathname: '/account/documents' },
});

// Campaigns and birthdays (D-062): staff write the words; a promo code is added at the end.

const withCode = (body: string, code: string | null) => {
  const tail = code ? ` Code: ${code}` : '';
  const room = 500 - tail.length;
  return `${body.length > room ? `${body.slice(0, room - 1)}…` : body}${tail}`;
};

/** A campaign message. A tap opens the app. */
export const campaignDraft = (
  _app: PhoneApp,
  c: { title: string; body: string; promoCode: string | null },
): Draft => ({
  kind: 'campaign',
  title: c.title,
  body: withCode(c.body, c.promoCode),
  icon: 'mega',
  link: null,
});

/** A birthday greeting. The date of birth is never in it. */
export const birthdayDraft = (
  _app: PhoneApp,
  g: { title: string; body: string; promoCode: string | null },
): Draft => ({
  kind: 'birthday',
  title: g.title,
  body: withCode(g.body, g.promoCode),
  icon: 'bell',
  link: null,
});

// ——— Push sounds and Android channels (D-057) ———

/**
 * The sound and Android channel for each kind. Sound files are the nine TON X sounds in both
 * apps (D-034). The apps make channels with these ids and sounds; on Android 8 and later the
 * channel decides the sound, so a sound needs its own channel.
 */
const PUSH_STYLE: Record<NotificationKind, { sound: string; channel: string; urgent?: true }> = {
  new_load: { sound: 'trip_request.wav', channel: 'new_load', urgent: true },
  trip_accepted: { sound: 'booking_accepted.wav', channel: 'driver_found' },
  trip_delivered: { sound: 'delivery_completed.wav', channel: 'delivered' },
  fee_reminder: { sound: 'general_notification.wav', channel: 'account' },
  fee_received: { sound: 'general_notification.wav', channel: 'account' },
  staff_message: { sound: 'general_notification.wav', channel: 'messages' },
  driver_arrived: { sound: 'driver_arrived.wav', channel: 'driver_arrived' },
  trip_started: { sound: 'trip_started.wav', channel: 'trip_started' },
  chat_message: { sound: 'general_notification.wav', channel: 'chat' },
  driver_cancelled: { sound: 'booking_cancelled.wav', channel: 'cancelled' },
  no_driver: { sound: 'general_notification.wav', channel: 'trip_updates' },
  customer_cancelled: { sound: 'booking_cancelled.wav', channel: 'cancelled' },
  trip_assigned: { sound: 'trip_request.wav', channel: 'new_load' },
  trip_removed: { sound: 'booking_cancelled.wav', channel: 'cancelled' },
  complaint_update: { sound: 'general_notification.wav', channel: 'messages' },
  support_reply: { sound: 'general_notification.wav', channel: 'messages' },
  discount_given: { sound: 'general_notification.wav', channel: 'messages' },
  campaign: { sound: 'general_notification.wav', channel: 'messages' },
  birthday: { sound: 'general_notification.wav', channel: 'messages' },
  road_rule: { sound: 'general_notification.wav', channel: 'account' },
  trip_cancelled: { sound: 'booking_cancelled.wav', channel: 'cancelled' },
  trip_closed: { sound: 'general_notification.wav', channel: 'account' },
  // Driver app channels.
  driver_blocked: { sound: 'general_notification.wav', channel: 'account' },
  driver_unblocked: { sound: 'general_notification.wav', channel: 'account' },
  fee_lowered: { sound: 'general_notification.wav', channel: 'account' },
  // Customer app channels (the customer app has no "account" channel).
  cash_refund: { sound: 'general_notification.wav', channel: 'messages' },
  paper_ending: { sound: 'general_notification.wav', channel: 'account' },
  paper_checked: { sound: 'general_notification.wav', channel: 'account' },
  fee_not_found: { sound: 'general_notification.wav', channel: 'account' },
  trip_unpaid: { sound: 'general_notification.wav', channel: 'trip_updates' },
  pickup_reminder: { sound: 'general_notification.wav', channel: 'trip_updates' },
};

/** Channels every app makes: no sound (Sound off), and neither sound nor vibration. */
export const QUIET_CHANNEL = 'quiet';
export const SILENT_CHANNEL = 'silent';

/** How a push sounds, following the person's Sound and Vibration switches (Spec §21 E). */
export function pushStyleOf(kind: NotificationKind, p: { sound: boolean; vibration: boolean }) {
  const s = PUSH_STYLE[kind];
  return {
    sound: p.sound ? s.sound : null,
    channelId: p.sound ? s.channel : p.vibration ? QUIET_CHANNEL : SILENT_CHANNEL,
    timeSensitive: !!s.urgent,
  };
}

// ——— One notification slot per trip (Phase 5 step 5, Spec §21) ———

/**
 * The steps of one trip, in the order the person hears them. Each replaces the one before
 * on the phone (Apple's `apns-collapse-id`, Android's notification tag), so the lock screen
 * shows the trip's latest news, not a pile of old steps.
 */
export const TRIP_SLOT_KINDS: readonly NotificationKind[] = [
  'trip_accepted',
  'driver_arrived',
  'trip_started',
  'trip_delivered',
  'driver_cancelled',
  'no_driver',
  'customer_cancelled',
  'trip_assigned',
  'trip_removed',
  'trip_cancelled',
  'trip_closed',
  // The trip's last news for the customer: it replaces "Your goods arrived".
  'trip_unpaid',
];

/** A driver has one load offer at a time: a new one replaces the last on the phone. */
export const NEW_LOAD_SLOT = 'new-load';

/** How a push is grouped and replaced on the phone. Every field is optional. */
export interface PushSlot {
  /**
   * A later push with the same id replaces this one: Apple's `apns-collapse-id` and
   * Android's `notification.tag`. At most 64 bytes (Apple's limit).
   */
  collapseId?: string;
  /** iPhone groups pushes with the same thread in Notification Centre (`aps.thread-id`). */
  threadId?: string;
  /**
   * Firebase keeps only the newest push with this key for a phone that is off or out of
   * signal (`android.collapse_key`). Firebase allows few such keys per phone at once, so
   * only the trip slot and the new-load slot use it.
   */
  offlineKey?: string;
}

/** "trip-TX-20512": the slot for every step of one trip. */
export const tripSlot = (trip: string) => `trip-${trip}`.slice(0, 64);

/**
 * Where a push goes on the phone:
 * - **trip steps** (driver found, arrived, started, at the drop-off, delivered, cancelled,
 *   no driver, given or taken away by staff): one slot per trip, `trip-<number>`, which
 *   replaces itself, groups on iPhone and keeps only the newest while the phone is off;
 * - **chat**: grouped per trip on iPhone (`chat-<number>`); each message keeps its own
 *   notification, so nothing the other person wrote is hidden;
 * - **new loads**: one slot per driver, `new-load`, so a new offer replaces one that ran out;
 * - **everything else** (fees, staff messages, complaints, campaigns): its own notification.
 *
 * The same notification sent again (a retry after an unclear answer) always replaces
 * itself: its id falls back to the notification's own dedupe key.
 */
export function pushSlotOf(
  kind: NotificationKind,
  trip: string | null | undefined,
  dedupeKey: string | null | undefined,
): PushSlot {
  const own = dedupeKey ? { collapseId: dedupeKey.slice(0, 64) } : {};
  if (kind === 'new_load')
    return { collapseId: NEW_LOAD_SLOT, threadId: NEW_LOAD_SLOT, offlineKey: NEW_LOAD_SLOT };
  if (!trip) return own;
  if (TRIP_SLOT_KINDS.includes(kind)) {
    const slot = tripSlot(trip);
    return { collapseId: slot, threadId: slot, offlineKey: slot };
  }
  if (kind === 'chat_message') return { ...own, threadId: `chat-${trip}`.slice(0, 64) };
  return own;
}
