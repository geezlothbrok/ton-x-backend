import {
  INVITE_ALPHABET,
  INVITE_CODE_LENGTH,
  newInviteCode,
  tidyInviteCode,
} from './referrals.rules.js';

describe('invite codes', () => {
  it('are 8 characters from an alphabet without look-alikes', () => {
    expect(INVITE_ALPHABET).toHaveLength(31);
    expect(INVITE_ALPHABET).not.toMatch(/[01ILO]/);
    for (let i = 0; i < 200; i++) {
      const code = newInviteCode();
      expect(code).toHaveLength(INVITE_CODE_LENGTH);
      expect(code).toMatch(/^[2-9A-HJKMNP-Z]{8}$/);
    }
  });

  it('come from the random source it is given', () => {
    expect(newInviteCode(() => 0)).toBe('22222222');
    expect(newInviteCode((max) => max - 1)).toBe('ZZZZZZZZ');
  });

  it('are random enough not to repeat', () => {
    const seen = new Set(Array.from({ length: 2000 }, () => newInviteCode()));
    expect(seen.size).toBe(2000);
  });

  it('are tidied as typed: case, spaces and dashes do not matter', () => {
    expect(tidyInviteCode('k7qm-4xpa')).toBe('K7QM4XPA');
    expect(tidyInviteCode(' K7QM 4XPA ')).toBe('K7QM4XPA');
  });

  it('refuse anything that cannot be a code', () => {
    expect(tidyInviteCode('')).toBeNull();
    expect(tidyInviteCode('K7QM4XP')).toBeNull();
    expect(tidyInviteCode('K7QM4XPAB')).toBeNull();
    expect(tidyInviteCode('K7QM4XP0')).toBeNull();
    expect(tidyInviteCode('AMA20')).toBeNull();
    expect(tidyInviteCode("K7QM4XP'")).toBeNull();
  });
});
