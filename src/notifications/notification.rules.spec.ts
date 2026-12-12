import { describe, expect, it } from 'vitest';
import {
  chatMessage,
  customerCancelled,
  driverArrived,
  driverCancelled,
  driverLinkOf,
  feeReceived,
  feeReminder,
  MAX_ATTEMPTS,
  money,
  nextTry,
  noDriver,
  PUSH_ONLY,
  pushStyleOf,
  TOPIC_OF,
  tripAccepted,
  tripAssigned,
  tripDelivered,
  tripRemoved,
  tripStarted,
  wants,
  wantsTexts,
  paperChecked,
  paperEnding,
  pickupReminder,
  driverPickupReminder,
  PIN_SLOT,
  tripCancelled,
} from './notification.rules.js';

const customer = { tripAlerts: true, textMessages: false, offers: false, general: true };
const driver = { tripUpdates: false, general: true, promotions: false };

describe('notification rules', () => {
  it('follows each app’s switches, and essential news cannot be turned off', () => {
    expect(wants('customer', 'trip', customer)).toBe(true);
    expect(wants('customer', 'promotions', customer)).toBe(false);
    expect(wants('customer', 'general', customer)).toBe(true);
    expect(wants('driver', 'trip', driver)).toBe(false);
    expect(wants('driver', 'general', driver)).toBe(true);
    expect(wants('driver', 'promotions', driver)).toBe(false);
    expect(wants('driver', 'essential', driver)).toBe(true);
    expect(wants('driver', 'essential', null)).toBe(true);
    expect(wants('customer', 'trip', null)).toBe(false);
  });

  it('texts customers only when they allow it; drivers always', () => {
    expect(wantsTexts('customer', customer)).toBe(false);
    expect(wantsTexts('customer', { ...customer, textMessages: true })).toBe(true);
    expect(wantsTexts('driver', driver)).toBe(true);
    expect(wantsTexts('driver', null)).toBe(false);
  });

  it('tries again after 30 s, 2 min, 10 min and 1 hour, then gives up', () => {
    const now = new Date('2026-12-14T08:00:00Z');
    const waits = [1, 2, 3, 4].map((n) => (nextTry(n, now)!.getTime() - now.getTime()) / 1000);
    expect(waits).toEqual([30, 120, 600, 3600]);
    expect(nextTry(MAX_ATTEMPTS, now)).toBeNull();
  });

  it('opens only screens the driver app has', () => {
    expect(driverLinkOf({ pathname: '/fees' })).toBe('/fees');
    expect(driverLinkOf({ pathname: '/trips/[id]' })).toBeNull();
    expect(driverLinkOf(null)).toBeNull();
  });

  it('writes amounts to the pesewa and days in Ghana time', () => {
    expect(money(14.7)).toBe('GH₵ 14.70');
    expect(money(15)).toBe('GH₵ 15');
    const due = new Date('2026-12-14T00:00:00Z');
    expect(
      feeReminder({ amount: 14.7, reference: 'TXD-0001', dueOn: due, late: true }),
    ).toMatchObject({
      title: 'Your TON X fees are late',
      body: 'GH₵ 14.70 was due on Mon 14 Dec. Pay it to go online again. Reference TXD-0001.',
      link: { pathname: '/fees' },
    });
    expect(feeReminder({ amount: 15, reference: 'TXD-0002', dueOn: due, late: false }).body).toBe(
      'GH₵ 15 is due on Mon 14 Dec. Reference TXD-0002.',
    );
    expect(feeReceived({ amount: 14.7, reference: 'TXD-0001' }).body).toBe(
      'We received GH₵ 14.70 for TXD-0001. Thank you.',
    );
  });

  it('says when a later booking is confirmed, or that the driver is coming now', () => {
    const later = tripAccepted({
      trip: 'TX-20510',
      driver: 'Kwame',
      truck: 'Kia Bongo',
      pickupAt: new Date('2026-12-14T08:00:00Z'),
    });
    expect(later).toMatchObject({
      title: 'Booking confirmed for 8:00 AM',
      body: 'Mon 14 Dec, Kia Bongo',
      link: { pathname: '/scheduled/[id]', params: { id: 'TX-20510' } },
    });
    const now = tripAccepted({
      trip: 'TX-20511',
      driver: 'Kwame',
      truck: 'Kia Bongo',
      pickupAt: null,
    });
    expect(now).toMatchObject({
      title: 'Kwame is on the way',
      body: 'Trip TX-20511',
      link: { pathname: '/trip/[id]', params: { id: 'TX-20511' } },
    });
    // D-092: a next load taken while the driver finishes a trip nearby.
    const next = { trip: 'TX-20512', driver: 'Kwame', truck: 'Kia Bongo', pickupAt: null };
    expect(tripAccepted({ ...next, finishing: 'trip' })).toMatchObject({
      title: 'Kwame is coming next',
      body: 'Finishing a trip nearby first. Trip TX-20512',
    });
    expect(tripAccepted({ ...next, finishing: 'offloading' }).body).toBe(
      'Offloading nearby first. Trip TX-20512',
    );
    expect(tripDelivered({ trip: 'TX-20511', place: 'Tema' }).title).toBe(
      'Your goods arrived in Tema',
    );
  });

  it('tells the customer each step of the trip (D-058)', () => {
    expect(
      driverArrived({ trip: 'TX-1', driver: 'Kwame', plate: 'GR 1234-24', at: 'pickup' }),
    ).toMatchObject({
      kind: 'driver_arrived',
      title: 'Kwame is at your pickup',
      body: 'Check the plate GR 1234-24, then give Kwame the loading PIN.',
      link: { pathname: '/trip/[id]', params: { id: 'TX-1' } },
    });
    expect(driverArrived({ trip: 'TX-1', driver: 'Kwame', plate: null, at: 'pickup' }).body).toBe(
      'Give Kwame the loading PIN.',
    );
    expect(
      driverArrived({ trip: 'TX-1', driver: 'Kwame', plate: null, at: 'dropoff' }),
    ).toMatchObject({ title: 'Kwame is at the drop-off', body: 'Trip TX-1' });
    expect(
      tripStarted({ trip: 'TX-1', driver: 'Kwame', from: 'Abossey Okai', to: 'Tema' }),
    ).toMatchObject({
      title: 'Your goods are on the way',
      body: 'Kwame left Abossey Okai for Tema.',
    });
    expect(driverCancelled({ trip: 'TX-1', driver: 'Kwame' }).title).toBe('Kwame cancelled');
    expect(noDriver({ trip: 'TX-1' })).toMatchObject({
      title: 'No driver is free right now',
      link: { pathname: '/no-driver', params: { id: 'TX-1' } },
    });
  });

  it('tells the driver when a trip is called off, given or taken away (D-058)', () => {
    expect(customerCancelled({ trip: 'TX-1', customer: 'Ama' })).toMatchObject({
      title: 'Ama cancelled the trip',
      link: { pathname: '/' },
    });
    // Cancelled at the pickup: the late fee comes off the driver's fees once paid (D-096).
    expect(customerCancelled({ trip: 'TX-1', customer: 'Ama', lateFee: 40 }).body).toBe(
      'Trip TX-1 is off. GH₵ 40 comes off your TON X fees once the customer pays it with their next trip. You can take new loads.',
    );
    expect(tripAssigned({ trip: 'TX-1', pickup: 'Kaneshie', dropoff: 'Tema' })).toMatchObject({
      body: 'Kaneshie to Tema, trip TX-1. Open TON X to start.',
      link: { pathname: '/trip' },
    });
    expect(tripRemoved({ trip: 'TX-1' }).link).toEqual({ pathname: '/' });
    for (const d of [
      customerCancelled({ trip: 'TX-1', customer: 'Ama' }),
      tripAssigned({ trip: 'TX-1', pickup: 'A', dropoff: 'B' }),
      tripRemoved({ trip: 'TX-1' }),
      chatMessage({ trip: 'TX-1', from: 'Ama', text: 'Hi', to: 'driver' }),
    ])
      expect(driverLinkOf(d.link)).not.toBeNull();
    // Losing or gaining a trip cannot be switched off.
    expect(TOPIC_OF.customer_cancelled).toBe('essential');
    expect(TOPIC_OF.trip_assigned).toBe('essential');
    expect(TOPIC_OF.trip_removed).toBe('essential');
  });

  it('sends chat with the sender’s name, cut to fit, to the right chat screen', () => {
    const long = 'a'.repeat(200);
    const toCustomer = chatMessage({ trip: 'TX-1', from: 'Kwame', text: long, to: 'customer' });
    expect(toCustomer.title).toBe('Kwame');
    expect(toCustomer.body).toHaveLength(140);
    expect(toCustomer.body.endsWith('…')).toBe(true);
    expect(toCustomer.link).toEqual({ pathname: '/trip/[id]/chat', params: { id: 'TX-1' } });
    expect(chatMessage({ trip: 'TX-1', from: 'Ama', text: 'Hi', to: 'driver' }).link).toEqual({
      pathname: '/trip/chat',
    });
  });

  it('keeps passing news out of the lists', () => {
    expect([...PUSH_ONLY].sort()).toEqual(
      ['chat_message', 'driver_arrived', 'new_load', 'trip_started'].sort(),
    );
  });

  it('gives each kind its sound and channel, and follows Sound and Vibration', () => {
    const on = { sound: true, vibration: true };
    expect(pushStyleOf('driver_arrived', on)).toEqual({
      sound: 'driver_arrived.wav',
      channelId: 'driver_arrived',
      timeSensitive: false,
    });
    expect(pushStyleOf('driver_cancelled', on).channelId).toBe('cancelled');
    expect(pushStyleOf('chat_message', on).channelId).toBe('chat');
    expect(pushStyleOf('trip_assigned', on)).toMatchObject({ channelId: 'new_load' });
    expect(pushStyleOf('new_load', on).timeSensitive).toBe(true);
    expect(pushStyleOf('trip_started', { sound: false, vibration: true })).toMatchObject({
      sound: null,
      channelId: 'quiet',
    });
    expect(pushStyleOf('trip_started', { sound: false, vibration: false }).channelId).toBe(
      'silent',
    );
  });
});

