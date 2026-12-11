import { bearingDeg, metresBetween } from './geo.js';
import {
  decodePolyline,
  encodePolyline,
  lineFrom,
  lineLengthM,
  nearestOnLine,
} from './polyline.js';

// Google's own example (Encoded Polyline Algorithm Format).
const GOOGLE_EXAMPLE = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';
const GOOGLE_POINTS = [
  { latitude: 38.5, longitude: -120.2 },
  { latitude: 40.7, longitude: -120.95 },
  { latitude: 43.252, longitude: -126.453 },
];

/** An L-shaped road in Accra: 1 km east, then 1 km north (about). */
const A = { latitude: 5.55, longitude: -0.2 };
const B = { latitude: 5.55, longitude: -0.19097 };
const C = { latitude: 5.55904, longitude: -0.19097 };
const ROAD = [A, B, C];

describe('encoded polylines', () => {
  it('reads and writes Google’s example', () => {
    expect(decodePolyline(GOOGLE_EXAMPLE)).toEqual(GOOGLE_POINTS);
    expect(encodePolyline(GOOGLE_POINTS)).toBe(GOOGLE_EXAMPLE);
  });

  it('round-trips Ghana coordinates to 5 decimals', () => {
    const line = [
      { latitude: 5.60372, longitude: -0.18696 },
      { latitude: 5.6698, longitude: -0.0166 },
      { latitude: 6.68848, longitude: -1.62443 },
    ];
    expect(decodePolyline(encodePolyline(line))).toEqual(line);
  });

  it('gives nothing for text that is not a polyline', () => {
    expect(decodePolyline('')).toEqual([]);
    expect(decodePolyline('_p~iF~ps|U_')).toEqual([]);
    expect(decodePolyline(' \u0001')).toEqual([]);
  });
});

describe('the spot on the road nearest the truck', () => {
  it('projects onto the closest segment and measures how far along it is', () => {
    // 30 m south of the first segment, 400 m along it.
    const truck = { latitude: 5.55 - 30 / 111_320, longitude: -0.2 + 400 / 110_800 };
    const near = nearestOnLine(ROAD, truck)!;
    expect(near.index).toBe(0);
    expect(near.offM).toBeGreaterThan(29);
    expect(near.offM).toBeLessThan(31);
    expect(near.alongM).toBeGreaterThan(395);
    expect(near.alongM).toBeLessThan(405);
    expect(near.point.latitude).toBeCloseTo(5.55, 6);
  });

  it('finds the second segment after the corner', () => {
    const truck = { latitude: 5.555, longitude: -0.1908 };
    const near = nearestOnLine(ROAD, truck)!;
    expect(near.index).toBe(1);
    expect(near.offM).toBeLessThan(25);
    expect(near.alongM).toBeGreaterThan(lineLengthM([A, B]));
  });

  it('stops at the ends of the line', () => {
    const before = { latitude: 5.55, longitude: -0.21 };
    expect(nearestOnLine(ROAD, before)!.point).toEqual(A);
    expect(nearestOnLine(ROAD, before)!.alongM).toBe(0);
    expect(nearestOnLine([A], before)).toBeNull();
  });

  it('keeps the earlier spot on a road driven out and back', () => {
    const outAndBack = [A, B, A];
    const truck = { latitude: 5.5501, longitude: -0.195 };
    expect(nearestOnLine(outAndBack, truck)!.index).toBe(0);
  });
});

describe('what is left of the road', () => {
  it('starts at the spot and keeps the rest of the line', () => {
    const near = nearestOnLine(ROAD, { latitude: 5.5501, longitude: -0.195 })!;
    const rest = lineFrom(ROAD, near);
    expect(rest).toHaveLength(3);
    expect(rest[0]).toEqual(near.point);
    expect(rest.slice(1)).toEqual([B, C]);
    // Shorter than the whole road by how far along the truck is.
    expect(lineLengthM(rest)).toBeCloseTo(lineLengthM(ROAD) - near.alongM, -1);
  });

  it('does not repeat a corner the truck is on', () => {
    const near = nearestOnLine(ROAD, B)!;
    expect(lineFrom(ROAD, near)).toEqual([B, C]);
  });

  it('measures lines in metres', () => {
    expect(lineLengthM(ROAD)).toBeGreaterThan(1990);
    expect(lineLengthM(ROAD)).toBeLessThan(2010);
    expect(lineLengthM([A])).toBe(0);
  });
});

describe('bearings', () => {
  it('gives compass degrees, as phones give a heading', () => {
    expect(bearingDeg(A, B)).toBe(90);
    expect(bearingDeg(B, C)).toBe(0);
    expect(bearingDeg(C, B)).toBe(180);
    expect(bearingDeg(B, A)).toBe(270);
    expect(bearingDeg(A, C)).toBe(45);
  });

  it('measures metres', () => {
    expect(metresBetween(A, B)).toBeGreaterThan(995);
    expect(metresBetween(A, B)).toBeLessThan(1005);
  });
});
