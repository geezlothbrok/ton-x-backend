import {
  acceptedPctOf,
  completedPctOf,
  likedOf,
  pct,
  PRIORITY_ABOVE,
  scoreOf,
} from './score.rules.js';

describe('driver score rules (DScore)', () => {
  it('gives whole per cents, and null with nothing to count', () => {
    expect(pct(0, 0)).toBeNull();
    expect(pct(2, 3)).toBe(67);
    expect(pct(3, 3)).toBe(100);
  });

  it('rounds the rating to one decimal', () => {
    expect(scoreOf(4.8666)).toBe(4.9);
    expect(scoreOf(null)).toBeNull();
  });

  it('counts completed against cancelled by the driver', () => {
    expect(completedPctOf(0, 0)).toBeNull();
    expect(completedPctOf(9, 1)).toBe(90);
    expect(completedPctOf(0, 2)).toBe(0);
  });

  it('counts declined and expired offers against loads accepted, not withdrawn ones', () => {
    expect(acceptedPctOf([])).toBeNull();
    expect(acceptedPctOf([{ status: 'withdrawn', count: 4 }])).toBeNull();
    expect(
      acceptedPctOf([
        { status: 'accepted', count: 6 },
        { status: 'declined', count: 1 },
        { status: 'expired', count: 1 },
        { status: 'withdrawn', count: 5 },
        { status: 'pending', count: 1 },
      ]),
    ).toBe(75);
  });

  it('shows the three praise chips picked most, never unknown text', () => {
    expect(
      likedOf([
        { label: 'Polite', count: 3 },
        { label: 'Clean truck', count: 3 },
        { label: 'Careful with goods', count: 5 },
        { label: 'On time', count: 1 },
        { label: 'Call me on 024…', count: 9 },
      ]),
    ).toEqual([
      { label: 'Careful with goods', count: 5 },
      { label: 'Polite', count: 3 },
      { label: 'Clean truck', count: 3 },
    ]);
    expect(likedOf([{ label: 'Polite', count: 0 }])).toEqual([]);
  });

  it('promises no priority while dispatch does not use the rating', () => {
    expect(PRIORITY_ABOVE).toBeNull();
  });
});
