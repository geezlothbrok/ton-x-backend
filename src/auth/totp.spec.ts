import { base32, counterAt, matchTotp, otpauthUri, totpAt } from './totp.js';

// RFC 6238 appendix B test secret for SHA-1.
const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');

describe('TOTP', () => {
  it.each([
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
  ])('matches the RFC 6238 test value at %i seconds', (sec, expected) => {
    expect(totpAt(RFC_SECRET, counterAt(sec * 1000), 8)).toBe(expected);
  });

  it('encodes base32 as authenticator apps expect (RFC 4648)', () => {
    expect(base32(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32(RFC_SECRET)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  });

  it('accepts the current code and one step either side, nothing older', () => {
    const now = 1_765_000_000_000;
    const step = counterAt(now);
    expect(matchTotp(RFC_SECRET, totpAt(RFC_SECRET, step), now)).toBe(step);
    expect(matchTotp(RFC_SECRET, totpAt(RFC_SECRET, step - 1), now)).toBe(step - 1);
    expect(matchTotp(RFC_SECRET, totpAt(RFC_SECRET, step + 1), now)).toBe(step + 1);
    expect(matchTotp(RFC_SECRET, totpAt(RFC_SECRET, step - 2), now)).toBeNull();
    expect(matchTotp(RFC_SECRET, '12345', now)).toBeNull();
  });

  it('builds the otpauth link for the QR code', () => {
    expect(otpauthUri(RFC_SECRET, 'ama@tonx.example')).toBe(
      'otpauth://totp/TON%20X%3Aama%40tonx.example?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=TON%20X&algorithm=SHA1&digits=6&period=30',
    );
  });
});
