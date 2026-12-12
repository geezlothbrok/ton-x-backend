import { describe, expect, it } from 'vitest';
import { fewAtOnce } from './few-at-once.js';

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('fewAtOnce', () => {
  it('runs every item, never more than the limit at once', async () => {
    let running = 0;
    let most = 0;
    const done: number[] = [];
    await fewAtOnce([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      running += 1;
      most = Math.max(most, running);
      await pause(n % 3 ? 2 : 6);
      running -= 1;
      done.push(n);
    });
    expect(done.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(most).toBe(3);
  });

  it('keeps going when one fails, and handles nothing to do', async () => {
    const done: number[] = [];
    await fewAtOnce([1, 2, 3], 2, async (n) => {
      if (n === 1) throw new Error('no');
      await pause(1);
      done.push(n);
    });
    expect(done.sort()).toEqual([2, 3]);
    await expect(fewAtOnce([], 4, () => Promise.resolve())).resolves.toBeUndefined();
  });
});
