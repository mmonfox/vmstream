import net from 'node:net';
import { join } from 'node:path';
import { openSync, statSync, chmodSync, rmSync, constants as C } from 'node:fs';

export function mixPath(env = process.env) {
  return join(env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`, 'vmstream', 'audio', 'mix.pcm');
}

export function fifoOf(source, env = process.env) {
  if (source === 'mix') return mixPath(env);
  if (typeof source === 'string' && source.startsWith('fifo:')) return source.slice('fifo:'.length);
  return null;
}

export class AudioPump {
  #fifo = null;
  #queue = [];
  #bytes = 0;
  #playing = false;
  #clients = new Set();
  #server = null;
  #timer = null;
  #watch = null;
  #t0 = 0;
  #sent = 0;
  #warned = new Set();

  constructor({ socketPath, rate = 48000, channels = 2, periodMs = 20, prebufferMs = 40, maxMs = 150, now = () => performance.now(), log = () => {} }) {
    this.frame = 2 * channels;
    Object.assign(this, { socketPath, rate, channels, periodMs, now, log });
    this.prebuffer = this.#ms(prebufferMs);
    this.max = this.#ms(maxMs);
    this.stats = { underruns: 0, dropped: 0, clientsSkipped: 0 };
  }

  #ms(ms) { return Math.round((ms / 1000) * this.rate) * this.frame; }

  async start(path) {
    rmSync(this.socketPath, { force: true });
    this.#server = net.createServer((c) => {
      this.#clients.add(c);
      c.on('error', () => {});
      c.on('close', () => this.#clients.delete(c));
      c.resume();
    });
    await new Promise((ok, fail) => { this.#server.once('error', fail); this.#server.listen(this.socketPath, ok); });
    chmodSync(this.socketPath, 0o600);
    this.use(path);
    this.#t0 = this.now();
    this.#sent = 0;
    this.#timer = setInterval(() => this.#tick(), this.periodMs);
    this.#watch = setInterval(() => this.#check(), 1000);
  }

  use(path) {
    if (this.#fifo?.path === path) return;
    this.#close();
    this.path = path;
    this.#check();
  }

  get connected() { return this.#fifo !== null; }
  get clients() { return this.#clients.size; }

  #check() {
    if (!this.path) return;
    let st = null;
    try { st = statSync(this.path); } catch { }
    if (this.#fifo && (!st || st.ino !== this.#fifo.ino)) this.#close();
    if (this.#fifo || !st) return;
    if (!st.isFIFO()) {
      if (!this.#warned.has(this.path)) this.log(`audio: ${this.path} isn't a FIFO; sending silence`);
      this.#warned.add(this.path);
      return;
    }
    try {
      const fd = openSync(this.path, C.O_RDWR | C.O_NONBLOCK);
      const sock = new net.Socket({ fd, readable: true, writable: false });
      sock.on('data', (b) => this.#push(b));
      sock.on('error', () => {});
      this.#fifo = { path: this.path, ino: st.ino, sock };
      this.#warned.delete(this.path);
    } catch (e) {
      this.log(`audio: can't open ${this.path}: ${e.message}`);
    }
  }

  #close() {
    this.#fifo?.sock.destroy();
    this.#fifo = null;
    this.#queue = [];
    this.#bytes = 0;
    this.#playing = false;
  }

  #push(b) {
    this.#queue.push(b);
    this.#bytes += b.length;
    if (this.#bytes > this.max) {
      const over = this.#bytes - this.prebuffer;
      const n = over - (over % this.frame);
      this.#take(n);
      this.stats.dropped += n / this.frame;
    }
  }

  #take(n) {
    const out = Buffer.alloc(n);
    let off = 0;
    while (off < n) {
      const b = this.#queue[0];
      const k = Math.min(b.length, n - off);
      b.copy(out, off, 0, k);
      off += k;
      if (k === b.length) this.#queue.shift();
      else this.#queue[0] = b.subarray(k);
    }
    this.#bytes -= n;
    return out;
  }

  next(frames) {
    const n = frames * this.frame;
    if (!this.#playing && this.#bytes >= this.prebuffer) this.#playing = true;
    if (!this.#playing) return Buffer.alloc(n);
    const have = this.#bytes - (this.#bytes % this.frame);
    if (have >= n) return this.#take(n);
    this.#playing = false;
    this.stats.underruns++;
    return Buffer.concat([this.#take(have), Buffer.alloc(n - have)]);
  }

  #tick() {
    let due = Math.floor(((this.now() - this.#t0) / 1000) * this.rate) - this.#sent;
    if (due <= 0) return;
    if (due > this.rate * 10) {
      this.#t0 = this.now();
      this.#sent = 0;
      due = Math.round((this.periodMs / 1000) * this.rate);
    }
    this.#sent += due;
    const buf = this.next(due);
    for (const c of this.#clients) {
      if (c.writableLength > this.rate * this.frame) { this.stats.clientsSkipped++; continue; }
      c.write(buf);
    }
  }

  async stop() {
    clearInterval(this.#timer);
    clearInterval(this.#watch);
    this.#close();
    for (const c of this.#clients) c.destroy();
    this.#clients.clear();
    if (this.#server) await new Promise((ok) => this.#server.close(() => ok()));
    this.#server = null;
    rmSync(this.socketPath, { force: true });
  }
}

