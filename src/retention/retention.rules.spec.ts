import { complaintDeletesOn, COMPLAINT_KEEP_DAYS } from './retention.rules.js';

const at = (iso: string) => new Date(iso);

describe('complaintDeletesOn (D-088)', () => {
  const base = { finished: true, held: false, createdAt: at('2026-11-01T08:00:00Z') };

  it('is 21 days after the last status change or message, whichever is later', () => {
    expect(
      complaintDeletesOn({
        ...base,
        lastEventAt: at('2026-11-10T09:00:00Z'),
        lastMessageAt: at('2026-11-12T15:30:00Z'),
      }),
    ).toEqual(at('2026-12-03T15:30:00Z'));
    expect(COMPLAINT_KEEP_DAYS).toBe(21);
  });

  it('counts from when it was made when nothing happened since', () => {
    expect(complaintDeletesOn(base)).toEqual(at('2026-11-22T08:00:00Z'));
  });

  it('has no date while open or held', () => {
    expect(complaintDeletesOn({ ...base, finished: false })).toBeNull();
    expect(complaintDeletesOn({ ...base, held: true })).toBeNull();
  });
});
