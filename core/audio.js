import { execFileSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { openSync, closeSync, writeSync, statSync, mkdirSync, rmSync, constants as C } from 'node:fs';
import { dirname } from 'node:path';
import net from 'node:net';
import { Music, Ducker, rmsOf } from './music.js';

const FRAME = 4;

export function ensureFifo(path) {
  try {
    if (statSync(path).isFIFO()) return;
    rmSync(path, { force: true });
  } catch { }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  execFileSync('mkfifo', ['-m', '600', path]);
}

export function drainFifo(path) {
  ensureFifo(path);
  const sock = new net.Socket({ fd: openSync(path, C.O_RDWR | C.O_NONBLOCK), readable: true, writable: false });
  sock.on('data', () => {});
  sock.on('error', () => {});
  sock.unref();
  return { close: () => sock.destroy() };
}

export function mixInto(acc, add) {
  for (let i = 0; i + 1 < add.length; i += 2) {
    const s = acc.readInt16LE(i) + add.readInt16LE(i);
    acc.writeInt16LE(s > 32767 ? 32767 : s < -32768 ? -32768 : s, i);
  }
}

class Input {
  queue = [];
  bytes = 0;
  header = true;
  #head = Buffer.alloc(0);
  #skip = 0;

  playing = false;
  ducks = true;

  constructor(path, prebuffer, maxBytes) {
    this.path = path;
    this.prebuffer = prebuffer;
    this.maxBytes = maxBytes;
    ensureFifo(path);
    this.fd = openSync(path, C.O_RDWR | C.O_NONBLOCK);
    this.sock = new net.Socket({ fd: this.fd, readable: true, writable: false });
    this.sock.on('data', (b) => this.#push(b));
    this.sock.on('error', () => {});
  }

  #push(b) {
    if (this.header) {
      this.#head = Buffer.concat([this.#head, b]);
      const maybe = this.#head.length < 4 || this.#head.toString('latin1', 0, 4) === 'RIFF';
      if (maybe && this.#head.length < 12) return;
      b = this.#head;
      this.#head = Buffer.alloc(0);
      this.header = false;
      if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE') this.#skip = 44;
    }
    if (this.#skip) {
      const k = Math.min(this.#skip, b.length);
      this.#skip -= k;
      b = b.subarray(k);
    }
    if (!b.length) return;
    this.queue.push(b);
    this.bytes += b.length;
    if (this.bytes > this.maxBytes) {
      const over = this.bytes - Math.max(this.prebuffer, FRAME);
      this.#drop(over - (over % FRAME));
    }
  }

  expect() {
    this.header = true;
    this.#head = Buffer.alloc(0);
    this.#skip = 0;
    const odd = this.bytes % FRAME;
    if (odd) {
      const all = Buffer.concat(this.queue);
      this.queue = [all.subarray(0, all.length - odd)];
      this.bytes -= odd;
    }
  }

  #drop(n) {
    this.bytes -= n;
    while (n > 0) {
      const b = this.queue[0];
      if (b.length <= n) { n -= b.length; this.queue.shift(); } else { this.queue[0] = b.subarray(n); n = 0; }
    }
  }

  take(n) {
    if (!this.playing && this.bytes >= this.prebuffer) this.playing = true;
    if (!this.playing) return Buffer.alloc(0);
    if (this.bytes - (this.bytes % FRAME) < n) this.playing = false;
    n = Math.min(n, this.bytes - (this.bytes % FRAME));
    const out = Buffer.alloc(n);
    let off = 0;
    while (off < n) {
      const b = this.queue[0];
      const k = Math.min(b.length, n - off);
      b.copy(out, off, 0, k);
      off += k;
      if (k === b.length) this.queue.shift();
      else this.queue[0] = b.subarray(k);
    }
    this.bytes -= n;
    return out;
  }

  close() {
    this.sock.destroy();
  }
}

export class AudioMix {
  #inputs = new Map();
  #out = null;
  #timer = null;
  #written = 0;
  #t0 = 0;
  #tail = null;

  constructor({ out, rate = 48000, periodMs = 20, prebufferMs = 30, maxMs = 120, now = () => performance.now(), log = () => {}, music = null }) {
    Object.assign(this, { outPath: out, rate, periodMs, now, log });
    this.music = music?.dir ? new Music({ ...music, rate, log }) : null;
    this.ducker = this.music ? new Ducker({ periodMs, ...music.duck }) : null;
    this.musicOn = true;
    this.prebuffer = Math.round((prebufferMs / 1000) * rate) * FRAME;
    this.maxBytes = Math.round((maxMs / 1000) * rate) * FRAME;
    ensureFifo(out);
  }

  attach(vm, path) {
    if (this.#inputs.get(vm)?.path === path) return;
    this.#inputs.get(vm)?.close();
    this.#inputs.set(vm, new Input(path, this.prebuffer, this.maxBytes));
  }

  expectHeader(vm) {
    this.#inputs.get(vm)?.expect();
  }

  ducks(vm, on) {
    const i = this.#inputs.get(vm);
    if (i) i.ducks = on;
  }

  mixFrames(frames) {
    const n = frames * FRAME;
    const acc = Buffer.alloc(n);
    const heard = this.music ? Buffer.alloc(n) : null;
    for (const i of this.#inputs.values()) {
      const b = i.take(n);
      mixInto(acc, b);
      if (heard && i.ducks) mixInto(heard, b);
    }
    if (this.music) {
      const on = this.ducker.feed(rmsOf(heard));
      if (on !== this.musicOn) this.log(on ? 'music: the guests are quiet; fading back in' : 'music: a guest plays sound of its own; fading out');
      this.musicOn = on;
      this.music.set(on);
      mixInto(acc, this.music.take(n));
    }
    return acc;
  }

  start() {
    this.#t0 = this.now();
    this.#written = 0;
    this.#timer = setInterval(() => this.#tick(), this.periodMs);
  }

  #tick() {
    const due = Math.floor(((this.now() - this.#t0) / 1000) * this.rate) - this.#written;
    if (due <= 0) return;
    const frames = Math.min(due, Math.round(this.rate / 5));
    this.#written += due;
    const buf = this.mixFrames(frames);
    if (this.#out === null) {
      try { this.#out = openSync(this.outPath, C.O_WRONLY | C.O_NONBLOCK); } catch { return; }
      this.#tail = null;
    }
    try {
      if (this.#tail) {
        const n = writeSync(this.#out, this.#tail);
        this.#tail = n < this.#tail.length ? this.#tail.subarray(n) : null;
        if (this.#tail) return;
      }
      const n = writeSync(this.#out, buf);
      if (n < buf.length) this.#tail = buf.subarray(n);
    } catch (e) {
      if (e.code === 'EAGAIN') return;
      closeSync(this.#out);
      this.#out = null;
      this.#tail = null;
    }
  }

  close() {
    clearInterval(this.#timer);
    this.music?.close();
    for (const i of this.#inputs.values()) i.close();
    this.#inputs.clear();
    if (this.#out !== null) closeSync(this.#out);
    this.#out = null;
  }
}

export class AudioMixThread {
  #worker = null;
  #attached = new Map();
  #ducks = new Map();
  #started = false;
  #closing = false;

  constructor({ log = () => {}, ...opts }) {
    this.log = log;
    this.opts = opts;
    ensureFifo(opts.out);
    this.#spawn();
  }

  #spawn() {
    const w = new Worker(new URL('./audioworker.js', import.meta.url), { workerData: this.opts, name: 'vmstream audio' });
    w.on('message', (m) => { if (m?.t === 'log') this.log(m.msg); });
    w.on('error', (e) => this.log(`audio mixer: ${e.message}`));
    w.on('exit', (code) => {
      if (this.#closing || this.#worker !== w) return;
      this.#worker = null;
      this.log(`audio mixer ended (${code}); starting it again`);
      setTimeout(() => { if (!this.#closing && !this.#worker) this.#spawn(); }, 1000).unref?.();
    });
    this.#worker = w;
    for (const [vm, path] of this.#attached) w.postMessage({ t: 'attach', vm, path });
    for (const [vm, on] of this.#ducks) w.postMessage({ t: 'ducks', vm, on });
    if (this.#started) w.postMessage({ t: 'start' });
  }

  attach(vm, path) {
    ensureFifo(path);
    this.#attached.set(vm, path);
    this.#worker?.postMessage({ t: 'attach', vm, path });
  }

  expectHeader(vm) { this.#worker?.postMessage({ t: 'expect', vm }); }

  ducks(vm, on) {
    if (this.#ducks.get(vm) === on) return;
    this.#ducks.set(vm, on);
    this.#worker?.postMessage({ t: 'ducks', vm, on });
  }

  start() {
    this.#started = true;
    this.#worker?.postMessage({ t: 'start' });
  }

  async close() {
    this.#closing = true;
    const w = this.#worker;
    this.#worker = null;
    if (!w) return;
    const ended = new Promise((ok) => w.once('exit', ok));
    w.postMessage({ t: 'close' });
    const force = setTimeout(() => w.terminate(), 2000);
    await ended;
    clearTimeout(force);
  }
}