describe('paper notifications (D-087)', () => {
  const endsOn = new Date('2026-12-21T00:00:00.000Z');
  it('counts the days down, then says it has ended', () => {
    expect(paperEnding({ paper: 'Insurance', endsOn, daysLeft: 12 })).toMatchObject({
      kind: 'paper_ending',
      title: 'Your insurance ends in 12 days',
      body: 'It ends on Mon 21 Dec. Send a photo of the new one in My documents to keep driving.',
      icon: 'doc',
      link: { pathname: '/account/documents' },
    });
    expect(paperEnding({ paper: 'Driver licence', endsOn, daysLeft: 1 }).title).toBe(
      'Your driver licence ends tomorrow',
    );
    expect(paperEnding({ paper: 'Roadworthy', endsOn, daysLeft: -1 })).toMatchObject({
      title: 'Your roadworthy has ended',
      body: 'You cannot go online until TON X checks the new one. Send a photo of it in My documents.',
    });
  });
  it('tells the driver what staff decided on a new photo', () => {
    expect(paperChecked({ paper: 'Insurance', ok: true, endsOn })).toMatchObject({
      title: 'Your new insurance looks right',
      body: 'It ends on Mon 21 Dec 2026.',
      icon: 'check',
    });
    expect(
      paperChecked({ paper: 'Insurance', ok: false, message: 'x'.repeat(200) }).body,
    ).toHaveLength(140);
  });
});

