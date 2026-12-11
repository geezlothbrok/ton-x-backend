import { summaryOf } from '../audit/audit.summary.js';
import { proofOf, safeSignature, type ProofInput } from './trip-proof.js';

const t = (min: number) => new Date(Date.UTC(2026, 11, 11, 10, min));
const SIGNATURE = 'M10.0 20.0 L30.5 40.0 Q1,2 3,4 C1 2 3 4 5 6 Z M-1 -2';
const DROPOFF = { lat: 5.6698, lng: -0.0166 };

function input(over: Partial<ProofInput> = {}): ProofInput {
  return {
    id: 'TX-20501',
    booking: {
      status: 'completed',
      totalP: 25_000,
      loadedAt: t(5),
      deliveredAt: t(40),
      receivedBy: 'Kwame Asante',
      signature: SIGNATURE,
      customerPaidAt: t(41),
      completedAt: t(42),
      cashCheckedAt: null,
      cashCheckedHow: null,
    },
    cashCheckedBy: null,
    events: [
      { kind: 'pin_wrong', at: t(3), queued: false, flag: null, data: null },
      { kind: 'loaded', at: t(5), queued: false, flag: null, data: { photos: 2 } },
      {
        kind: 'delivered',
        at: t(40),
        queued: false,
        flag: null,
        data: { receivedBy: 'Kwame Asante', position: { lat: 5.67, lng: -0.0166, accuracy: 8.4 } },
      },
    ],
    evidence: [
      // Sent "tied down" first: the proof still shows "on the truck" first.
      {
        id: 'e2',
        kind: 'loading_tied_down',
        takenAt: t(2),
        uploadedAt: t(6),
        storageKey: 'trips/b/e2.jpg',
      },
      {
        id: 'e1',
        kind: 'loading_on_truck',
        takenAt: t(4),
        uploadedAt: t(6),
        storageKey: 'trips/b/e1.jpg',
      },
      { id: 'e3', kind: 'delivery', takenAt: t(39), uploadedAt: null, storageKey: null },
    ],
    ratings: [
      {
        direction: 'customer_to_driver',
        stars: 5,
        tags: ['On time'],
        comment: 'Call him on 024 412 3456',
        review: 'held',
        createdAt: t(43),
      },
      {
        direction: 'driver_to_customer',
        stars: 4,
        tags: [],
        comment: '',
        review: 'none',
        createdAt: t(44),
      },
    ],
    dropoff: DROPOFF,
    trackPoint: null,
    links: new Map([
      ['trips/b/e1.jpg', 'https://files.test/e1'],
      ['trips/b/e2.jpg', 'https://files.test/e2'],
    ]),
    expiresAt: t(50),
    ...over,
  };
}

