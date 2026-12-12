import { ukDate } from '../common/dates.js';

const money = (cedis: number) => `GH₵ ${cedis.toLocaleString('en-GB')}`;

/**
 * The receipt email after a completed trip (D-100, wording for approval). Plain text: it
 * reads the same in every mail app and is less likely to be taken for spam.
 */
export function receiptEmail(r: {
  name: string | null;
  trip: string;
  from: string;
  to: string;
  on: Date;
  total: number;
}): { subject: string; text: string } {
  const first = r.name?.trim().split(/\s+/)[0];
  const day = ukDate(r.on, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  return {
    subject: `Your TON X receipt for trip ${r.trip}`,
    text: [
      first ? `Hello ${first},` : 'Hello,',
      '',
      `Thank you for moving with TON X. The receipt for trip ${r.trip} is attached.`,
      '',
      `${r.from} to ${r.to}, ${day}`,
      `Total paid: ${money(r.total)}`,
      '',
      'To stop these emails, turn off "Email receipts" in Settings in the TON X app.',
      '',
      'TON X',
    ].join('\n'),
  };
}