describe('texts to callers booked by phone (D-098)', () => {
  const pickupAt = new Date('2026-12-18T10:00:00Z');
  const who = {
    trip: 'TX-20512',
    driver: 'Kwame Mensah',
    truck: 'Kia Bongo',
    plate: 'GR 1234-24',
    pickup: 'Abossey Okai',
    driverPhone: '+233245550142',
  };

  it('says who is coming, with the plate and the driver’s number', () => {
    expect(tripAccepted({ ...who, pickupAt: null }).text).toBe(
      'TON X: Kwame, Kia Bongo GR 1234-24 is coming for trip TX-20512 at Abossey Okai. Driver: 024 555 0142.',
    );
    expect(tripAccepted({ ...who, pickupAt }).text).toBe(
      'TON X: Kwame, Kia Bongo GR 1234-24 will pick up trip TX-20512 on Fri 18 Dec at 10:00 AM at Abossey Okai. Driver: 024 555 0142.',
    );
    expect(pickupReminder({ ...who, pickupAt }).text).toBe(
      'TON X: Kwame, Kia Bongo GR 1234-24 picks up trip TX-20512 at Abossey Okai at 10:00 AM. Driver: 024 555 0142.',
    );
  });

  it('leaves a place for the PIN at the pickup only, filled in when sent', () => {
    const at = driverArrived({ ...who, driver: 'Kwame', at: 'pickup' });
    expect(at.text).toBe(
      `TON X: Kwame is at Abossey Okai for trip TX-20512. Check the plate GR 1234-24, then give Kwame the loading PIN ${PIN_SLOT}.`,
    );
    expect(driverArrived({ ...who, driver: 'Kwame', at: 'dropoff' }).text).toBeUndefined();
  });

  it('every text starts with TON X and fits in two text messages', () => {
    const texts = [
      tripAccepted({ ...who, pickupAt }).text,
      pickupReminder({ ...who, pickupAt }).text,
      driverArrived({ ...who, at: 'pickup' }).text,
      driverCancelled({ trip: 'TX-20512', driver: 'Kwame' }).text,
      noDriver({ trip: 'TX-20512' }).text,
      tripCancelled({ trip: 'TX-20512', to: 'customer' }).text,
    ];
    for (const t of texts) {
      expect(t).toMatch(/^TON X: /);
      expect(t!.length).toBeLessThanOrEqual(306);
    }
    expect(tripCancelled({ trip: 'TX-1', to: 'driver' }).text).toBeUndefined();
    // The driver's reminder is an app alert only, opening the loads booked ahead.
    const forDriver = driverPickupReminder({ ...who, dropoff: 'Kaneshie', pickupAt });
    expect(forDriver).toMatchObject({
      body: 'Abossey Okai to Kaneshie, trip TX-20512. Head to the pickup in time.',
      link: { pathname: '/trips', params: { tab: 'ahead' } },
    });
    expect(forDriver.text).toBeUndefined();
    expect(driverLinkOf(forDriver.link)).toBe('/trips');
  });
});
