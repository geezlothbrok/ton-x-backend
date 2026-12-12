import { describe, expect, it } from 'vitest';
import { inTurn } from './in-turn.js';

describe('inTurn', () => {
  it('runs one step at a time and keeps the order of the results', async () => {
    let running = 0;
    let most = 0;
    const step =
      <T>(value: T, ms: number) =>
      async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((r) => setTimeout(r, ms));
        running -= 1;
        return value;
      };
    const [a, b, c] = await inTurn([step('a', 15), step(2, 1), step(true, 5)]);
    expect([a, b, c]).toEqual(['a', 2, true]);
    expect(most).toBe(1);
  });

  it('stops at the first failure', async () => {
    let after = false;
    await expect(
      inTurn([
        () => Promise.reject(new Error('no')),
        () => {
          after = true;
          return Promise.resolve(1);
        },
      ]),
    ).rejects.toThrow('no');
    expect(after).toBe(false);
  });
});
