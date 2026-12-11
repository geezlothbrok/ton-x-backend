import { randomInt } from 'node:crypto';

/**
 * "Invite friends" (CInvite). No reward rule is decided, so a code earns nothing yet: it is
 * a stable, unguessable code per customer, and the inviter sees how many people joined
 * with it and how many of them had a first delivery.
 */

/** Upper-case letters and digits without look-alikes (no 0/O, 1/I/L). 31 characters. */
export const INVITE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
/** 31^8 ≈ 850 billion codes; wrong guesses are limited per person (INVITE_TRIES_PER_HOUR). */
export const INVITE_CODE_LENGTH = 8;
/** Codes a person may type in an hour (right or wrong), so codes cannot be guessed. */
export const INVITE_TRIES_PER_HOUR = 10;

/** A new random code. `pick` is for tests. */
export function newInviteCode(pick: (max: number) => number = randomInt): string {
  let code = '';
  for (let i = 0; i < INVITE_CODE_LENGTH; i++)
    code += INVITE_ALPHABET[pick(INVITE_ALPHABET.length)];
  return code;
}

const VALID = new RegExp(`^[${INVITE_ALPHABET}]{${INVITE_CODE_LENGTH}}$`);

/**
 * What a person typed, as stored: upper-case, without spaces or dashes ("k7qm-4xpa" →
 * "K7QM4XPA"). Null when it cannot be a code, so the database is not asked.
 */
export function tidyInviteCode(raw: string): string | null {
  const code = raw.toUpperCase().replace(/[\s-]/g, '');
  return VALID.test(code) ? code : null;
}

/** Statuses that mean the friend's goods were delivered. */
export const DELIVERED_STATUSES = ['delivered', 'completed'] as const;
