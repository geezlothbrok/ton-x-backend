/**
 * Waits for something the server does a moment after it answers (a dispatch step retried
 * after a busy database, a queued job), instead of a fixed sleep: asks again every `every`
 * milliseconds until `ok` holds, and gives up after `within` milliseconds with the last
 * answer, so the test's own assertion fails with what was there. Never use it for "nothing
 * happened" checks: those must be asked once, right away.
 */
export async function eventually<T>(
  ask: () => Promise<T>,
  ok: (value: T) => boolean = (v) => v !== null && v !== undefined,
  { within = 15_000, every = 100 }: { within?: number; every?: number } = {},
): Promise<T> {
  const until = Date.now() + within;
  for (;;) {
    const value = await ask();
    if (ok(value) || Date.now() >= until) return value;
    await new Promise((r) => setTimeout(r, every));
  }
}
