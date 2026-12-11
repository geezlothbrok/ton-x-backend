import { performance } from 'node:perf_hooks';

/** The value at percentile `p` (0–100) of an ascending list, nearest-rank method. */
export function pct(sorted, p) {
  if (!sorted.length) return NaN;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

const ms = (v) => (Number.isFinite(v) ? (v < 10 ? v.toFixed(1) : Math.round(v).toString()) : '-');

/**
 * Collects every request's route, status and time. Only requests that finish while the
 * measuring window is open are counted, so the ramp-up and shutdown are left out.
 * Scenario counters (bookings made, offers accepted...) are kept for the window and for
 * the whole run.
 */
export class Recorder {
  constructor() {
    this.on = false;
    this.routes = new Map();
    this.window = new Map();
    this.total = new Map();
    this.t0 = 0;
    this.t1 = 0;
  }

  start() {
    this.on = true;
    this.t0 = performance.now();
  }

  stop() {
    this.on = false;
    this.t1 = performance.now();
  }

  get seconds() {
    return ((this.on ? performance.now() : this.t1) - this.t0) / 1000;
  }

  add(route, status, took) {
    if (!this.on) return;
    let r = this.routes.get(route);
    if (!r) {
      r = { n: 0, status: {}, ms: [] };
      this.routes.set(route, r);
    }
    r.n++;
    r.status[status] = (r.status[status] ?? 0) + 1;
    r.ms.push(took);
  }

  count(name, by = 1) {
    this.total.set(name, (this.total.get(name) ?? 0) + by);
    if (this.on) this.window.set(name, (this.window.get(name) ?? 0) + by);
  }

  /** One row per route plus a total, ready to print or save. */
  summary() {
    const secs = this.seconds;
    const rows = [];
    const all = [];
    const allStatus = {};
    let n = 0;
    for (const [route, r] of this.routes) {
      const sorted = Float64Array.from(r.ms).sort();
      for (const v of r.ms) all.push(v);
      n += r.n;
      for (const [s, c] of Object.entries(r.status)) allStatus[s] = (allStatus[s] ?? 0) + c;
      rows.push(rowOf(route, r.n, r.status, sorted, secs));
    }
    rows.sort((a, b) => b.sent - a.sent);
    const sortedAll = Float64Array.from(all).sort();
    return {
      seconds: secs,
      rows,
      total: rowOf('All routes', n, allStatus, sortedAll, secs),
      countersWindow: Object.fromEntries([...this.window].sort()),
      countersRun: Object.fromEntries([...this.total].sort()),
    };
  }
}

function rowOf(route, n, status, sorted, secs) {
  const ok = Object.entries(status)
    .filter(([s]) => /^2\d\d$/.test(s))
    .reduce((sum, [, c]) => sum + c, 0);
  return {
    route,
    sent: n,
    ok,
    errors: n - ok,
    status,
    p50: pct(sorted, 50),
    p95: pct(sorted, 95),
    p99: pct(sorted, 99),
    max: sorted.length ? sorted[sorted.length - 1] : NaN,
    perSec: n / secs,
  };
}

/** A Markdown table of the per-route numbers. */
export function routeTable(summary) {
  const lines = [
    '| Route | Sent | 2xx | Other statuses | p50 ms | p95 ms | p99 ms | max ms | req/s |',
    '|---|---:|---:|---|---:|---:|---:|---:|---:|',
  ];
  for (const r of [...summary.rows, summary.total]) {
    const other =
      Object.entries(r.status)
        .filter(([s]) => !/^2\d\d$/.test(s))
        .map(([s, c]) => `${s}×${c}`)
        .join(', ') || '-';
    const name = r.route === 'All routes' ? '**All routes**' : `\`${r.route}\``;
    lines.push(
      `| ${name} | ${r.sent} | ${r.ok} | ${other} | ${ms(r.p50)} | ${ms(r.p95)} | ${ms(r.p99)} | ${ms(r.max)} | ${r.perSec.toFixed(1)} |`,
    );
  }
  return lines.join('\n');
}
