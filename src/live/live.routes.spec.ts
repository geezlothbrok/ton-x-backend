import { describe, expect, it } from 'vitest';
import { deliveriesFor, staffRooms, type LiveLookup } from './live.routes.js';

const look = (over: Partial<LiveLookup> = {}): LiveLookup => ({
  parties: () => Promise.resolve({ number: 20509, customerId: 'c1', driverId: 'd1' }),
  currentTrip: () => Promise.resolve(null),
  ...over,
});

describe('live routes', () => {
  it('tells the customer, every driver involved and staff about a trip change', async () => {
    const [d] = await deliveriesFor(
      { t: 'booking', id: 'e1', b: 'b1', k: 'driver_changed', actor: null, from: 'd0' },
      look(),
    );
    expect(d.type).toBe('trip.changed');
    expect(d.id).toBe('booking_event:e1');
    expect(d.rooms).toEqual(['customer:c1', 'driver:d1', 'driver:d0', 'staff:bookings']);
    expect(d.data).toEqual({ trip: 'TX-20509', event: 'driver_changed' });
  });

  it('still tells a driver who cancelled and is no longer on the booking', async () => {
    const [d] = await deliveriesFor(
      { t: 'booking', id: 'e2', b: 'b1', k: 'driver_cancelled', actor: 'd1' },
      look({ parties: () => Promise.resolve({ number: 1, customerId: 'c1', driverId: null }) }),
    );
    expect(d.rooms).toEqual(['customer:c1', 'driver:d1', 'staff:bookings']);
  });

  it('tells only the person a new notification is for, with the id its push carries', async () => {
    const [d] = await deliveriesFor(
      { t: 'note', id: 'n1', u: 'd1', a: 'driver', k: 'fee_reminder' },
      look(),
    );
    expect(d).toEqual({
      rooms: ['driver:d1'],
      type: 'notification.new',
      id: 'notification:n1',
      data: { id: 'n1', kind: 'fee_reminder' },
    });
    expect(
      await deliveriesFor({ t: 'note', id: 'n2', u: 's1', a: 'staff', k: 'staff_message' }, look()),
    ).toEqual([]);
  });

  it('sends nothing for a booking that is gone', async () => {
    const out = await deliveriesFor(
      { t: 'booking', id: 'e3', b: 'gone', k: 'cancelled' },
      look({ parties: () => Promise.resolve(null) }),
    );
    expect(out).toEqual([]);
  });

  it('rings only the driver offered the load, and ends it for them alone', async () => {
    const [n] = await deliveriesFor(
      { t: 'offer', id: 'o1', b: 'b1', d: 'd7', s: 'pending' },
      look(),
    );
    expect(n).toMatchObject({ type: 'offer.new', rooms: ['driver:d7'], data: { offerId: 'o1' } });
    const [e] = await deliveriesFor(
      { t: 'offer', id: 'o1', b: 'b1', d: 'd7', s: 'expired' },
      look(),
    );
    expect(e).toMatchObject({
      type: 'offer.ended',
      id: 'offer:o1:expired',
      data: { offerId: 'o1', status: 'expired' },
    });
  });

  it('sends a position to staff always and to the customer only during their trip', async () => {
    const pos = {
      t: 'pos' as const,
      d: 'd1',
      on: true,
      was: true,
      lat: 5.56,
      lng: -0.22,
      h: 90,
      at: '2026-12-10T21:00:00.000Z',
    };
    const free = await deliveriesFor(pos, look());
    expect(free.map((d) => d.type)).toEqual(['fleet.position']);
    const busy = await deliveriesFor(
      pos,
      look({ currentTrip: () => Promise.resolve({ number: 20509, customerId: 'c1' }) }),
    );
    expect(busy[1]).toMatchObject({
      type: 'trip.position',
      rooms: ['customer:c1'],
      data: { trip: 'TX-20509', lat: 5.56, lng: -0.22, heading: 90 },
    });
  });

  it('tells staff when a driver goes offline, with no position', async () => {
    const out = await deliveriesFor(
      { t: 'pos', d: 'd1', on: false, was: true, lat: null, lng: null, h: null, at: null },
      look(),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      type: 'fleet.changed',
      data: { driverId: 'd1', online: false },
    });
  });

  it('keeps chat news to the two people on the trip', async () => {
    const [d] = await deliveriesFor({ t: 'chat', id: 'm1', b: 'b1' }, look());
    expect(d).toMatchObject({ type: 'chat.message', rooms: ['customer:c1', 'driver:d1'] });
  });
  it('puts staff only in the rooms their permissions open', () => {
    expect(staffRooms([])).toEqual([]);
    expect(staffRooms(['bookings.view', 'complaints.view'])).toEqual([
      'staff:bookings',
      'staff:complaints',
    ]);
    expect(staffRooms(['support.view', 'support.change', 'live.view'])).toEqual([
      'staff:live',
      'staff:support',
    ]);
    // "Handle" without "See" opens nothing.
    expect(staffRooms(['complaints.handle', 'support.change'])).toEqual([]);
  });

  it('tells staff who may see complaints about a new one and a new message, by id only', async () => {
    const [n] = await deliveriesFor({ t: 'complaint', id: 'c1', k: 'new' }, look());
    expect(n).toEqual({
      rooms: ['staff:complaints'],
      type: 'complaint.new',
      id: 'complaint:c1',
      data: { complaintId: 'c1' },
    });
    const [m] = await deliveriesFor({ t: 'complaint', id: 'c1', k: 'message', m: 'm1' }, look());
    expect(m).toEqual({
      rooms: ['staff:complaints'],
      type: 'complaint.message',
      id: 'complaint_message:m1',
      data: { complaintId: 'c1' },
    });
    expect(await deliveriesFor({ t: 'complaint', id: 'c1', k: 'message' }, look())).toEqual([]);
  });

  it('tells staff who may see support about a person’s new message, by id only', async () => {
    const [d] = await deliveriesFor({ t: 'support', id: 'r1', m: 'm9' }, look());
    expect(d).toEqual({
      rooms: ['staff:support'],
      type: 'support.message',
      id: 'support_message:m9',
      data: { requestId: 'r1' },
    });
  });
});
