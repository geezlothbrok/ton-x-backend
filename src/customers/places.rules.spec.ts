import { isOneEach, metresBetween, recentPlaces, type TripSpot } from './places.rules.js';

const spot = (id: string, lat: number, lng: number, title = id, subtitle = 'Accra'): TripSpot => ({
  id,
  title,
  subtitle,
  area: null,
  note: '',
  lat,
  lng,
});

describe('recent places', () => {
  it('measures short distances', () => {
    expect(metresBetween({ lat: 5.55, lng: -0.26 }, { lat: 5.55, lng: -0.26 })).toBe(0);
    const d = metresBetween({ lat: 5.55, lng: -0.26 }, { lat: 5.5501, lng: -0.26 });
    expect(d).toBeGreaterThan(10);
    expect(d).toBeLessThan(12);
  });

  it('keeps the newest of each place, at most five', () => {
    const spots = Array.from({ length: 8 }, (_, i) => spot(`s${i}`, 5.5 + i * 0.01, -0.2));
    expect(recentPlaces(spots, []).map((s) => s.id)).toEqual(['s0', 's1', 's2', 's3', 's4']);
    expect(recentPlaces(spots, [], 2)).toHaveLength(2);
  });

  it('leaves out saved places, the same spot twice and the same name twice', () => {
    const list = recentPlaces(
      [
        spot('home-again', 5.55001, -0.26001),
        spot('kasoa', 5.53, -0.42),
        spot('kasoa-again', 5.53005, -0.42005),
        spot('tema', 5.67, -0.0, 'Tema Harbour', 'Gate 2'),
        spot('tema-renamed', 5.68, -0.01, 'tema harbour', 'gate 2'),
        spot('kumasi', 6.69, -1.62),
      ],
      [{ lat: 5.55, lng: -0.26 }],
    );
    expect(list.map((s) => s.id)).toEqual(['kasoa', 'tema', 'kumasi']);
  });
});

describe('saved place kinds', () => {
  it('keeps one home and one work; shops, warehouses and saved places can be many', () => {
    expect(isOneEach('home')).toBe(true);
    expect(isOneEach('work')).toBe(true);
    expect(isOneEach('shop')).toBe(false);
    expect(isOneEach('warehouse')).toBe(false);
    expect(isOneEach('saved')).toBe(false);
  });
});
