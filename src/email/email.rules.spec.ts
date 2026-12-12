import { describe, expect, it } from 'vitest';
import { receiptEmail } from './email.rules.js';

describe('receipt email (D-100)', () => {
  it('greets by first name and says the trip, the day and the total', () => {
    const e = receiptEmail({
      name: 'Ama Owusu',
      trip: 'TX-20512',
      from: 'Abossey Okai',
      to: 'Tema',
      on: new Date('2027-09-30T10:00:00Z'),
      total: 1250,
    });
    expect(e.subject).toBe('Your TON X receipt for trip TX-20512');
    expect(e.text).toContain('Hello Ama,');
    expect(e.text).toContain('Abossey Okai to Tema, Thu 30 Sep');
    expect(e.text).toContain('Total paid: GH₵ 1,250');
    expect(e.text).toContain('turn off "Email receipts" in Settings');
  });

  it('says plain Hello without a name', () => {
    const e = receiptEmail({
      name: null,
      trip: 'TX-1',
      from: 'A',
      to: 'B',
      on: new Date('2026-12-14T00:00:00Z'),
      total: 5,
    });
    expect(e.text.startsWith('Hello,\n')).toBe(true);
  });
});
