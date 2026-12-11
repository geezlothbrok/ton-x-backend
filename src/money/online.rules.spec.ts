import { hoursOnlineOf } from './online.rules.js';

const at = (iso: string) => new Date(iso);

describe('hoursOnlineOf (D-089)', () => {
  const from = at('2026-12-05T00:00:00Z');
  const now = at('2026-12-11T15:00:00Z');

  it('adds the stretches inside the window, to one decimal', () => {
    expect(
      hoursOnlineOf(
        [
          { startedAt: at('2026-12-06T08:00:00Z'), endedAt: at('2026-12-06T12:30:00Z') },
          { startedAt: at('2026-12-07T09:00:00Z'), endedAt: at('2026-12-07T09:20:00Z') },
        ],
        from,
        now,
      ),
    ).toBe(4.8);
  });

  it('cuts a stretch that started before the window, and counts an open one to now', () => {
    expect(
      hoursOnlineOf(
        [
          { startedAt: at('2026-12-04T22:00:00Z'), endedAt: at('2026-12-05T02:00:00Z') },
          { startedAt: at('2026-12-11T13:00:00Z'), endedAt: null },
        ],
        from,
        now,
      ),
    ).toBe(4);
  });

  it('is 0 with nothing recorded', () => {
    expect(hoursOnlineOf([], from, now)).toBe(0);
  });
});
