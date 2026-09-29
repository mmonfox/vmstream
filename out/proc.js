import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';

export const DEFAULT_BACKOFF = Object.freeze({ firstMs: 1000, maxMs: 60000, factor: 2, resetAfterMs: 30000 });

export function backoffDelay(n, b = DEFAULT_BACKOFF) {
  return Math.min(b.maxMs, b.firstMs * b.factor ** Math.max(0, n));
}

export function redact(text, secrets = []) {
  let out = String(text);
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('[redacted]');
  out = out.replace(/(rtmps?:\/\/[^\s/'"]+\/[^\s/'"]+\/)[^\s'"]+/gi, '$1[redacted]');
  out = out.replace(/([?&](?:pass|key|token|streamkey)=)[^&\s'"]+/gi, '$1[redacted]');
  return out;
}

let setprivPath = '/run/current-system/sw/bin/setpriv';
export function setSetpriv(p) { setprivPath = p; }

let scopes = null;
let scopeSeq = 0;

export async function useScopes({ systemdRun, env, prefix = 'vmstream-out' }) {
  const ok = await new Promise((resolve) => {
    const p = spawn(systemdRun, ['--user', '--scope', '--quiet', '--collect', '--', 'true'], { env, stdio: 'ignore' });
    p.on('error', () => resolve(false));
    p.on('close', (code) => resolve(code === 0));
  });
  scopes = ok ? { systemdRun, env, prefix } : null;
  return ok;
}
export function noScopes() { scopes = null; }

export function cgroupOf(pid) {
  try {
    const line = readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').find((l) => l.startsWith('0::'));
    return line ? `/sys/fs/cgroup${line.slice(3)}` : null;
  } catch { return null; }
}
const cpuUsec = (dir) => { try { return Number(/usage_usec (\d+)/.exec(readFileSync(`${dir}/cpu.stat`, 'utf8'))[1]); } catch { return null; } };

export class Supervised extends EventEmitter {
  #child = null;
  #timer = null;
  #failures = 0;
  #startedAt = 0;
  #wanted = false;
  #secrets = [];
  #stopping = null;

  #cpu = null;

  constructor(name, plan, { backoff = DEFAULT_BACKOFF, stopSignal = 'SIGTERM', killAfterMs = 5000, logLines = 200, pdeathsig = true, cpuWeight = 100 } = {}) {
    super();
    this.cpuWeight = cpuWeight;
    this.name = name;
    this.plan = plan;
    this.backoff = backoff;
    this.stopSignal = stopSignal;
    this.killAfterMs = killAfterMs;
    this.logLines = logLines;
    this.pdeathsig = pdeathsig;
    this.state = 'stopped';
    this.restarts = 0;
    this.lastExit = null;
    this.lastError = null;
    this.since = Date.now();
    this.log = [];
    this.nextStartAt = null;
  }

  get pid() { return this.#child?.pid ?? null; }
  get child() { return this.#child; }
  get up() { return this.state === 'up'; }

  #set(state) {
    if (this.state === state) return;
    this.state = state;
    this.since = Date.now();
    this.emit('state', state);
  }

  #remember(stream, line) {
    const clean = redact(line, this.#secrets);
    this.log.push(`${stream === 'stderr' ? '' : '> '}${clean}`);
    if (this.log.length > this.logLines) this.log.splice(0, this.log.length - this.logLines);
    return clean;
  }

  start() {
    this.#wanted = true;
    if (this.#child || this.#timer) return;
    this.#launch();
  }

  #launch() {
    this.#timer = null;
    this.nextStartAt = null;
    if (!this.#wanted) return;
    let p;
    try {
      p = this.plan();
    } catch (e) {
      this.lastError = redact(e.message, this.#secrets);
      this.#schedule();
      return;
    }
    this.#secrets = p.secrets ?? [];
    let argv = p.argv, env = p.env ?? {};
    if (scopes) {
      const unit = `${scopes.prefix}-${this.name.replace(/[^A-Za-z0-9_-]/g, '-')}-${process.pid}-${++scopeSeq}`;
      argv = [scopes.systemdRun, '--user', '--scope', '--quiet', '--collect', `--unit=${unit}`, '-p', `CPUWeight=${this.cpuWeight}`, '--',
        'env', '-i', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...argv];
      env = scopes.env;
    }
    if (this.pdeathsig) argv = [setprivPath, '--pdeathsig', 'TERM', '--', ...argv];
    this.#set('starting');
    this.#startedAt = Date.now();
    const stdio = p.stdio ?? [p.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'];
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { env, cwd: p.cwd, stdio, detached: true });
    } catch (e) {
      this.lastError = redact(e.message, this.#secrets);
      this.#schedule();
      return;
    }
    this.#child = child;
    child.on('error', (e) => {
      this.lastError = redact(e.message, this.#secrets);
      this.#remember('stderr', `spawn error: ${e.message}`);
    });
    if (p.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(p.stdin);
    }
    lines(child.stdout, (l) => this.emit('stdout', l));
    lines(child.stderr, (l) => this.emit('stderr', this.#remember('stderr', l)));
    child.once('spawn', () => {
      if (this.#child === child) {
        this.lastError = null;
        this.#set('up');
        this.emit('spawn', child.pid);
      }
    });
    child.once('close', (code, signal) => this.#exited(child, code, signal));
  }

  #exited(child, code, signal) {
    if (this.#child !== child) return;
    this.#child = null;
    this.lastExit = { code, signal, at: Date.now() };
    this.emit('exit', this.lastExit);
    if (!this.#wanted) {
      this.#set('stopped');
      return;
    }
    const ranMs = Date.now() - this.#startedAt;
    if (ranMs >= this.backoff.resetAfterMs) this.#failures = 0;
    const tail = this.log.slice(-3).join(' | ');
    this.lastError = `exited ${signal ?? code}${tail ? `: ${tail}` : ''}`.slice(0, 500);
    this.restarts++;
    this.#schedule();
  }

  #schedule() {
    const delay = Math.max(backoffDelay(this.#failures++, this.backoff), this.delayNextMs ?? 0);
    this.delayNextMs = null;
    this.#set('backoff');
    this.nextStartAt = Date.now() + delay;
    this.#timer = setTimeout(() => this.#launch(), delay);
    this.#timer.unref?.();
  }

  stop() {
    this.#wanted = false;
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; this.nextStartAt = null; }
    const child = this.#child;
    if (!child) { this.#set('stopped'); return Promise.resolve(); }
    if (this.#stopping) return this.#stopping;
    this.#set('stopping');
    this.#stopping = new Promise((resolve) => {
      const kill = setTimeout(() => signalGroup(child, 'SIGKILL'), this.killAfterMs);
      child.once('close', () => { clearTimeout(kill); this.#stopping = null; resolve(); });
      signalGroup(child, this.stopSignal);
    });
    return this.#stopping;
  }

  kick() {
    if (!this.#wanted || !this.#timer) return;
    clearTimeout(this.#timer);
    this.#failures = 0;
    this.#launch();
  }

  bounce(signal = 'SIGTERM') {
    if (this.#child) signalGroup(this.#child, signal);
  }

  cpuPct() {
    if (!scopes || !this.pid) return null;
    const dir = cgroupOf(this.pid);
    if (!dir || !dir.includes(scopes.prefix)) return null;
    const us = cpuUsec(dir), t = Date.now(), prev = this.#cpu;
    if (us === null) return null;
    if (prev && prev.dir === dir && t - prev.t < 1000) return prev.pct ?? null;
    const pct = prev && prev.dir === dir ? Math.round(((us - prev.us) / 1e3 / (t - prev.t)) * 100) : null;
    this.#cpu = { dir, us, t, pct };
    return pct;
  }

  snapshot() {
    return {
      name: this.name, state: this.state, pid: this.pid, since: this.since, restarts: this.restarts,
      lastExit: this.lastExit, lastError: this.lastError, nextStartAt: this.nextStartAt, cpuPct: this.cpuPct(),
    };
  }
}

function signalGroup(child, sig) {
  try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
}

function lines(stream, fn) {
  if (!stream) return;
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.search(/[\r\n]/)) !== -1) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (l) fn(l);
    }
    if (buf.length > 65536) { fn(buf); buf = ''; }
  });
  stream.on('end', () => { if (buf) fn(buf); });
}

export function progressParser(fn) {
  let cur = {};
  return (line) => {
    const i = line.indexOf('=');
    if (i < 0) return;
    const k = line.slice(0, i).trim(), v = line.slice(i + 1).trim();
    cur[k] = v;
    if (k === 'progress') { fn(cur); cur = {}; }
  };
}

export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
