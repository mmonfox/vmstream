import { connect as netConnect } from 'node:net';

const WORLD_SAVE_MS = 90_000;
const WORLD_LOAD_MS = 300_000;
const CRAFT_MS = 30_000;

export class GuestHelper {
  #path;
  #connect;
  #timeoutMs;
  #sock = null;
  #opening = null;
  #buf = '';
  #wait = null;
  #id = 0;
  #chain = Promise.resolve();

  constructor(path, { timeoutMs = 2000, connect = netConnect } = {}) {
    this.#path = path;
    this.#timeoutMs = timeoutMs;
    this.#connect = connect;
  }

  async ping() {
    const r = await this.#ask('PING');
    return r?.startsWith('PONG ') ? r.slice(5) : null;
  }

  async find(name) {
    const clean = String(name).replace(/[\r\n]/g, ' ').trim();
    if (!clean || Buffer.byteLength(clean) > 200) return null;
    return parseBox(await this.#ask(`FIND ${clean}`));
  }

  async setTime(ms = Date.now()) {
    return (await this.#ask(`TIME ${Math.floor(ms / 1000)}`)) === 'OK';
  }

  async lan(n) {
    return (await this.#ask(`LAN ${n}`)) === 'OK';
  }

  async mine() {
    const r = await this.#ask('MINE');
    if (r === 'NONE') return { none: true };
    if (r === 'NEVER') return { never: true };
    const m = /^MS (\d{1,9})$/.exec(r ?? '');
    return m ? { ms: Number(m[1]) } : null;
  }

  async useMs() {
    const m = /^USE (\d{1,6})$/.exec((await this.#ask('USE')) ?? '');
    return m ? Number(m[1]) : null;
  }

  async saveWorld(copy) {
    const r = await this.#ask(`WORLD SAVE ${copy}`, WORLD_SAVE_MS);
    if (r === 'WORLD -') return { level: null };
    const m = /^WORLD (.{1,255})$/.exec(r ?? '');
    return m ? { level: m[1] } : null;
  }

  async loadWorld(copy) {
    const r = await this.#ask(`WORLD LOAD ${copy ?? '-'}`, WORLD_LOAD_MS);
    return r === 'OK' ? 'ok' : r === 'ERR NOCOPY' ? 'nocopy' : null;
  }

  async dropWorld(copy) {
    return (await this.#ask(`WORLD DROP ${copy}`, WORLD_SAVE_MS)) === 'OK';
  }

  async slots() {
    const r = await this.#ask('SLOTS');
    if (r === 'NONE') return { kind: null, held: null, slots: [] };
    if (!r?.startsWith('SLOTS ')) return null;
    const [first, ...rest] = r.slice(6).split('|');
    const head = /^([a-z_]{1,20}|0) 0 0 0 (\d{1,4}) ?(.*)$/.exec(first);
    const kind = head && head[1] !== '0' ? head[1] : null;
    const held = head && Number(head[2]) > 0 ? { count: Number(head[2]), item: head[3].slice(0, 60) } : null;
    const entry = kind
      ? /^(\d{1,3}) (\d{1,5}) (\d{1,5}) (\d{1,4}) (\d{1,4}) @([a-z_]{1,20})(?: (.*))?$/
      : /^(\d{1,3}) (\d{1,5}) (\d{1,5}) (\d{1,4}) (\d{1,4})()(?: ?(.*))?$/;
    const slots = rest.map((e) => entry.exec(e)).filter(Boolean).map((m) => ({
      n: Number(m[1]), x: Number(m[2]), y: Number(m[3]), size: Number(m[4]), count: Number(m[5]), role: m[6] || null, item: (m[7] ?? '').slice(0, 80),
    })).filter((x) => x.n > 0);
    return { kind, held, slots };
  }

  async craft(what, count = null) {
    const clean = String(what).replace(/[\r\n|]/g, ' ').trim().slice(0, 60);
    if (!clean) return { none: true };
    const r = await this.#ask(`CRAFT ${clean}${count ? ` ${Math.min(64, Math.max(1, Math.round(count)))}` : ''}`, CRAFT_MS);
    if (r === 'NONE') return { none: true };
    if (r === 'TABLE') return { table: true };
    const need = /^NEED (.{1,120})$/.exec(r ?? '');
    if (need) return { need: need[1] };
    const m = /^CRAFT (\d{1,4}) (.{1,80})$/.exec(r ?? '');
    return m ? { made: Number(m[1]), item: m[2] } : null;
  }

  async turn(what) {
    const clean = String(what).replace(/[\r\n|]/g, ' ').trim().slice(0, 60);
    if (!clean) return { none: true };
    const r = await this.#ask(`TURN ${clean}`);
    if (r === 'NONE') return { none: true };
    const m = /^TURN (-?\d{1,3}(?:\.\d)?) (-?\d{1,3}(?:\.\d)?) (\d{1,4}(?:\.\d)?)\|(.*)$/.exec(r ?? '');
    return m ? { yaw: Number(m[1]), pitch: Number(m[2]), dist: Number(m[3]), name: m[4].slice(0, 60) } : null;
  }

  async mode() {
    const r = await this.#ask('STATE');
    return { PLAY: 'play', ITEMS: 'items', MENU: 'menu' }[r] ?? null;
  }

  async fov() {
    const m = /^VIEW (\d+(?:\.\d+)?)$/.exec((await this.#ask('VIEW')) ?? '');
    return m ? Number(m[1]) : null;
  }

  async fps() {
    const m = /^FPS (\d{1,4})$/.exec((await this.#ask('FPS')) ?? '');
    return m ? Number(m[1]) : null;
  }

  async playing() {
    const m = await this.mode();
    return m ? m === 'play' : null;
  }

  close() {
    this.#sock?.destroy();
    this.#sock = null;
  }

  #ask(line, timeoutMs = this.#timeoutMs) {
    const run = () => this.#send(line, timeoutMs);
    const p = this.#chain.then(run, run);
    this.#chain = p.catch(() => {});
    return p;
  }

  async #send(line, timeoutMs) {
    const sock = await this.#open();
    if (!sock) return null;
    const tag = `#${(this.#id = (this.#id % 99999) + 1)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.#wait = null; resolve(null); }, timeoutMs);
      this.#wait = { tag, resolve: (v) => { clearTimeout(timer); this.#wait = null; resolve(v); } };
      sock.write(`${tag} ${line}\n`);
    });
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
        s.setEncoding('utf8');
        s.on('data', (d) => this.#data(d));
        s.on('close', () => { if (this.#sock === s) this.#sock = null; this.#wait?.resolve(null); });
        this.#buf = '';
        this.#sock = s;
        resolve(s);
      });
    }).finally(() => { this.#opening = null; });
    return this.#opening;
  }

  #data(chunk) {
    this.#buf += chunk;
    if (this.#buf.length > 64 * 1024) this.#buf = this.#buf.slice(-1024);
    let i;
    while ((i = this.#buf.indexOf('\n')) >= 0) {
      const line = this.#buf.slice(0, i).replace(/\r$/, '');
      this.#buf = this.#buf.slice(i + 1);
      const w = this.#wait;
      if (!w || !line.startsWith(`${w.tag} `)) continue;
      w.resolve(line.slice(w.tag.length + 1));
    }
  }
}

export function parseBox(reply) {
  const slot = /^SLOT ([1-9])\|(.*)$/.exec(reply ?? '');
  if (slot) return { slot: Number(slot[1]), role: 'slot', name: slot[2] };
  const m = /^BOX (-?\d+) (-?\d+) (\d+) (\d+) ([^|]*)\|(.*)$/.exec(reply ?? '');
  if (!m) return null;
  const [x, y, w, h] = m.slice(1, 5).map(Number);
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h, role: m[5], name: m[6] };
}

export function clickPoint(box, [sw, sh]) {
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  const x = clamp(Math.round(box.x + box.w / 2), 0, sw - 1);
  const y = clamp(Math.round(box.y + box.h / 2), 0, sh - 1);
  return [x, y];
}
