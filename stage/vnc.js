import net from 'node:net';
import { join } from 'node:path';
import { encodeFrame, OP } from './ws.js';

const HIGH = 4 * 1024 * 1024;

export function vncSocketPath(vm, env = process.env) {
  const base = env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`;
  return join(base, 'vmstream', `vm${vm}`, 'vnc.sock');
}

export function bridgeVnc(ws, path) {
  const sock = net.connect(path);
  let done = false;
  const end = (code, reason) => {
    if (done) return;
    done = true;
    sock.destroy();
    ws.close(code, reason);
  };

  sock.on('data', (buf) => {
    ws.send(buf);
    if (ws.bufferedAmount > HIGH) sock.pause();
  });
  ws.on('drain', () => sock.resume());
  sock.on('drain', () => ws.resume());
  sock.on('error', (e) => end(1011, e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? 'VM not running' : 'VNC error'));
  sock.on('close', () => end(1000, 'VNC closed'));

  ws.on('message', (data, binary) => {
    if (!binary) return end(1003, 'binary only');
    if (!sock.write(data)) ws.pause();
  });
  ws.on('close', () => {
    done = true;
    sock.destroy();
  });
  return sock;
}

export const ENC = Object.freeze({
  RAW: 0, TIGHT_PNG: -260, CURSOR: -239, DESKTOP_SIZE: -223, LED: -261, QEMU_EXT_KEY: -258,
  QUALITY_6: -26, COMPRESS_2: -254,
});
export const HUB_ENCODINGS = [ENC.TIGHT_PNG, ENC.QUALITY_6, ENC.COMPRESS_2, ENC.CURSOR, ENC.DESKTOP_SIZE, ENC.LED];
export const HUB_PIXEL_FORMAT = Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16, 0, 0, 0]);
const VERSION = Buffer.from('RFB 003.008\n');

export function updateRequest(incremental, w, h, x = 0, y = 0) {
  const b = Buffer.alloc(10);
  b[0] = 3;
  b[1] = incremental ? 1 : 0;
  b.writeUInt16BE(x, 2); b.writeUInt16BE(y, 4); b.writeUInt16BE(w, 6); b.writeUInt16BE(h, 8);
  return b;
}

class Bytes {
  chunks = [];
  length = 0;
  #parts = [];

  push(b) {
    if (!b.length) return;
    this.chunks.push(b);
    this.length += b.length;
  }

  peek(i = 0) {
    for (const c of this.chunks) {
      if (i < c.length) return c[i];
      i -= c.length;
    }
    return undefined;
  }

  take(n) {
    const out = this.#grab(n);
    return out.length === 1 ? out[0] : Buffer.concat(out, n);
  }

  skip(n) {
    const k = Math.min(n, this.length);
    if (k) this.#grab(k);
    return k;
  }

  #grab(n) {
    const out = [];
    let left = n;
    while (left > 0) {
      const c = this.chunks[0];
      if (c.length <= left) {
        out.push(c);
        this.chunks.shift();
        left -= c.length;
      } else {
        out.push(c.subarray(0, left));
        this.chunks[0] = c.subarray(left);
        left = 0;
      }
    }
    this.length -= n;
    this.#parts.push(...out);
    return out;
  }

  cut() {
    const m = this.#parts.length === 1 ? this.#parts[0] : Buffer.concat(this.#parts);
    this.#parts = [];
    return m;
  }

  forget() { this.#parts = []; }
}

class ProtocolError extends Error {}

export class ServerParser {
  #in = new Bytes();
  #st = { step: 'type' };
  #info = null;

  constructor(onMessage) {
    this.onMessage = onMessage;
  }

  push(chunk) {
    this.#in.push(chunk);
    this.#run();
  }

  #run() {
    const q = this.#in;
    const st = this.#st;
    for (;;) {
      switch (st.step) {
        case 'type': {
          if (!q.length) return;
          const t = q.peek(0);
          this.#info = { type: t, rects: [], size: null, cursor: null, led: null };
          if (t === 0) {
            if (q.length < 4) return;
            st.rects = q.take(4).readUInt16BE(2);
            st.step = st.rects ? 'rect' : 'end';
          } else if (t === 1) {
            if (q.length < 6) return;
            st.left = q.take(6).readUInt16BE(4) * 6;
            st.step = 'skip'; st.after = 'end';
          } else if (t === 2) {
            q.take(1);
            st.step = 'end';
          } else if (t === 3) {
            if (q.length < 8) return;
            st.left = Math.abs(q.take(8).readInt32BE(4));
            st.step = 'skip'; st.after = 'end';
          } else {
            throw new ProtocolError(`server message type ${t}`);
          }
          break;
        }
        case 'rect': {
          if (q.length < 12) return;
          const h = q.take(12);
          const r = { x: h.readUInt16BE(0), y: h.readUInt16BE(2), w: h.readUInt16BE(4), h: h.readUInt16BE(6), enc: h.readInt32BE(8), head: h };
          this.#info.rects.push(r.enc);
          st.r = r;
          switch (r.enc) {
            case ENC.TIGHT_PNG: st.step = 'tight'; break;
            case ENC.RAW: st.left = r.w * r.h * 4; st.step = 'skip'; st.after = 'rectdone'; break;
            case ENC.CURSOR: st.step = 'cursor'; break;
            case ENC.LED: st.step = 'led'; break;
            case ENC.DESKTOP_SIZE: this.#info.size = [r.w, r.h]; st.step = 'rectdone'; break;
            case ENC.QEMU_EXT_KEY: st.step = 'rectdone'; break;
            default: throw new ProtocolError(`encoding ${r.enc}`);
          }
          break;
        }
        case 'tight': {
          if (!q.length) return;
          const c = q.take(1)[0] >> 4;
          if (c === 8) { st.left = 3; st.step = 'skip'; st.after = 'rectdone'; }
          else if (c === 9 || c === 10) { st.len = 0; st.n = 0; st.step = 'clen'; }
          else throw new ProtocolError(`TightPNG control ${c << 4}`);
          break;
        }
        case 'clen': {
          if (!q.length) return;
          const b = q.take(1)[0];
          st.len |= st.n < 2 ? (b & 0x7f) << (7 * st.n) : b << 14;
          st.n += 1;
          if (st.n < 3 && b & 0x80) break;
          st.left = st.len; st.step = 'skip'; st.after = 'rectdone';
          break;
        }
        case 'cursor': {
          const { w, h } = st.r;
          const n = w * h * 4 + Math.ceil(w / 8) * h;
          if (q.length < n) return;
          this.#info.cursor = Buffer.concat([st.r.head, q.take(n)]);
          st.step = 'rectdone';
          break;
        }
        case 'led': {
          if (!q.length) return;
          this.#info.led = Buffer.concat([st.r.head, q.take(1)]);
          st.step = 'rectdone';
          break;
        }
        case 'skip': {
          st.left -= q.skip(st.left);
          if (st.left > 0) return;
          st.step = st.after;
          break;
        }
        case 'rectdone':
          st.rects -= 1;
          st.step = st.rects > 0 ? 'rect' : 'end';
          break;
        case 'end': {
          const info = this.#info;
          st.step = 'type';
          this.onMessage(q.cut(), info);
          break;
        }
        default: throw new ProtocolError(`parser step ${st.step}`);
      }
    }
  }
}

function updateOf(rects) {
  const head = Buffer.from([0, 0, rects.length >> 8, rects.length & 255]);
  return Buffer.concat([head, ...rects]);
}

export const HUB_RETRY_MS = 10 * 60_000;

export class VncHub {
  pages = new Set();
  #ready = new Set();
  #up = null;
  #idle = null;
  #fullDue = false;
  #cursor = null;
  #led = null;
  #asked = false;
  #stall = null;
  connects = 0;
  updates = 0;

  constructor(path, { idleMs = 5000, maxBuffered = 16 * 1024 * 1024, leadWaitMs = 1500, log = () => {} } = {}) {
    this.path = path;
    this.idleMs = idleMs;
    this.maxBuffered = maxBuffered;
    this.leadWaitMs = leadWaitMs;
    this.log = log;
  }

  get connected() { return !!this.#up; }

  add(ws, { lead = false } = {}) {
    clearTimeout(this.#idle);
    this.#idle = null;
    const page = { ws, st: 'version', in: new Bytes(), fullSeen: false, lead, behind: 0 };
    this.pages.add(page);
    ws.on('message', (data, binary) => {
      if (!binary) return this.#dropPage(page, 1003, 'binary only');
      page.in.push(data);
      try { this.#pageRead(page); } catch (e) { this.#dropPage(page, 1002, e.message); }
    });
    ws.on('close', () => this.#gone(page));
    ws.send(VERSION);
    this.#connect();
  }

  close(code = 1001, reason = 'closing') {
    for (const p of [...this.pages]) this.#dropPage(p, code, reason);
    this.#closeUp();
  }

  #connect() {
    if (this.#up) return;
    const sock = net.connect(this.path());
    const up = { sock, st: 'version', in: new Bytes(), w: 0, h: 0, name: Buffer.alloc(0), parser: null, ok: false };
    this.#up = up;
    this.#asked = false;
    this.connects += 1;
    sock.setNoDelay?.(true);
    sock.on('data', (d) => {
      if (this.#up !== up) return;
      try { this.#upRead(up, d); } catch (e) {
        if (e instanceof ProtocolError) {
          if (!this.failedAt || Date.now() - this.failedAt >= HUB_RETRY_MS) this.log(`vnc hub: ${e.message}; its pages connect on their own for ${HUB_RETRY_MS / 60_000} min`);
          this.failedAt = Date.now();
        } else this.log(`vnc hub: ${e.message}; connecting again`);
        this.#upGone(up, 1011, 'VNC protocol');
      }
    });
    sock.on('error', (e) => {
      if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') return this.#upGone(up, 1011, 'VM not running');
      if (up.ok && (e.code === 'ECONNRESET' || e.code === 'EPIPE')) return this.#upGone(up, 1000, 'VNC closed');
      this.#upGone(up, 1011, 'VNC error');
    });
    sock.on('end', () => this.#upGone(up, up.ok ? 1000 : 1011, up.ok ? 'VNC closed' : 'VM not running'));
    sock.on('close', () => this.#upGone(up, up.ok ? 1000 : 1011, up.ok ? 'VNC closed' : 'VM not running'));
  }

  #upGone(up, code, reason) {
    if (this.#up !== up) return;
    this.#up = null;
    up.sock.destroy();
    for (const p of [...this.pages]) this.#dropPage(p, code, reason);
  }

  #closeUp() {
    const up = this.#up;
    this.#up = null;
    up?.sock.destroy();
  }

  #upRead(up, d) {
    if (up.parser) return up.parser.push(d);
    const q = up.in;
    q.push(d);
    for (;;) {
      if (up.st === 'version') {
        if (q.length < 12) return;
        const v = q.take(12).toString('latin1');
        if (!/^RFB 003\.\d{3}\n$/.test(v) || Number(v.slice(8, 11)) < 8) throw new ProtocolError(`server version ${JSON.stringify(v)}`);
        up.sock.write(VERSION);
        up.st = 'security';
      } else if (up.st === 'security') {
        if (!q.length) return;
        const n = q.peek(0);
        if (q.length < 1 + n) return;
        const types = [...q.take(1 + n).subarray(1)];
        if (!n || !types.includes(1)) throw new ProtocolError('no None security');
        up.sock.write(Buffer.from([1]));
        up.st = 'result';
      } else if (up.st === 'result') {
        if (q.length < 4) return;
        if (q.take(4).readUInt32BE(0) !== 0) throw new ProtocolError('security refused');
        up.sock.write(Buffer.from([1]));
        up.st = 'init';
      } else if (up.st === 'init') {
        if (q.length < 24) return;
        const len = (q.peek(20) << 24 | q.peek(21) << 16 | q.peek(22) << 8 | q.peek(23)) >>> 0;
        if (q.length < 24 + len) return;
        const si = q.take(24 + len);
        up.w = si.readUInt16BE(0);
        up.h = si.readUInt16BE(2);
        up.name = Buffer.from(si.subarray(24));
        q.forget();
        const enc = Buffer.alloc(4 + 4 * HUB_ENCODINGS.length);
        enc[0] = 2;
        enc.writeUInt16BE(HUB_ENCODINGS.length, 2);
        HUB_ENCODINGS.forEach((e, i) => enc.writeInt32BE(e, 4 + 4 * i));
        up.sock.write(Buffer.concat([Buffer.from([0, 0, 0, 0]), HUB_PIXEL_FORMAT, enc, updateRequest(false, up.w, up.h)]));
        this.#asked = true;
        up.ok = true;
        up.st = 'run';
        up.parser = new ServerParser((m, info) => this.#message(up, m, info));
        const rest = q.chunks;
        q.chunks = [];
        q.length = 0;
        for (const p of this.pages) if (p.st === 'waiting') this.#serverInit(p, false);
        for (const c of rest) up.parser.push(c);
        return;
      }
    }
  }

  #message(up, m, info) {
    if (info.size) [up.w, up.h] = info.size;
    if (info.cursor) this.#cursor = info.cursor;
    if (info.led) this.#led = info.led;
    this.#broadcast(m);
    if (info.type === 0) {
      this.updates += 1;
      for (const p of this.#ready) p.behind += 1;
      this.#asked = false;
      this.#ask();
    }
  }

  #ask() {
    const up = this.#up;
    if (up?.st !== 'run' || this.#asked) return;
    const late = [...this.#ready].filter((p) => p.lead && p.behind > 1);
    if (late.length) {
      this.#stall ??= setTimeout(() => {
        this.#stall = null;
        for (const p of this.#ready) {
          if (!p.lead || p.behind <= 1) continue;
          this.log('vnc hub: a stream page stopped keeping up; dropped');
          this.#dropPage(p, 1013, 'too slow', true);
        }
        this.#ask();
      }, this.leadWaitMs);
      this.#stall.unref?.();
      return;
    }
    clearTimeout(this.#stall);
    this.#stall = null;
    this.#asked = true;
    up.sock.write(updateRequest(true, up.w, up.h));
  }

  #full() {
    if (this.#fullDue) return;
    this.#fullDue = true;
    queueMicrotask(() => {
      this.#fullDue = false;
      const up = this.#up;
      if (up?.st === 'run') {
        this.#asked = true;
        up.sock.write(updateRequest(false, up.w, up.h));
      }
    });
  }

  #broadcast(m) {
    if (!this.#ready.size) return;
    const frame = encodeFrame(OP.BINARY, m);
    for (const p of [...this.#ready]) this.#write(p, frame);
  }

  #write(p, frame) {
    const ws = p.ws;
    if (!ws.open) return;
    if (ws.bufferedAmount > this.maxBuffered) {
      this.log('vnc hub: a page fell too far behind; dropped');
      this.#dropPage(p, 1013, 'too slow', true);
      return;
    }
    ws.socket.write(frame);
  }

  #pageRead(p) {
    const q = p.in;
    for (;;) {
      if (p.st === 'version') {
        if (q.length < 12) return;
        q.take(12); q.forget();
        p.ws.send(Buffer.from([1, 1]));
        p.st = 'security';
      } else if (p.st === 'security') {
        if (!q.length) return;
        if (q.take(1)[0] !== 1) throw new Error('security type');
        q.forget();
        p.ws.send(Buffer.alloc(4));
        p.st = 'clientinit';
      } else if (p.st === 'clientinit') {
        if (!q.length) return;
        q.take(1); q.forget();
        p.st = 'waiting';
        if (this.#up?.st === 'run') this.#serverInit(p);
      } else if (p.st === 'waiting' || p.st === 'run') {
        if (!q.length) return;
        const t = q.peek(0);
        const need = clientMessageLength(q);
        if (need === null) return;
        if (need < 0) throw new Error(`client message type ${t}`);
        const m = q.take(need);
        q.forget();
        if (t === 3) {
          p.behind = Math.max(0, p.behind - 1);
          if (!m[1]) {
            if (p.fullSeen) this.#full();
            p.fullSeen = true;
          }
          this.#ask();
        }
      } else return;
    }
  }

  #serverInit(p, ask = true) {
    const up = this.#up;
    const si = Buffer.alloc(24 + up.name.length);
    si.writeUInt16BE(up.w, 0);
    si.writeUInt16BE(up.h, 2);
    HUB_PIXEL_FORMAT.copy(si, 4);
    si.writeUInt32BE(up.name.length, 20);
    up.name.copy(si, 24);
    p.ws.send(si);
    const cached = [this.#cursor, this.#led].filter(Boolean);
    if (cached.length) p.ws.send(updateOf(cached));
    p.st = 'run';
    this.#ready.add(p);
    if (ask) this.#full();
  }

  #dropPage(p, code, reason, hard = false) {
    if (!this.pages.has(p)) return;
    this.pages.delete(p);
    this.#ready.delete(p);
    if (hard) p.ws.terminate();
    else p.ws.close(code, reason);
    this.#maybeIdle();
    this.#ask();
  }

  #gone(p) {
    if (!this.pages.has(p)) return;
    this.pages.delete(p);
    this.#ready.delete(p);
    this.#maybeIdle();
    this.#ask();
  }

  #maybeIdle() {
    if (this.pages.size || !this.#up || this.#idle) return;
    this.#idle = setTimeout(() => {
      this.#idle = null;
      if (!this.pages.size) this.#closeUp();
    }, this.idleMs);
    this.#idle.unref?.();
  }
}

function clientMessageLength(q) {
  const t = q.peek(0);
  const u8 = (i) => q.peek(i);
  const have = (n) => q.length >= n;
  switch (t) {
    case 0: return 20;
    case 2: return have(4) ? 4 + 4 * ((u8(2) << 8) | u8(3)) : null;
    case 3: return 10;
    case 4: return 8;
    case 5: return 6;
    case 6: {
      if (!have(8)) return null;
      const len = (u8(4) << 24 | u8(5) << 16 | u8(6) << 8 | u8(7)) | 0;
      return 8 + Math.abs(len);
    }
    case 150: return 10;
    case 248: return have(9) ? 9 + u8(8) : null;
    case 250: return 4;
    case 251: return have(8) ? 8 + 16 * u8(6) : null;
    case 255: {
      if (!have(2)) return null;
      if (u8(1) === 0) return 12;
      if (u8(1) === 1) {
        if (!have(4)) return null;
        const op = (u8(2) << 8) | u8(3);
        return op === 2 ? 10 : 4;
      }
      return -1;
    }
    default: return -1;
  }
}
