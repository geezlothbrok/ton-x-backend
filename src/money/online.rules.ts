/**
 * "Hours online" on DEarnings (D-089): time inside the window, from the recorded stretches
 * online. A stretch still open counts up to now. One decimal place (12.5 hours).
 */
export function hoursOnlineOf(
  spans: { startedAt: Date; endedAt: Date | null }[],
  from: Date,
  now: Date,
): number {
  let ms = 0;
  for (const s of spans) {
    const start = Math.max(s.startedAt.getTime(), from.getTime());
    const end = Math.min((s.endedAt ?? now).getTime(), now.getTime());
    if (end > start) ms += end - start;
  }
  return Math.round(ms / 360_000) / 10;
}
