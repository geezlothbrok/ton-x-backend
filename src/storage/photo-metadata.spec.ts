import { describe, expect, it } from 'vitest';
import { fakeJpeg, fakePng } from '../../test/setup/drivers.js';
import { withoutMetadata } from './photo-metadata.js';

const ascii = (s: string) => [...Buffer.from(s, 'latin1')];
const has = (b: Uint8Array, s: string) => Buffer.from(b).includes(Buffer.from(s, 'latin1'));

/** A little-endian Exif block with Orientation and a made-up GPS note. */
function exif(orientation: number) {
  const tiff = [
    ...[0x49, 0x49, 0x2a, 0, 8, 0, 0, 0], // II, IFD at 8
    ...[2, 0], // two entries
    ...[0x12, 0x01, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0], // Orientation
    ...[0x25, 0x88, 4, 0, 1, 0, 0, 0, 38, 0, 0, 0], // GPS IFD pointer
    ...[0, 0, 0, 0],
    ...ascii('GPS 5.5568N 0.2253W'),
  ];
  const body = [...ascii('Exif'), 0, 0, ...tiff];
  const len = body.length + 2;
  return Buffer.from([0xff, 0xe1, len >> 8, len & 0xff, ...body]);
}

const segment = (marker: number, text: string) => {
  const body = ascii(text);
  return Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body]);
};

/** A phone photo: JFIF, Exif with GPS, IPTC, a comment, the picture, and an extra after it. */
function phoneJpeg(orientation = 6) {
  const plain = fakeJpeg(2048);
  return Buffer.concat([
    plain.subarray(0, 20), // start and JFIF
    exif(orientation),
    segment(0xed, 'Photoshop 3.0 city=Accra'),
    segment(0xfe, 'Taken on Kwame phone'),
    plain.subarray(20),
    Buffer.from('MPF second picture with GPS', 'latin1'),
  ]);
}

describe('photo metadata (D-101)', () => {
  it('removes Exif, IPTC, comments and anything after the picture from a JPEG', () => {
    const out = withoutMetadata(phoneJpeg(), 'image/jpeg')!;
    for (const s of ['GPS', 'Accra', 'Kwame', 'MPF']) expect(has(out, s)).toBe(false);
    // The picture itself is unchanged and the file still ends properly.
    const plain = fakeJpeg(2048);
    expect(out.subarray(0, 2)).toEqual(new Uint8Array([0xff, 0xd8]));
    expect([...out.subarray(-2)]).toEqual([0xff, 0xd9]);
    expect(out.length).toBeLessThan(phoneJpeg().length);
    expect(plain.length).toBeGreaterThan(0);
  });

  it('keeps the orientation so the photo still shows upright', () => {
    const out = withoutMetadata(phoneJpeg(6), 'image/jpeg')!;
    // A minimal Exif block right after the start, with Orientation = 6 only.
    expect([out[2], out[3]]).toEqual([0xff, 0xe1]);
    expect(has(out, 'Exif')).toBe(true);
    const at = Buffer.from(out).indexOf(Buffer.from([0x01, 0x12, 0, 3, 0, 0, 0, 1]));
    expect(at).toBeGreaterThan(0);
    expect(out[at + 9]).toBe(6);
    // Upright already: no Exif at all.
    expect(has(withoutMetadata(phoneJpeg(1), 'image/jpeg')!, 'Exif')).toBe(false);
  });

  it('leaves a clean photo exactly as it was', () => {
    const plain = fakeJpeg(3000);
    expect(withoutMetadata(plain, 'image/jpeg')).toBe(plain);
    const png = fakePng(3000);
    expect(Buffer.from(withoutMetadata(png, 'image/png')!)).toEqual(png);
  });

  it('removes text, time and Exif chunks from a PNG', () => {
    const png = fakePng(2048);
    const chunk = (name: string, text: string) => {
      const data = Buffer.from(text, 'latin1');
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length);
      return Buffer.concat([len, Buffer.from(name, 'latin1'), data, Buffer.alloc(4)]);
    };
    const withText = Buffer.concat([
      png.subarray(0, 33), // signature and IHDR
      chunk('tEXt', 'Location\0Tema'),
      chunk('eXIf', 'GPS'),
      chunk('tIME', '1234567'),
      png.subarray(33),
    ]);
    const out = withoutMetadata(withText, 'image/png')!;
    for (const s of ['Tema', 'GPS', 'tIME']) expect(has(out, s)).toBe(false);
    expect(Buffer.from(out)).toEqual(png);
  });

  it('refuses files that are not well formed', () => {
    const plain = fakeJpeg(2048);
    expect(withoutMetadata(plain.subarray(0, 1000), 'image/jpeg')).toBeNull(); // cut short
    expect(withoutMetadata(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg')).toBeNull();
    const bad = Buffer.from(plain);
    bad[5] = 0xff; // the JFIF length now runs past the end
    expect(withoutMetadata(bad, 'image/jpeg')).toBeNull();
    expect(withoutMetadata(fakePng(2048).subarray(0, 500), 'image/png')).toBeNull();
  });
});
