import { photoTypeOf } from './photo.js';

describe('photoTypeOf', () => {
  it('recognises JPEG and PNG from their first bytes', () => {
    expect(photoTypeOf(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0]))).toBe('image/jpeg');
    expect(photoTypeOf(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      'image/png',
    );
  });

  it('refuses anything else, whatever its name or claimed type', () => {
    expect(photoTypeOf(new TextEncoder().encode('%PDF-1.7'))).toBeNull();
    expect(
      photoTypeOf(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg">')),
    ).toBeNull();
    expect(photoTypeOf(new Uint8Array([0xff, 0xd8]))).toBeNull();
    expect(photoTypeOf(new Uint8Array())).toBeNull();
  });
});
