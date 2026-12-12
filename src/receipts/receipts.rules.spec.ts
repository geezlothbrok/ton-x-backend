import { createHmac } from 'node:crypto';
import { cedis, duration, receiptPdf, when } from './receipt.pdf.js';
import { readReceiptToken, receiptToken } from './receipts.rules.js';

const sign = (p: string) => createHmac('sha256', 'k').update(p).digest('hex');
const check = (p: string, s: string) => sign(p) === s;
const now = new Date('2026-12-11T20:00:00Z');
const e = now.getTime() / 1000 + 300;

describe('receipt links', () => {
  it('reads back a fresh token and refuses changed or old ones', () => {
    const t = receiptToken({ u: 'user-1', t: 'TX-20533', e }, sign);
    expect(readReceiptToken(t, check, now)).toEqual({ u: 'user-1', t: 'TX-20533', e });
    expect(readReceiptToken(t, check, new Date((e + 1) * 1000))).toBeNull();
    const [p, s] = t.split('.') as [string, string];
    const other = Buffer.from(JSON.stringify({ u: 'user-2', t: 'TX-20533', e })).toString(
      'base64url',
    );
    expect(readReceiptToken(`${other}.${s}`, check, now)).toBeNull();
    expect(readReceiptToken(`${p}.${'0'.repeat(64)}`, check, now)).toBeNull();
    expect(readReceiptToken('abc', check, now)).toBeNull();
  });

  it('refuses a signed payload that is not a claim', () => {
    const p = Buffer.from('{"u":1}').toString('base64url') + 'xxxxxxxx';
    expect(readReceiptToken(`${p}.${sign(p)}`, check, now)).toBeNull();
  });
});

describe('receipt wording', () => {
  it('writes money, times and durations as the apps do', () => {
    expect(cedis(134)).toBe('GH₵ 134');
    expect(cedis(1302.5)).toBe('GH₵ 1,302.50');
    expect(when(new Date('2026-12-11T20:25:00Z'))).toBe('11 Dec 2026, 8:25 PM');
    expect(duration(18)).toBe('18 min');
    expect(duration(65)).toBe('1 h 5 min');
    expect(duration(120)).toBe('2 h');
  });
});

describe('receipt PDF', () => {
  it('draws straight lines between the places when there is no track', async () => {
    const pdf = await receiptPdf({
      trip: 'TX-1',
      status: 'cancelled',
      bookedAt: new Date('2026-12-11T10:00:00Z'),
      issuedAt: new Date('2026-12-11T10:05:00Z'),
      customer: 'Test',
      driver: 'Former driver',
      truck: { name: 'Mini truck', plate: 'GT 1-24', image: 'no-such-picture' },
      places: [
        { title: 'A', subtitle: 'Accra', lat: 5.6, lng: -0.2 },
        { title: 'B', subtitle: 'Tema', lat: 5.62, lng: -0.1 },
        { title: 'C', subtitle: 'Tema', lat: 5.61, lng: -0.05 },
        { title: 'D', subtitle: 'Ashaiman', lat: 5.69, lng: -0.03 },
      ],
      path: [],
      distanceKm: 20,
      durationMin: 45,
      goods: { kind: 'Food', weight: 'under 1 tonne', helpers: 2 },
      total: 0,
      waitingFee: 0,
      discount: 0,
      discountLabel: 'Discount',
      cancelFee: 0,
      lateFee: 0,
    });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });
});
