import { describe, expect, it } from 'vitest';
import { NotificationKind } from '../generated/prisma/enums.js';
import { apnsHeaders, apnsPayload } from './apns.js';
import { fcmMessage } from './fcm.js';
import {
  chatMessage,
  customerCancelled,
  driverArrived,
  driverCancelled,
  noDriver,
  pushSlotOf,
  pushStyleOf,
  TRIP_SLOT_KINDS,
  tripAccepted,
  tripAssigned,
  tripDelivered,
  tripRemoved,
  tripSlot,
  tripStarted,
  type Draft,
} from './notification.rules.js';
import type { PushMessage } from './push.js';

const TRIP = 'TX-20512';

/** The message the delivery service builds for one notification (delivery.service.ts). */
function messageFor(
  kind: NotificationKind,
  trip: string | null,
  dedupeKey: string | null,
): PushMessage {
  return {
    title: 'Title',
    body: 'Body',
    eventId: 'notification:n1',
    data: { eventId: 'notification:n1', kind },
    ...pushStyleOf(kind, { sound: true, vibration: true }),
    expiresAt: null,
    ...pushSlotOf(kind, trip, dedupeKey),
  };
}

/** What Apple and Firebase are sent for it: the headers and payload fields that group it. */
function onThePhone(m: PushMessage) {
  const apns = { headers: apnsHeaders('customer', m), aps: apnsPayload(m).aps };
  const android = fcmMessage('token', m).message.android;
  return {
    appleCollapse: apns.headers['apns-collapse-id'],
    appleThread: (apns.aps as Record<string, unknown>)['thread-id'],
    androidTag: android.notification.tag,
    androidCollapseKey: android.collapse_key,
  };
}

describe('one notification slot per trip (Spec §21)', () => {
  it.each(TRIP_SLOT_KINDS)('%s replaces the trip’s last push on both phones', (kind) => {
    expect(onThePhone(messageFor(kind, TRIP, `${kind}:b1`))).toEqual({
      appleCollapse: 'trip-TX-20512',
      appleThread: 'trip-TX-20512',
      androidTag: 'trip-TX-20512',
      androidCollapseKey: 'trip-TX-20512',
    });
  });

  it('keeps each chat message, grouped per trip on iPhone', () => {
    expect(onThePhone(messageFor('chat_message', TRIP, 'chat:m1'))).toEqual({
      // A retry of the same message replaces itself; another message does not.
      appleCollapse: 'chat:m1',
      appleThread: 'chat-TX-20512',
      androidTag: 'chat:m1',
      androidCollapseKey: undefined,
    });
  });

  it('lets a new load replace the last one for that driver', () => {
    expect(onThePhone(messageFor('new_load', null, 'offer:o1'))).toEqual({
      appleCollapse: 'new-load',
      appleThread: 'new-load',
      androidTag: 'new-load',
      androidCollapseKey: 'new-load',
    });
  });

  const others = Object.values(NotificationKind).filter(
    (k) => k !== 'new_load' && k !== 'chat_message' && !TRIP_SLOT_KINDS.includes(k),
  );
  it.each(others)('%s keeps its own notification', (kind) => {
    expect(onThePhone(messageFor(kind, null, `${kind}:x1`))).toEqual({
      appleCollapse: `${kind}:x1`,
      appleThread: undefined,
      androidTag: `${kind}:x1`,
      // Firebase allows few collapse keys per phone: only the trip and new-load slots.
      androidCollapseKey: undefined,
    });
  });

  it('covers every kind', () => {
    expect(others.length + TRIP_SLOT_KINDS.length + 2).toBe(Object.values(NotificationKind).length);
  });

  it('sends nothing to group by when a trip kind has no trip or key', () => {
    expect(pushSlotOf('driver_arrived', null, null)).toEqual({});
    expect(onThePhone(messageFor('staff_message', null, null))).toEqual({
      appleCollapse: undefined,
      appleThread: undefined,
      androidTag: undefined,
      androidCollapseKey: undefined,
    });
  });

  it('stays within Apple’s 64-byte collapse id', () => {
    const long = `TX-${'9'.repeat(80)}`;
    expect(tripSlot(long)).toHaveLength(64);
    const m = messageFor('trip_started', long, null);
    expect(Buffer.byteLength(apnsHeaders('customer', m)['apns-collapse-id'])).toBe(64);
  });
});

describe('every trip notification names its trip', () => {
  const drafts: Draft[] = [
    tripAccepted({ trip: TRIP, driver: 'Kwame', truck: 'Kia Bongo', pickupAt: null }),
    tripAccepted({ trip: TRIP, driver: 'Kwame', truck: 'Kia Bongo', pickupAt: new Date() }),
    driverArrived({ trip: TRIP, driver: 'Kwame', plate: 'GR 1234-24', at: 'pickup' }),
    driverArrived({ trip: TRIP, driver: 'Kwame', plate: null, at: 'dropoff' }),
    tripStarted({ trip: TRIP, driver: 'Kwame', from: 'Kaneshie', to: 'Tema' }),
    tripDelivered({ trip: TRIP, place: 'Tema' }),
    driverCancelled({ trip: TRIP, driver: 'Kwame' }),
    noDriver({ trip: TRIP }),
    customerCancelled({ trip: TRIP, customer: 'Ama' }),
    tripAssigned({ trip: TRIP, pickup: 'Kaneshie', dropoff: 'Tema' }),
    tripRemoved({ trip: TRIP }),
    chatMessage({ trip: TRIP, from: 'Ama', text: 'At the gate', to: 'driver' }),
    chatMessage({ trip: TRIP, from: 'Kwame', text: 'Coming', to: 'customer' }),
  ];
  it.each(drafts.map((d) => [d.kind, d] as const))('%s', (_kind, d) => {
    expect(d.trip).toBe(TRIP);
  });
});
