import { oneRunAtATime } from './one-run.js';

describe('oneRunAtATime', () => {
  it('runs once more for calls made while a run is going, never two at once', async () => {
    let active = 0;
    let most = 0;
    let runs = 0;
    const release: (() => void)[] = [];
    const run = oneRunAtATime(async () => {
      active++;
      most = Math.max(most, active);
      runs++;
      await new Promise<void>((r) => release.push(r));
      active--;
      return runs;
    });
    const first = run();
    // Both arrive while the first is going: they share one more run after it.
    const second = run();
    const third = run();
    expect(runs).toBe(1);
    release.shift()!();
    await expect(first).resolves.toBe(1);
    await vi.waitFor(() => expect(release).toHaveLength(1));
    release.shift()!();
    await expect(second).resolves.toBe(2);
    await expect(third).resolves.toBe(2);
    expect(runs).toBe(2);
    expect(most).toBe(1);
  });

  it('a failed run does not stop the next one', async () => {
    let n = 0;
    const run = oneRunAtATime(async () => {
      n++;
      await Promise.resolve();
      if (n === 1) throw new Error('down');
      return n;
    });
    const a = run();
    const b = run();
    await expect(a).rejects.toThrow('down');
    await expect(b).resolves.toBe(2);
  });
});
