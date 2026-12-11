import { z } from 'zod';
import { DRIVER_LINKS, NOTIFICATION_ICONS } from './notification.rules.js';

const ICONS = z.enum(NOTIFICATION_ICONS).describe('Design system icon name');

/** Customer app list (CNotifications). */
export const customerNotificationView = z.object({
  id: z.string().describe('Also the event id push and the live channel use'),
  title: z.string(),
  subtitle: z.string(),
  icon: ICONS,
  at: z.string(),
  /** Seen in the list or tapped (D-084); the bell counts the unread ones. */
  read: z.boolean(),
  link: z
    .object({ pathname: z.string(), params: z.record(z.string(), z.string()).optional() })
    .optional(),
});

/** Driver app list (DNotifications). */
export const driverNotificationView = z.object({
  id: z.string(),
  icon: ICONS,
  title: z.string(),
  body: z.string(),
  at: z.string(),
  read: z.boolean(),
  link: z.enum(DRIVER_LINKS).nullable(),
  /** For a link to one thing, e.g. `{ id }` with `/support/complaints/[id]`. */
  params: z.record(z.string(), z.string()).optional(),
});

/** Mark as read (D-084): these ids, or all when `ids` is left out. */
export const readBody = z.object({
  ids: z.array(z.string().uuid()).min(1).max(50).optional(),
});
export type ReadBody = z.infer<typeof readBody>;

export const pushTokenBody = z.object({
  token: z.string().min(10).max(4096).describe('From the phone (Apple, Google or Expo)'),
  platform: z.enum(['ios', 'android']),
});
export type PushTokenBody = z.infer<typeof pushTokenBody>;

// ——— Admin Messages ———

export const AUDIENCES = ['drivers_online', 'all_drivers', 'all_customers', 'one'] as const;
export const CHANNELS = ['app', 'sms', 'both'] as const;

export const recipientsQuery = z.object({ to: z.string().max(64).optional() });

export const recipientsView = z.object({
  drivers_online: z.number().int(),
  all_drivers: z.number().int(),
  all_customers: z.number().int(),
  one: z
    .object({ id: z.string(), name: z.string(), role: z.enum(['driver', 'customer']) })
    .optional(),
});

export const sentMessageView = z.object({
  id: z.string(),
  audience: z.enum(AUDIENCES),
  audienceLabel: z.string(),
  channel: z.enum(CHANNELS),
  title: z.string(),
  body: z.string(),
  count: z.number().int(),
  by: z.string(),
  at: z.string(),
});

export const messageBody = z.object({
  audience: z.enum(AUDIENCES),
  to: z.string().max(64).optional().describe('The person, for `one`'),
  channel: z.enum(CHANNELS),
  title: z.string().max(200).describe('Up to 50 characters (checked by the server)'),
  body: z.string().max(2000).describe('Up to 500 characters (checked by the server)'),
  expectedCount: z.number().int().min(0).describe('How many people staff saw'),
});
export type MessageBody = z.infer<typeof messageBody>;
