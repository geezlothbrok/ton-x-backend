/**
 * Runs `work` one at a time. A call while a run is going gets one more run after it: the
 * running one may have looked before the caller's new rows were saved, and would otherwise
 * leave them for the next 5-second sweep.
 */
export function oneRunAtATime(work: () => Promise<number>): () => Promise<number> {
  let running: Promise<number> | undefined;
  let again: Promise<number> | undefined;
  const start = (): Promise<number> => {
    running = work().finally(() => (running = undefined));
    return running;
  };
  return () => {
    if (!running) return start();
    again ??= running
      .catch(() => 0)
      .then(() => {
        again = undefined;
        return running ?? start();
      });
    return again;
  };
}
