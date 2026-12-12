/**
 * Runs the steps one after another and returns their results in order, like `Promise.all`
 * but never two at once. A Prisma transaction runs one query at a time on its connection;
 * starting a second before the first ends is deprecated in pg and refused from pg 9.
 */
export async function inTurn<T extends readonly unknown[] | []>(steps: {
  [K in keyof T]: () => PromiseLike<T[K]>;
}): Promise<{ -readonly [K in keyof T]: T[K] }> {
  const results: unknown[] = [];
  for (const step of steps as readonly (() => PromiseLike<unknown>)[]) {
    results.push(await step());
  }
  return results as { -readonly [K in keyof T]: T[K] };
}
