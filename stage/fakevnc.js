import net from 'node:net';
import { rmSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const LED = -261;
const CURSOR = -239;

const ARROW = [
  'B...........', 'BB..........', 'BWB.........', 'BWWB........', 'BWWWB.......', 'BWWWWB......', 'BWWWWWB.....',
  'BWWWWWWB....', 'BWWWWWWWB...', 'BWWWWWWWWB..', 'BWWWWWWWWWB.', 'BWWWWWWBBBBB', 'BWWWBWWB....', 'BWWBBWWB....',
  'BWB..BWWB...', 'BB...BWWB...', 'B.....BWWB..', '......BWWB..', '.......BB...',
];
export const ARROW_CURSOR = { w: 12, h: 19, hotx: 0, hoty: 0, rows: ARROW };

export class FakeVnc {
  constructor({ w = 1024, h = 768, bg = [16, 84, 70], name = 'fake' } = {}) {
    Object.assign(this, { w, h, name });
    this.px = new Uint8Array(w * h * 3);
    this.clients = new Set();
    this.leds = { caps: false, num: true, scroll: false };
    this.cursor = ARROW_CURSOR;
    this.fill(0, 0, w, h, bg);
    for (let y = 0; y < h; y++) {
      const k = 0.75 + (0.35 * y) / h;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 3;
        for (let c = 0; c < 3; c++) this.px[i + c] = Math.min(255, bg[c] * k);
      }
    }
    this.fill(0, h - Math.round(h / 24), w, Math.round(h / 24), [12, 14, 18]);
    this.dirty = null;
  }

  fill(x, y, w, h, [r, g, b]) {
    x = Math.max(0, Math.round(x)); y = Math.max(0, Math.round(y));
    const x2 = Math.min(this.w, x + Math.round(w));
    const y2 = Math.min(this.h, y + Math.round(h));
    for (let j = y; j < y2; j++) {
      for (let i = x; i < x2; i++) {
        const o = (j * this.w + i) * 3;
        this.px[o] = r; this.px[o + 1] = g; this.px[o + 2] = b;
      }
    }
    if (x2 > x && y2 > y) this.#damage(x, y, x2 - x, y2 - y);
  }

  setLeds(l) {
    Object.assign(this.leds, l);
    for (const c of this.clients) if (c.wantsLed) c.ledDue = true;
    this.#flush();
  }

  setCursor(c) {
    this.cursor = c;
    for (const cl of this.clients) if (cl.wantsCursor) cl.cursorDue = true;
    this.#flush();
  }

  #damage(x, y, w, h) {
    const d = this.dirty;
    if (!d) this.dirty = { x, y, w, h };
    else {
      const x1 = Math.min(d.x, x);
      const y1 = Math.min(d.y, y);
      this.dirty = { x: x1, y: y1, w: Math.max(d.x + d.w, x + w) - x1, h: Math.max(d.y + d.h, y + h) - y1 };
    }
    queueMicrotask(() => this.#flush());
  }

  #flush() {
    const d = this.dirty;
    for (const c of this.clients) {
      if (d) c.damage = c.damage ? union(c.damage, d) : { ...d };
      if (c.pending && (c.damage || c.ledDue || c.cursorDue)) this.#update(c);
    }
    this.dirty = null;
  }

  listen(path) {
    mkdirSync(dirname(path), { recursive: true });
    rmSync(path, { force: true });
    this.server = net.createServer((s) => this.#client(s));
    return new Promise((ok) => this.server.listen(path, ok));
  }

  close() {
    for (const c of this.clients) c.sock.destroy();
    return new Promise((ok) => (this.server ? this.server.close(() => ok()) : ok()));
  }

  #client(sock) {
    const c = { sock, buf: Buffer.alloc(0), stage: 'version', fmt: { bpp: 32, big: false, rs: 16, gs: 8, bs: 0 }, pending: false, damage: null, wantsLed: false, ledDue: false, wantsCursor: false, cursorDue: false };
    sock.on('error', () => {});
    sock.on('close', () => this.clients.delete(c));
    sock.write('RFB 003.008\n');
    sock.on('data', (d) => {
      c.buf = Buffer.concat([c.buf, d]);
      while (this.#step(c));
    });
  }

  #take(c, n) {
    if (c.buf.length < n) return null;
    const out = c.buf.subarray(0, n);
    c.buf = c.buf.subarray(n);
    return out;
  }

  #step(c) {
    const b = c.buf;
    switch (c.stage) {
      case 'version':
        if (!this.#take(c, 12)) return false;
        c.sock.write(Buffer.from([1, 1]));
        c.stage = 'security';
        return true;
      case 'security':
        if (!this.#take(c, 1)) return false;
        c.sock.write(Buffer.from([0, 0, 0, 0]));
        c.stage = 'init';
        return true;
      case 'init': {
        if (!this.#take(c, 1)) return false;
        const name = Buffer.from(this.name);
        const si = Buffer.alloc(24 + name.length);
        si.writeUInt16BE(this.w, 0);
        si.writeUInt16BE(this.h, 2);
        Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]).copy(si, 4);
        si.writeUInt32BE(name.length, 20);
        name.copy(si, 24);
        c.sock.write(si);
        this.clients.add(c);
        c.stage = 'run';
        return true;
      }
      default: {
        if (!b.length) return false;
        const type = b[0];
        if (type === 0) {
          const m = this.#take(c, 20);
          if (!m) return false;
          c.fmt = { bpp: m[4], big: !!m[6], rs: m[14], gs: m[15], bs: m[16] };
          return true;
        }
        if (type === 2) {
          if (b.length < 4) return false;
          const n = b.readUInt16BE(2);
          const m = this.#take(c, 4 + n * 4);
          if (!m) return false;
          for (let i = 0; i < n; i++) {
            const e = m.readInt32BE(4 + i * 4);
            if (e === LED) { c.wantsLed = true; c.ledDue = true; }
            if (e === CURSOR) { c.wantsCursor = true; c.cursorDue = true; }
          }
          return true;
        }
        if (type === 3) {
          const m = this.#take(c, 10);
          if (!m) return false;
          c.pending = true;
          if (!m[1]) c.damage = { x: 0, y: 0, w: this.w, h: this.h };
          if (c.damage || c.ledDue || c.cursorDue) this.#update(c);
          return true;
        }
        const size = { 4: 8, 5: 6 }[type];
        if (size) return !!this.#take(c, size);
        if (type === 6) {
          if (b.length < 8) return false;
          return !!this.#take(c, 8 + b.readUInt32BE(4));
        }
        c.sock.destroy();
        return false;
      }
    }
  }

  #update(c) {
    const rects = [];
    let n = 0;
    if (c.ledDue) {
      const hd = Buffer.alloc(13);
      hd.writeInt32BE(LED, 8);
      hd[12] = (this.leds.scroll ? 1 : 0) | (this.leds.num ? 2 : 0) | (this.leds.caps ? 4 : 0);
      rects.push(hd);
      n += 1;
      c.ledDue = false;
    }
    if (c.cursorDue) {
      const k = this.cursor ?? { w: 0, h: 0, hotx: 0, hoty: 0, rows: [] };
      const hd = Buffer.alloc(12);
      hd.writeUInt16BE(k.hotx, 0); hd.writeUInt16BE(k.hoty, 2); hd.writeUInt16BE(k.w, 4); hd.writeUInt16BE(k.h, 6);
      hd.writeInt32BE(CURSOR, 8);
      const pix = Buffer.alloc(k.w * k.h * 4);
      const stride = Math.ceil(k.w / 8);
      const mask = Buffer.alloc(stride * k.h);
      const { rs, gs, bs, big } = c.fmt;
      for (let y = 0; y < k.h; y++) {
        for (let x = 0; x < k.w; x++) {
          const ch = k.rows[y][x];
          const v = ch === 'W' ? ((255 << rs) | (255 << gs) | (255 << bs)) >>> 0 : 0;
          if (big) pix.writeUInt32BE(v, (y * k.w + x) * 4); else pix.writeUInt32LE(v, (y * k.w + x) * 4);
          if (ch !== '.') mask[y * stride + (x >> 3)] |= 0x80 >> (x & 7);
        }
      }
      rects.push(hd, pix, mask);
      n += 1;
      c.cursorDue = false;
    }
    const d = c.damage;
    if (d) {
      const hd = Buffer.alloc(12);
      hd.writeUInt16BE(d.x, 0); hd.writeUInt16BE(d.y, 2); hd.writeUInt16BE(d.w, 4); hd.writeUInt16BE(d.h, 6);
      hd.writeInt32BE(0, 8);
      const body = Buffer.alloc(d.w * d.h * 4);
      const { rs, gs, bs, big } = c.fmt;
      let o = 0;
      for (let y = d.y; y < d.y + d.h; y++) {
        for (let x = d.x; x < d.x + d.w; x++) {
          const i = (y * this.w + x) * 3;
          const v = ((this.px[i] << rs) | (this.px[i + 1] << gs) | (this.px[i + 2] << bs)) >>> 0;
          if (big) body.writeUInt32BE(v, o); else body.writeUInt32LE(v, o);
          o += 4;
        }
      }
      rects.push(hd, body);
      n += 1;
      c.damage = null;
    }
    const head = Buffer.from([0, 0, n >> 8, n & 255]);
    c.pending = false;
    c.sock.write(Buffer.concat([head, ...rects]));
  }
}

function union(a, b) {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}
