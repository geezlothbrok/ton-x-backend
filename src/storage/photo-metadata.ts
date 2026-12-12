/**
 * Removes what a photo says about where, when and on what it was taken, before it is
 * stored (D-101): GPS position, time, phone make and model, comments. The apps already
 * re-save photos without it; this is the server's own check, so a photo sent another way
 * (an old app, a script) is cleaned too. The picture itself is not touched.
 *
 * JPEG: the Exif/XMP (APP1) and IPTC (APP13) blocks and comments are dropped, and so is
 * anything after the end of the picture. The Exif "Orientation" is kept, in a new minimal
 * Exif block, so the photo still shows upright. Colour profiles (APP2) and the rest are kept.
 * PNG: the text, time and Exif chunks are dropped.
 *
 * Returns null when the file is not a well-formed JPEG or PNG (it is refused).
 */
export function withoutMetadata(bytes: Uint8Array, type: 'image/jpeg' | 'image/png') {
  return type === 'image/jpeg' ? cleanJpeg(bytes) : cleanPng(bytes);
}

const APP1 = 0xe1;
const APP13 = 0xed;
const COM = 0xfe;
const SOS = 0xda;
const EOI = 0xd9;
const ORIENTATION = 0x0112;

function cleanJpeg(b: Uint8Array): Uint8Array | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  const parts: Uint8Array[] = [b.subarray(0, 2)];
  let orientation: number | null = null;
  let changed = false;
  let scans = 0;
  let i = 2;
  for (;;) {
    if (i + 1 >= b.length || b[i] !== 0xff) return null;
    // Fill bytes before a marker.
    let marker = b[i + 1];
    while (marker === 0xff && i + 2 < b.length) marker = b[++i + 1];
    if (marker === EOI) {
      if (!scans) return null; // no picture data at all
      parts.push(b.subarray(i, i + 2));
      // Anything after the end (some phones add more pictures there) is not kept.
      if (i + 2 < b.length) changed = true;
      break;
    }
    if (marker >= 0xd0 && marker <= 0xd7) return null; // restart markers only inside a scan
    if (i + 3 >= b.length) return null;
    const len = (b[i + 2] << 8) | b[i + 3];
    if (len < 2 || i + 2 + len > b.length) return null;
    const segment = b.subarray(i, i + 2 + len);
    i += 2 + len;
    if (marker === APP1 || marker === APP13 || marker === COM) {
      changed = true;
      if (marker === APP1) orientation ??= orientationOf(segment.subarray(4));
      continue;
    }
    parts.push(segment);
    if (marker === SOS) {
      // The picture data runs to the next marker that is not a stuffed 0xFF or a restart.
      scans += 1;
      const start = i;
      while (
        i + 1 < b.length &&
        !(b[i] === 0xff && b[i + 1] !== 0 && (b[i + 1] < 0xd0 || b[i + 1] > 0xd7))
      )
        i += 1;
      if (i + 1 >= b.length) return null; // no end of picture
      parts.push(b.subarray(start, i));
    }
  }
  if (!changed) return b;
  if (orientation && orientation !== 1) parts.splice(1, 0, exifWithOrientation(orientation));
  return concat(parts);
}

/** The Orientation tag (1–8) of an Exif APP1 block, if it has one. */
function orientationOf(p: Uint8Array): number | null {
  const exif = [0x45, 0x78, 0x69, 0x66, 0, 0]; // "Exif\0\0"
  if (p.length < 14 || !exif.every((c, k) => p[k] === c)) return null;
  const t = p.subarray(6);
  const little = t[0] === 0x49 && t[1] === 0x49;
  if (!little && !(t[0] === 0x4d && t[1] === 0x4d)) return null;
  const u16 = (o: number) => (little ? t[o] | (t[o + 1] << 8) : (t[o] << 8) | t[o + 1]);
  const u32 = (o: number) =>
    little
      ? (t[o] | (t[o + 1] << 8) | (t[o + 2] << 16) | (t[o + 3] << 24)) >>> 0
      : ((t[o] << 24) | (t[o + 1] << 16) | (t[o + 2] << 8) | t[o + 3]) >>> 0;
  const ifd = u32(4);
  if (ifd + 2 > t.length) return null;
  const count = u16(ifd);
  for (let k = 0; k < count; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > t.length) return null;
    if (u16(e) === ORIENTATION) {
      const v = u16(e + 8);
      return v >= 1 && v <= 8 ? v : null;
    }
  }
  return null;
}

/** A minimal Exif block with only the Orientation tag (big-endian TIFF). */
function exifWithOrientation(v: number): Uint8Array {
  const body = [
    ...[0x45, 0x78, 0x69, 0x66, 0, 0], // "Exif\0\0"
    ...[0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8], // TIFF header, first IFD at 8
    ...[0, 1], // one entry
    ...[0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, v, 0, 0], // Orientation, SHORT, 1, value
    ...[0, 0, 0, 0], // no next IFD
  ];
  const len = body.length + 2;
  return new Uint8Array([0xff, APP1, len >> 8, len & 0xff, ...body]);
}

/** PNG chunks that carry text, times or Exif: never needed to show the picture. */
const PNG_DROP = new Set(['tEXt', 'zTXt', 'iTXt', 'tIME', 'eXIf']);

function cleanPng(b: Uint8Array): Uint8Array | null {
  if (b.length < 8) return null;
  const parts: Uint8Array[] = [b.subarray(0, 8)];
  let removed = false;
  let i = 8;
  let ended = false;
  while (i < b.length) {
    if (i + 12 > b.length) return null;
    const len = ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
    const end = i + 12 + len;
    if (end > b.length) return null;
    const name = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]);
    if (PNG_DROP.has(name)) removed = true;
    else parts.push(b.subarray(i, end));
    i = end;
    if (name === 'IEND') {
      ended = true;
      break;
    }
  }
  if (!ended) return null;
  return removed ? concat(parts) : b.subarray(0, i);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
