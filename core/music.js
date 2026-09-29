import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const FRAME = 4;
const TRACK = /\.(mp3|ogg|opus|flac|wav|m4a)$/i;

export const isTrack = (name) => TRACK.test(String(name));

export function tracksIn(dir) {
  try {
    return readdirSync(dir, { recursive: true }).filter(isTrack).sort().map((f) => join(dir, f));
  } catch { return []; }
}

export class Ducker {
  constructor({ periodMs = 20, threshold = 260, busyMs = 6000, busyShare = 0.7, quietMs = 20_000 } = {}) {
    Object.assign(this, { periodMs, threshold, busyShare });
    this.window = Math.max(1, Math.round(busyMs / periodMs));
    this.quietPeriods = Math.round(quietMs / periodMs);
    this.recent = [];
    this.audible = 0;
    this.quiet = 0;
    this.on = true;
  }

  feed(rms) {
    const a = rms >= this.threshold ? 1 : 0;
    this.recent.push(a);
    this.audible += a;
    if (this.recent.length > this.window) this.audible -= this.recent.shift();
    this.quiet = a ? 0 : this.quiet + 1;
    if (this.on && this.recent.length >= this.window && this.audible >= this.busyShare * this.window) this.on = false;
    else if (!this.on && this.quiet >= this.quietPeriods) this.on = true;
    return this.on;
  }
}

export function rmsOf(buf) {
  const n = buf.length >> 1;
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i + 1 < buf.length; i += 2) { const s = buf.readInt16LE(i); sum += s * s; }
  return Math.sqrt(sum / n);
}

export function shuffle(files, last = null, random = Math.random) {
  const a = [...files];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  if (a.length > 1 && a[0] === last) [a[0], a[1]] = [a[1], a[0]];
  return a;
}

export class Music {
  #queue = [];
  #bytes = 0;
  #proc = null;
  #ended = true;
  #order = [];
  #last = null;
  #gap = 0;
  #fails = 0;
  #scanned = -Infinity;

  constructor({ dir, rate = 48000, volume = 0.25, fadeOutMs = 4000, fadeInMs = 8000, gapMs = 2000, aheadMs = 4000, rescanMs = 10_000, log = () => {}, random = Math.random, decode = null, now = Date.now }) {
    Object.assign(this, { dir, rate, volume, log, random, rescanMs, now });
    this.decode = decode ?? ((file) => spawn('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', file, '-f', 's16le', '-ac', '2', '-ar', String(rate), '-'], { stdio: ['ignore', 'pipe', 'ignore'] }));
    this.ahead = Math.round((aheadMs / 1000) * rate) * FRAME;
    this.gapBytes = Math.round((gapMs / 1000) * rate) * FRAME;
    this.stepOut = volume / Math.max(1, (fadeOutMs / 1000) * rate);
    this.stepIn = volume / Math.max(1, (fadeInMs / 1000) * rate);
    this.gain = volume;
    this.target = volume;
    this.playing = null;
    this.files = [];
    this.#scan();
    if (!this.files.length) log(`music: none (songs put in ${dir} play under the guests when they're quiet)`);
  }

  #scan() {
    const t = this.now();
    if (t - this.#scanned < this.rescanMs) return;
    const first = this.#scanned === -Infinity;
    this.#scanned = t;
    const files = tracksIn(this.dir);
    if (files.join('\n') === this.files.join('\n')) return;
    if (!first) this.log(`music: ${files.length} songs`);
    this.files = files;
    this.#order = [];
    this.#fails = 0;
  }

  set(on) { this.target = on ? this.volume : 0; }

  #startNext() {
    this.#scan();
    if (!this.files.length || this.#fails >= this.files.length) return;
    if (!this.#order.length) this.#order = shuffle(this.files, this.#last, this.random);
    const file = this.#order.shift();
    this.#last = file;
    this.playing = file;
    this.#ended = false;
    let got = 0;
    const p = this.decode(file);
    this.#proc = p;
    p.stdout.on('data', (b) => {
      got += b.length;
      this.#queue.push(b);
      this.#bytes += b.length;
      if (this.#bytes > this.ahead) p.stdout.pause();
    });
    const done = () => {
      if (this.#proc !== p) return;
      this.#proc = null;
      this.#ended = true;
      if (got) { this.#fails = 0; this.#gap = this.gapBytes; } else { this.#fails += 1; this.log(`music: ${file} gave no sound; skipped`); }
    };
    p.stdout.on('end', done);
    p.on?.('error', (e) => { this.log(`music: ${e.message}`); done(); });
  }

  take(n) {
    const out = Buffer.alloc(n);
    if (this.gain <= 0 && this.target <= 0) return out;
    let off = 0;
    while (off < n) {
      if (!this.#bytes) {
        if (!this.#ended || this.#proc) break;
        if (this.#gap > 0) { const k = Math.min(this.#gap, n - off); this.#gap -= k; off += k; continue; }
        this.#startNext();
        break;
      }
      const b = this.#queue[0];
      const k = Math.min(b.length, n - off) & ~3;
      if (!k) {
        this.#queue[0] = Buffer.concat([b, this.#queue[1] ?? Buffer.alloc(0)]);
        if (this.#queue.length > 1) { this.#queue.splice(1, 1); continue; }
        if (this.#ended && !this.#proc) { this.#bytes -= b.length; this.#queue.shift(); continue; }
        break;
      }
      for (let i = 0; i < k; i += FRAME) {
        this.gain += this.gain < this.target ? Math.min(this.stepIn, this.target - this.gain) : -Math.min(this.stepOut, this.gain - this.target);
        out.writeInt16LE(Math.round(b.readInt16LE(i) * this.gain), off + i);
        out.writeInt16LE(Math.round(b.readInt16LE(i + 2) * this.gain), off + i + 2);
      }
      off += k;
      this.#bytes -= k;
      if (k === b.length) this.#queue.shift(); else this.#queue[0] = b.subarray(k);
    }
    if (this.#proc && this.#bytes < this.ahead / 2) this.#proc.stdout.resume();
    return out;
  }

  close() {
    try { this.#proc?.kill(); } catch { }
    this.#proc = null;
  }
}
