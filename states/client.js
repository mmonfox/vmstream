import net from 'node:net';

export class StatesClient {
  #sock = null;
  #connecting = null;
  #next = 1;
  #waiting = new Map();
  #buf = '';

  constructor(path, { timeoutMs = 60_000, connectMs = 1000 } = {}) {
    this.path = path;
    this.timeoutMs = timeoutMs;
    this.connectMs = connectMs;
    this.up = false;
  }

  #connect() {
    if (this.#sock) return Promise.resolve(this.#sock);
    this.#connecting ??= new Promise((resolve, reject) => {
      const s = net.connect(this.path);
      const t = setTimeout(() => { s.destroy(); fail(new Error('the state store did not answer')); }, this.connectMs);
      const fail = (e) => { clearTimeout(t); this.#connecting = null; this.up = false; reject(e); };
      s.once('error', fail);
      s.once('connect', () => {
        clearTimeout(t);
        s.off('error', fail);
        s.setEncoding('utf8');
        s.on('data', (d) => this.#data(d));
        s.on('error', () => {});
        s.on('close', () => this.#closed());
        this.#sock = s;
        this.#connecting = null;
        this.up = true;
        resolve(s);
      });
    });
    return this.#connecting;
  }

  #data(d) {
    this.#buf += d;
    for (let nl = this.#buf.indexOf('\n'); nl >= 0; nl = this.#buf.indexOf('\n')) {
      const line = this.#buf.slice(0, nl);
      this.#buf = this.#buf.slice(nl + 1);
      let a;
      try { a = JSON.parse(line); } catch { continue; }
      const w = this.#waiting.get(a.id);
      if (!w) continue;
      this.#waiting.delete(a.id);
      clearTimeout(w.timer);
      if (a.ok) { const { id, ok, ...rest } = a; w.resolve(rest); } else w.reject(new Error(`state store: ${a.error}`));
    }
  }

  #closed() {
    this.#sock = null;
    this.#buf = '';
    this.up = false;
    for (const w of this.#waiting.values()) { clearTimeout(w.timer); w.reject(new Error('the state store went away')); }
    this.#waiting.clear();
  }

  async call(op, args = {}, timeoutMs = this.timeoutMs) {
    const s = await this.#connect();
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#waiting.delete(id); reject(new Error(`state store: ${op} took over ${timeoutMs} ms`)); }, timeoutMs);
      this.#waiting.set(id, { resolve, reject, timer });
      s.write(`${JSON.stringify({ ...args, id, op })}\n`);
    });
  }

  put(key, file, { durable = false } = {}) { return this.call('put', { key, file, ...(durable ? { durable } : {}) }); }
  get(key, file) { return this.call('get', { key, file }); }
  drop(key) { return this.call('drop', { key }, 10_000); }
  copy(from, to) { return this.call('copy', { from, to }, 10_000); }
  list() { return this.call('list', {}, 10_000); }
  stats() { return this.call('stats', {}, 10_000); }
  checkpoint() { return this.call('checkpoint', {}, 600_000); }

  async ping() {
    try { await this.stats(); return true; } catch { return false; }
  }

  close() { this.#sock?.destroy(); }
}
