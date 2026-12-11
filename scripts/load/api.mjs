import { execFile, execFileSync, spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

export const ROOT = join(import.meta.dirname, '..', '..');
/** Build output and logs for the load copy; inside node_modules, so git never sees it. */
export const CACHE = join(ROOT, 'node_modules', '.cache', 'tonx-load');
export const DIST = join(CACHE, 'dist');

const run = promisify(execFile);

/**
 * Compiles src/ into CACHE/dist with the project's own tsc and tsconfig.build.json (what
 * `nest build` does, without plugins). The dev API runs from ./dist under `nest start
 * --watch`, so this never writes there.
 */
export function build() {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(CACHE, { recursive: true });
  execFileSync(
    join(ROOT, 'node_modules', '.bin', 'tsc'),
    [
      '-p',
      join(ROOT, 'tsconfig.build.json'),
      '--outDir',
      DIST,
      '--incremental',
      'false',
      '--declaration',
      'false',
      '--sourceMap',
      'false',
    ],
    { cwd: ROOT, stdio: 'inherit' },
  );
  // The compiled files are ES modules, like the project's.
  writeFileSync(join(CACHE, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
}

/** True when something answers HTTP on this port (then we must not start there). */
export async function portAnswers(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch (e) {
    return e?.cause?.code !== 'ECONNREFUSED';
  }
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
const CODE_LINE = /to (\+\d+): (\d{6}) is your TON X code/;

/**
 * A second API process, started by this script on its own port against the e2e database
 * (tonx_test) and Redis database 1, with the e2e test environment. It runs with its working
 * folder set to CACHE, so the developer's .env is never read. Sign-in codes are read from
 * its log, where the `log` SMS sender writes them (the same text e2e tests read in memory).
 */
export class ApiCopy {
  constructor({ port, env, logFile, profileDir }) {
    this.port = port;
    this.env = env;
    this.logFile = logFile;
    /** With a folder, the copy runs under Node's --cpu-prof and writes a .cpuprofile there on exit. */
    this.profileDir = profileDir;
    this.child = null;
    this.codes = new Map();
    this.waiting = new Map();
    this.warnings = 0;
    this.errors = 0;
    this.problems = new Map();
  }

  get base() {
    return `http://127.0.0.1:${this.port}/api/v1`;
  }

  get pid() {
    return this.child?.pid;
  }

  async start() {
    mkdirSync(CACHE, { recursive: true });
    const log = createWriteStream(this.logFile);
    const flags = this.profileDir ? ['--cpu-prof', `--cpu-prof-dir=${this.profileDir}`] : [];
    this.child = spawn(process.execPath, [...flags, join(DIST, 'main.js')], {
      cwd: CACHE,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...this.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.exited = new Promise((resolve) => this.child.once('exit', resolve));
    let rest = '';
    const onData = (chunk) => {
      log.write(chunk);
      const lines = (rest + chunk.toString()).split('\n');
      rest = lines.pop() ?? '';
      for (const raw of lines) this.line(raw.replace(ANSI, ''));
    };
    this.child.stdout.on('data', onData);
    this.child.stderr.on('data', onData);
    this.child.once('exit', () => log.end());

    const until = Date.now() + 60_000;
    while (Date.now() < until) {
      if (this.child.exitCode !== null) throw new Error(`API copy exited; see ${this.logFile}`);
      try {
        const r = await fetch(`${this.base}/health/ready`, { signal: AbortSignal.timeout(2000) });
        if (r.status === 200) return;
      } catch {
        // not listening yet
      }
      await sleep(300);
    }
    throw new Error(`API copy did not become ready in 60 s; see ${this.logFile}`);
  }

  line(text) {
    const m = CODE_LINE.exec(text);
    if (m) {
      const [, phone, code] = m;
      const w = this.waiting.get(phone);
      if (w) {
        this.waiting.delete(phone);
        w(code);
      } else this.codes.set(phone, code);
      return;
    }
    const level = / (WARN|ERROR) /.exec(text)?.[1];
    if (!level) return;
    if (level === 'WARN') this.warnings++;
    else this.errors++;
    // Group by message with ids and numbers taken out, to show what kinds happened.
    const key = `${level} ${text
      .replace(/^.*? (WARN|ERROR) /, '')
      .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')
      .replace(/\d+/g, 'N')
      .slice(0, 200)}`;
    this.problems.set(key, (this.problems.get(key) ?? 0) + 1);
  }

  /** Call before asking for the code, so the log line cannot be missed. */
  codeFor(phone, timeoutMs = 15_000) {
    const known = this.codes.get(phone);
    if (known) {
      this.codes.delete(phone);
      return Promise.resolve(known);
    }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.waiting.delete(phone);
        reject(new Error(`no sign-in code for ${phone} in the API log`));
      }, timeoutMs);
      this.waiting.set(phone, (code) => {
        clearTimeout(t);
        resolve(code);
      });
    });
  }

  /** CPU seconds the API process has used so far (from ps), and its memory in MB. */
  async usage() {
    if (!this.pid) return null;
    try {
      const { stdout } = await run('ps', ['-o', 'time=,rss=', '-p', String(this.pid)]);
      const [time, rss] = stdout.trim().split(/\s+/);
      const parts = time.split(':').map(Number);
      const cpu = parts.reduce((sum, v) => sum * 60 + v, 0);
      return { cpuSec: cpu, rssMb: Number(rss) / 1024 };
    } catch {
      return null;
    }
  }

  /** Stops the process this script started, by its pid: SIGTERM, then SIGKILL after 15 s. */
  async stop() {
    if (!this.child || this.child.exitCode !== null) return;
    process.kill(this.child.pid, 'SIGTERM');
    const done = await Promise.race([this.exited.then(() => true), sleep(15_000, false)]);
    if (!done && this.child.exitCode === null) {
      process.kill(this.child.pid, 'SIGKILL');
      await this.exited;
    }
  }
}
