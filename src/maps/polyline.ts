import { metresBetween, type LatLng } from './geo.js';

/**
 * Road lines (D-076): Google's encoded polyline format (5 decimal places, the format of
 * the Routes API's `polyline.encodedPolyline`), and the few measurements the trip views
 * need on a line: the point nearest the truck, what is left after it, and its length.
 * Pure functions, unit-tested on their own.
 */

/** Coordinates → encoded polyline (precision 5). */
export function encodePolyline(points: LatLng[]): string {
  let out = '';
  let lastLat = 0;
  let lastLng = 0;
  const put = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    out += String.fromCharCode(n + 63);
  };
  for (const p of points) {
    const lat = Math.round(p.latitude * 1e5);
    const lng = Math.round(p.longitude * 1e5);
    put(lat - lastLat);
    put(lng - lastLng);
    lastLat = lat;
    lastLng = lng;
  }
  return out;
}

/** Encoded polyline → coordinates; an empty list when the text is not a polyline. */
export function decodePolyline(encoded: string): LatLng[] {
  const points: LatLng[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  const next = (): number | undefined => {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (index >= encoded.length) return undefined;
      const b = encoded.charCodeAt(index++) - 63;
      if (b < 0 || b > 63) return undefined;
      result |= (b & 0x1f) << shift;
      shift += 5;
      if (b < 0x20) break;
      if (shift > 30) return undefined;
    }
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (index < encoded.length) {
    const dLat = next();
    const dLng = next();
    if (dLat === undefined || dLng === undefined) return [];
    lat += dLat;
    lng += dLng;
    points.push({ latitude: lat / 1e5, longitude: lng / 1e5 });
  }
  return points;
}

/** Where a point meets a line: the closest spot on it, and how far along the line that is. */
export interface OnLine {
  /** The segment the spot is on: from `line[index]` to `line[index + 1]`. */
  index: number;
  /** The closest spot on the line. */
  point: LatLng;
  /** Metres from the point to that spot. */
  offM: number;
  /** Metres along the line from its start to the spot. */
  alongM: number;
}

/**
 * The spot on `line` closest to `p`. Segments are short (a road route), so each is measured
 * on a flat local projection around `p`, which is exact to well under a metre in Ghana.
 * Null for a line with fewer than two points.
 */
export function nearestOnLine(line: LatLng[], p: LatLng): OnLine | null {
  if (line.length < 2) return null;
  const mPerLat = 111_320;
  const mPerLng = 111_320 * Math.cos((p.latitude * Math.PI) / 180);
  const xy = (q: LatLng) => ({
    x: (q.longitude - p.longitude) * mPerLng,
    y: (q.latitude - p.latitude) * mPerLat,
  });
  let best: OnLine | null = null;
  let along = 0;
  for (let i = 0; i < line.length - 1; i++) {
    const a = xy(line[i]);
    const b = xy(line[i + 1]);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    // p is the origin: the segment's closest spot to (0, 0).
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / len2));
    const x = a.x + t * dx;
    const y = a.y + t * dy;
    const off = Math.hypot(x, y);
    const segM = Math.sqrt(len2);
    // "<" keeps the earliest of two equally close spots (a road driven out and back).
    if (!best || off < best.offM - 0.01) {
      best = {
        index: i,
        point: {
          latitude: line[i].latitude + t * (line[i + 1].latitude - line[i].latitude),
          longitude: line[i].longitude + t * (line[i + 1].longitude - line[i].longitude),
        },
        offM: off,
        alongM: along + t * segM,
      };
    }
    along += segM;
  }
  return best;
}

/** What is left of `line` after the spot `at` (from the spot to the end). */
export function lineFrom(line: LatLng[], at: OnLine): LatLng[] {
  const rest = line.slice(at.index + 1);
  // The spot is the segment's end: do not repeat it.
  if (rest.length && metresBetween(rest[0], at.point) < 0.5) return rest;
  return [at.point, ...rest];
}

/** A line's length in metres. */
export function lineLengthM(line: LatLng[]): number {
  let m = 0;
  for (let i = 1; i < line.length; i++) m += metresBetween(line[i - 1], line[i]);
  return m;
}
