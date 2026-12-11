/**
 * Notification rules (D-056), kept apart from the database so they can be tested alone.
 */
import type { NotificationKind, NotificationTopic } from '../generated/prisma/client.js';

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
};

/** Where a notification opens in each app. */
export interface Link {
  pathname: string;
  params?: Record<string, string>;
}

/** Screens the driver app can open from its list. */
export const DRIVER_LINKS = ['/account/documents', '/earnings', '/fees', '/', '/rules'] as const;
export type DriverLink = (typeof DRIVER_LINKS)[number];

export const driverLinkOf = (link: unknown): DriverLink | null => {
  const p = (link as Link | null)?.pathname;
  return (DRIVER_LINKS as readonly string[]).includes(p ?? '') ? (p as DriverLink) : null;
};

/** "Mon 14 Dec" (Ghana time = UTC). */
export const shortDay = (d: Date) =>
  d.toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });

/** "8:00 AM" (Ghana time = UTC). */
export const clockOf = (d: Date) =>
  d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });

/** "GH₵ 14.70" or "GH₵ 15". */
export const money = (cedis: number) => `GH₵ ${Number.isInteger(cedis) ? cedis : cedis.toFixed(2)}`;

/** Icons a notification can show (names from the design system). */
export const NOTIFICATION_ICONS = ['bell', 'box', 'cash', 'check', 'mega', 'truck'] as const;
export type NotificationIcon = (typeof NOTIFICATION_ICONS)[number];
export const iconOf = (icon: string): NotificationIcon =>
  (NOTIFICATION_ICONS as readonly string[]).includes(icon) ? (icon as NotificationIcon) : 'bell';

export interface Draft {
  kind: NotificationKind;
  title: string;
  body: string;
  icon: NotificationIcon;
  link: Link | null;
}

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

export const tripAccepted = (t: {
  trip: string;
  driver: string;
  truck: string;
  pickupAt: Date | null;
}): Draft => ({
  kind: 'trip_accepted',
  title: t.pickupAt ? `Booking confirmed for ${clockOf(t.pickupAt)}` : `${t.driver} is on the way`,
  body: t.pickupAt ? `${shortDay(t.pickupAt)}, ${t.truck}` : `Trip ${t.trip}`,
  icon: t.pickupAt ? 'box' : 'truck',
  link: { pathname: '/trips/[id]', params: { id: t.trip } },
});

export const tripDelivered = (t: { trip: string; place: string }): Draft => ({
  kind: 'trip_delivered',
  title: `Your goods arrived in ${t.place}`,
  body: `Trip ${t.trip}`,
  icon: 'check',
  link: { pathname: '/trips/[id]', params: { id: t.trip } },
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
