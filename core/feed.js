import { connect as netConnect } from 'node:net';

export const MAX_LINE = 16 * 1024 * 1024;
const SLOW = new Set(['registry', 'containers', 'drops']);

export class GameFeed {
  #path;
  #connect;
  #timeoutMs;
  #sock = null;
  #opening = null;
  #bufs = [];
  #size = 0;
  #waits = new Map();
  #id = 0;

  constructor(path, { timeoutMs = 8000, connect = netConnect } = {}) {
    this.#path = path;
    this.#timeoutMs = timeoutMs;
    this.#connect = connect;
  }

  async ask(q, args = {}, timeoutMs = SLOW.has(q) ? 30_000 : this.#timeoutMs) {
    const sock = await this.#open();
    if (!sock) throw new Error('no answer: the game feed isn\'t there');
    const id = (this.#id = (this.#id % 1e9) + 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#waits.delete(id); reject(new Error(`no answer to ${q} in ${timeoutMs} ms`)); }, timeoutMs);
      this.#waits.set(id, { resolve, reject, timer });
      sock.write(`${JSON.stringify({ ...args, id, q })}\n`);
    });
  }

  close() {
    this.#sock?.destroy();
    this.#sock = null;
  }

  #open() {
    if (this.#sock) return this.#sock;
    this.#opening ??= new Promise((resolve) => {
      const s = this.#connect(this.#path);
      const fail = () => { s.destroy(); resolve(null); };
      const timer = setTimeout(fail, this.#timeoutMs);
      s.once('error', () => { clearTimeout(timer); fail(); });
      s.once('connect', () => {
        clearTimeout(timer);
        s.removeAllListeners('error');
        s.on('error', () => {});
        s.on('data', (d) => this.#data(d));
        s.on('close', () => {
          if (this.#sock === s) this.#sock = null;
          for (const [id, w] of this.#waits) { clearTimeout(w.timer); w.reject(new Error('no answer: the game feed closed')); this.#waits.delete(id); }
        });
        this.#bufs = [];
        this.#size = 0;
        this.#sock = s;
        resolve(s);
      });
    }).finally(() => { this.#opening = null; });
    return this.#opening;
  }

  #data(chunk) {
    let at = 0, nl;
    while ((nl = chunk.indexOf(10, at)) >= 0) {
      this.#bufs.push(chunk.subarray(at, nl));
      const line = this.#size + (nl - at) > MAX_LINE ? null : Buffer.concat(this.#bufs).toString('utf8');
      this.#bufs = [];
      this.#size = 0;
      at = nl + 1;
      if (line !== null) this.#line(line);
    }
    if (at < chunk.length) {
      this.#size += chunk.length - at;
      if (this.#size > MAX_LINE) this.#bufs = [];
      else this.#bufs.push(chunk.subarray(at));
    }
  }

  #line(text) {
    let m;
    try { m = JSON.parse(text); } catch { return; }
    const w = typeof m?.id === 'number' ? this.#waits.get(m.id) : null;
    if (!w) return;
    this.#waits.delete(m.id);
    clearTimeout(w.timer);
    if (typeof m.err === 'string') w.reject(Object.assign(new Error(m.err.slice(0, 300)), { game: true }));
    else w.resolve(m.ok);
  }
}