describe('proof of delivery (D-077)', () => {
  it('lists the loading photos in order, the PIN check and wrong PINs', () => {
    const p = proofOf(input());
    expect(p.loading).toEqual({
      photos: [
        {
          id: 'e1',
          kind: 'loading_on_truck',
          label: 'Goods on the truck',
          takenAt: t(4).toISOString(),
          receivedAt: t(6).toISOString(),
          url: 'https://files.test/e1',
        },
        {
          id: 'e2',
          kind: 'loading_tied_down',
          label: 'Load tied down',
          takenAt: t(2).toISOString(),
          receivedAt: t(6).toISOString(),
          url: 'https://files.test/e2',
        },
      ],
      pinCheckedAt: t(5).toISOString(),
      wrongPins: 1,
    });
    expect(p.expiresAt).toBe(t(50).toISOString());
  });

  it('shows a delivery photo still on its way without a link', () => {
    const p = proofOf(input());
    expect(p.delivery.photo).toEqual({
      id: 'e3',
      kind: 'delivery',
      label: 'Delivery photo',
      takenAt: t(39).toISOString(),
    });
  });

  it('returns the receiver and the signature exactly as stored', () => {
    const p = proofOf(input());
    expect(p.delivery).toMatchObject({
      deliveredAt: t(40).toISOString(),
      receivedBy: 'Kwame Asante',
      signature: SIGNATURE,
    });
    expect(p.delivery.signatureUnreadable).toBeUndefined();
  });

  it('never sends a stored signature that is not plain path data', () => {
    for (const bad of [
      '<svg onload="alert(1)"><path d="M1 1"/></svg>',
      'M1 1"/><script>alert(1)</script>',
      'M1 1 url(javascript:alert(1))',
      `M${'1 '.repeat(10_001)}`,
    ]) {
      expect(safeSignature(bad)).toBeNull();
      const p = proofOf(input({ booking: { ...input().booking, signature: bad } }));
      expect(p.delivery.signature).toBeUndefined();
      expect(p.delivery.signatureUnreadable).toBe(true);
    }
    expect(safeSignature(null)).toBeNull();
    const none = proofOf(input({ booking: { ...input().booking, signature: null } }));
    expect(none.delivery.signatureUnreadable).toBeUndefined();
  });

  it("places the delivery from the truck's track, else the phone, with metres to the pin", () => {
    const phone = proofOf(input()).delivery.position;
    expect(phone).toEqual({
      lat: 5.67,
      lng: -0.0166,
      accuracyM: 8,
      at: t(40).toISOString(),
      source: 'phone',
      metresFromDropoff: 22,
    });
    const track = proofOf(
      input({ trackPoint: { lat: 5.6698, lng: -0.0166, accuracyM: 12, recordedAt: t(39) } }),
    ).delivery.position;
    expect(track).toEqual({
      lat: 5.6698,
      lng: -0.0166,
      accuracyM: 12,
      at: t(39).toISOString(),
      source: 'track',
      metresFromDropoff: 0,
    });
    const none = proofOf(input({ events: [] })).delivery;
    expect(none.position).toBeUndefined();
  });

  it('gives both cash confirmations, staff checks and both ratings', () => {
    const p = proofOf(
      input({
        booking: { ...input().booking, cashCheckedAt: t(45), cashCheckedHow: 'momo' },
        cashCheckedBy: 'Ama Finance',
      }),
    );
    expect(p.cash).toEqual({
      amount: 250,
      customerPaidAt: t(41).toISOString(),
      driverConfirmedAt: t(42).toISOString(),
      staffChecked: { at: t(45).toISOString(), by: 'Ama Finance', how: 'momo' },
    });
    expect(p.ratings).toEqual({
      byCustomer: {
        stars: 5,
        tags: ['On time'],
        comment: 'Call him on 024 412 3456',
        review: 'held',
        at: t(43).toISOString(),
      },
      byDriver: { stars: 4, tags: [], review: 'none', at: t(44).toISOString() },
    });
  });

  it('shows a trip closed as not paid, and an offline start with its flag', () => {
    const p = proofOf(
      input({
        booking: {
          ...input().booking,
          status: 'disputed',
          completedAt: null,
          customerPaidAt: null,
        },
        events: [
          {
            kind: 'loaded',
            at: t(5),
            queued: true,
            flag: 'Started without internet with a wrong PIN',
            data: null,
          },
          { kind: 'no_pay_reported', at: t(41), queued: false, flag: 'x', data: null },
        ],
      }),
    );
    expect(p.loading).toMatchObject({
      pinQueued: true,
      pinFlag: 'Started without internet with a wrong PIN',
      wrongPins: 0,
    });
    expect(p.cash).toEqual({ amount: 250, notPaidReportedAt: t(41).toISOString(), unpaid: true });
  });

  it('is empty before the trip starts', () => {
    const p = proofOf(
      input({
        booking: {
          status: 'accepted',
          totalP: 25_000,
          loadedAt: null,
          deliveredAt: null,
          receivedBy: null,
          signature: null,
          customerPaidAt: null,
          completedAt: null,
          cashCheckedAt: null,
          cashCheckedHow: null,
        },
        events: [],
        evidence: [],
        ratings: [],
      }),
    );
    expect(p).toEqual({
      id: 'TX-20501',
      loading: { photos: [], wrongPins: 0 },
      delivery: {},
      cash: { amount: 250 },
      ratings: {},
      expiresAt: t(50).toISOString(),
    });
  });

  it('is described in the audit log', () => {
    expect(
      summaryOf({
        action: 'booking.proof_viewed',
        actorType: 'admin',
        actorId: 's1',
        resourceType: 'booking',
        resourceId: 'b1',
        resourceName: 'TX-20501',
        reason: null,
        changes: [{ field: 'files', label: 'Files', before: null, after: '3' }],
      }),
    ).toBe('Opened the proof of delivery of TX-20501 (3 photos)');
  });
});
