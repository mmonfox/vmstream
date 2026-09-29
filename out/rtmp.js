import net from 'node:net';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';

export const AMF_END = Symbol('amf-object-end');

export function amfEncode(...values) {
  const parts = [];
  const str = (s) => {
    const b = Buffer.from(s, 'utf8');
    if (b.length > 0xffff) { const h = Buffer.alloc(5); h[0] = 0x0c; h.writeUInt32BE(b.length, 1); parts.push(h, b); return; }
    const h = Buffer.alloc(3); h[0] = 0x02; h.writeUInt16BE(b.length, 1); parts.push(h, b);
  };
  const key = (k) => { const b = Buffer.from(k, 'utf8'); const h = Buffer.alloc(2); h.writeUInt16BE(b.length); parts.push(h, b); };
  const one = (v) => {
    if (v === null) parts.push(Buffer.from([0x05]));
    else if (v === undefined) parts.push(Buffer.from([0x06]));
    else if (typeof v === 'number') { const b = Buffer.alloc(9); b[0] = 0x00; b.writeDoubleBE(v, 1); parts.push(b); }
    else if (typeof v === 'boolean') parts.push(Buffer.from([0x01, v ? 1 : 0]));
    else if (typeof v === 'string') str(v);
    else if (Array.isArray(v)) { const h = Buffer.alloc(5); h[0] = 0x0a; h.writeUInt32BE(v.length, 1); parts.push(h); v.forEach(one); }
    else if (typeof v === 'object') {
      parts.push(Buffer.from([0x03]));
      for (const [k, x] of Object.entries(v)) { key(k); one(x); }
      parts.push(Buffer.from([0x00, 0x00, 0x09]));
    } else throw new TypeError(`cannot AMF0-encode ${typeof v}`);
  };
  values.forEach(one);
  return Buffer.concat(parts);
}

export function amfDecode(buf) {
  let o = 0;
  const need = (n) => { if (o + n > buf.length) throw new RangeError('AMF0 truncated'); };
  const s16 = () => { need(2); const n = buf.readUInt16BE(o); o += 2; need(n); const s = buf.toString('utf8', o, o + n); o += n; return s; };
  const props = () => {
    const r = {};
    for (;;) {
      const k = s16();
      need(1);
      if (!k && buf[o] === 0x09) { o++; return r; }
      r[k] = val();
    }
  };
  const val = () => {
    need(1);
    const t = buf[o++];
    switch (t) {
      case 0x00: { need(8); const v = buf.readDoubleBE(o); o += 8; return v; }
      case 0x01: need(1); return buf[o++] !== 0;
      case 0x02: return s16();
      case 0x03: return props();
      case 0x05: return null;
      case 0x06: return undefined;
      case 0x08: need(4); o += 4; return props();
      case 0x09: return AMF_END;
      case 0x0a: { need(4); const n = buf.readUInt32BE(o); o += 4; const a = []; for (let i = 0; i < n; i++) a.push(val()); return a; }
      case 0x0b: { need(10); const v = new Date(buf.readDoubleBE(o)); o += 10; return v; }
      case 0x0c: { need(4); const n = buf.readUInt32BE(o); o += 4; need(n); const s = buf.toString('utf8', o, o + n); o += n; return s; }
      default: throw new Error(`AMF0 type 0x${t.toString(16)} not handled`);
    }
  };
  const out = [];
  while (o < buf.length) out.push(val());
  return out;
}

export class FlvParser {
  #buf = Buffer.alloc(0);
  #state = 'header';
  #skip = 0;

  constructor(onTag, onHeader = () => {}) { this.onTag = onTag; this.onHeader = onHeader; }

  push(chunk) {
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    for (;;) {
      if (this.#state === 'header') {
        if (this.#buf.length < 9) return;
        if (this.#buf.toString('latin1', 0, 3) !== 'FLV') throw new Error('not an FLV stream');
        this.#skip = this.#buf.readUInt32BE(5) + 4;
        this.#state = 'skip';
        this.onHeader();
      }
      if (this.#state === 'skip') {
        if (this.#buf.length < this.#skip) return;
        this.#buf = this.#buf.subarray(this.#skip);
        this.#state = 'tag';
      }
      if (this.#buf.length < 11) return;
      const size = this.#buf.readUIntBE(1, 3);
      if (this.#buf.length < 11 + size + 4) return;
      const type = this.#buf[0] & 0x1f;
      const timestamp = (this.#buf.readUIntBE(4, 3) | (this.#buf[7] << 24)) >>> 0;
      const data = Buffer.from(this.#buf.subarray(11, 11 + size));
      this.#buf = this.#buf.subarray(11 + size + 4);
      this.onTag({ type, timestamp, data });
    }
  }
}

export function classifyTag(tag) {
  const d = tag.data;
  if (tag.type === 9 && d.length) {
    if (d[0] & 0x80) {
      let pt = d[0] & 0x0f, track = 0;
      if (pt === 6) {
        if (d[1] >> 4 !== 0) return { video: true, track: -1, key: false, config: false, unsupported: true };
        pt = d[1] & 0x0f;
        track = d[6] ?? 0;
      }
      return { video: true, track, key: ((d[0] >> 4) & 0x07) === 1, config: pt === 0 };
    }
    const key = (d[0] >> 4) === 1;
    const avc = (d[0] & 0x0f) === 7;
    return { video: true, track: 0, key, config: avc && d[1] === 0 };
  }
  if (tag.type === 8 && d.length) {
    if (d[0] >> 4 === 9) {
      let pt = d[0] & 0x0f, track = 0;
      if (pt === 5) { pt = d[1] & 0x0f; track = d[6] ?? 0; }
      return { audio: true, track, config: pt === 0 };
    }
    return { audio: true, track: 0, config: (d[0] >> 4) === 10 && d[1] === 0 };
  }
  return { script: tag.type === 18 };
}

export class VideoGate {
  #dropping = false;
  #joined = new Set([0]);

  pass(c, queueBytes, maxQueueBytes) {
    if (!this.#dropping && queueBytes > maxQueueBytes) { this.#dropping = true; this.#joined.clear(); }
    if (this.#dropping && c.key && c.track === 0 && queueBytes < maxQueueBytes / 2) this.#dropping = false;
    if (!this.#dropping && c.key) this.#joined.add(c.track);
    return !this.#dropping && this.#joined.has(c.track);
  }

  restart() { this.#dropping = false; this.#joined.clear(); }
}

const CSID = { control: 2, command: 3, audio: 4, video: 6, data: 5 };
const OUT_CHUNK = 4096;

export function chunkMessage({ csid, timestamp, type, streamId, payload }, chunkSize = OUT_CHUNK) {
  const ext = timestamp >= 0xffffff;
  const head = Buffer.alloc(1 + 11 + (ext ? 4 : 0));
  head[0] = csid & 0x3f;
  head.writeUIntBE(ext ? 0xffffff : timestamp, 1, 3);
  head.writeUIntBE(payload.length, 4, 3);
  head[7] = type;
  head.writeUInt32LE(streamId, 8);
  if (ext) head.writeUInt32BE(timestamp >>> 0, 12);
  const parts = [head];
  let o = 0;
  const cont = Buffer.alloc(1 + (ext ? 4 : 0));
  cont[0] = 0xc0 | (csid & 0x3f);
  if (ext) cont.writeUInt32BE(timestamp >>> 0, 1);
  for (;;) {
    const n = Math.min(chunkSize, payload.length - o);
    parts.push(payload.subarray(o, o + n));
    o += n;
    if (o >= payload.length) break;
    parts.push(cont);
  }
  return Buffer.concat(parts);
}

export class ChunkReader {
  #buf = Buffer.alloc(0);
  #streams = new Map();
  constructor(onMessage) { this.onMessage = onMessage; this.chunkSize = 128; }

  push(chunk) {
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    while (this.#one());
  }

  #one() {
    const b = this.#buf;
    if (b.length < 1) return false;
    const fmt = b[0] >> 6;
    let csid = b[0] & 0x3f, o = 1;
    if (csid === 0) { if (b.length < 2) return false; csid = 64 + b[1]; o = 2; }
    else if (csid === 1) { if (b.length < 3) return false; csid = 64 + b[1] + b[2] * 256; o = 3; }
    const prev = this.#streams.get(csid) ?? { timestamp: 0, length: 0, type: 0, streamId: 0, delta: 0, ext: false, parts: [], got: 0 };
    const s = { ...prev };
    const hlen = [11, 7, 3, 0][fmt];
    if (b.length < o + hlen) return false;
    let tsField = null;
    if (fmt <= 2) tsField = b.readUIntBE(o, 3);
    if (fmt <= 1) { s.length = b.readUIntBE(o + 3, 3); s.type = b[o + 6]; }
    if (fmt === 0) s.streamId = b.readUInt32LE(o + 7);
    o += hlen;
    const ext = tsField === 0xffffff || (fmt === 3 && prev.ext);
    let ts = tsField;
    if (ext) { if (b.length < o + 4) return false; ts = b.readUInt32BE(o); o += 4; }
    s.ext = ext;
    const starting = prev.got === 0;
    if (starting) {
      if (fmt === 0) s.timestamp = ts;
      else if (fmt === 1 || fmt === 2) { s.delta = ts; s.timestamp = (prev.timestamp + ts) >>> 0; }
      else s.timestamp = (prev.timestamp + prev.delta) >>> 0;
    }
    const n = Math.min(this.chunkSize, s.length - s.got);
    if (b.length < o + n) return false;
    s.parts = starting ? [] : prev.parts;
    s.parts.push(b.subarray(o, o + n));
    s.got = (starting ? 0 : prev.got) + n;
    this.#buf = b.subarray(o + n);
    if (s.got >= s.length) {
      const payload = Buffer.concat(s.parts);
      s.parts = []; s.got = 0;
      this.#streams.set(csid, s);
      this.onMessage({ csid, timestamp: s.timestamp, type: s.type, streamId: s.streamId, payload });
    } else this.#streams.set(csid, s);
    return true;
  }
}

export function parseIngest(url) {
  const u = new URL(url);
  const secure = u.protocol === 'rtmps:';
  if (!secure && u.protocol !== 'rtmp:') throw new Error('ingest must be rtmp:// or rtmps://');
  const app = u.pathname.replace(/^\/+|\/+$/g, '');
  if (!app) throw new Error('ingest URL needs an application, like /live2 or /app');
  return { secure, host: u.hostname, port: Number(u.port) || (secure ? 443 : 1935), app, tcUrl: `${u.protocol}//${u.host}/${app}` };
}

export class RtmpPublisher extends EventEmitter {
  #sock = null;
  #reader = null;
  #txn = 1;
  #pending = new Map();
  #streamId = 0;
  #recv = 0;
  #acked = 0;
  #ackWindow = 2500000;
  #gate = new VideoGate();
  #epoch = null;
  #offset = 0;
  #lastTs = 0;
  #lastAt = 0;
  #rejoined = false;

  constructor({ url, key, maxQueueBytes = 8 * 1024 * 1024, connectTimeoutMs = 10000, tlsOptions = {} }) {
    super();
    this.ingest = parseIngest(url);
    this.key = key;
    this.maxQueueBytes = maxQueueBytes;
    this.connectTimeoutMs = connectTimeoutMs;
    this.tlsOptions = tlsOptions;
    this.state = 'idle';
    this.sentBytes = 0;
    this.frames = 0;
    this.dropped = 0;
  }

  get queueBytes() { return this.#sock?.writableLength ?? 0; }
  stats() { return { state: this.state, sentBytes: this.sentBytes, frames: this.frames, dropped: this.dropped, queueBytes: this.queueBytes }; }

  #write(msg) {
    const bytes = chunkMessage(msg);
    this.sentBytes += bytes.length;
    this.#sock.write(bytes);
  }

  #command(name, args, { streamId = 0, csid = CSID.command } = {}) {
    const txn = this.#txn++;
    this.#write({ csid, timestamp: 0, type: 20, streamId, payload: amfEncode(name, txn, ...args) });
    return txn;
  }

  #call(name, args, opts) {
    const txn = this.#command(name, args, opts);
    return new Promise((resolve, reject) => this.#pending.set(txn, { resolve, reject, name }));
  }

  async connect() {
    const { secure, host, port } = this.ingest;
    this.state = 'connecting';
    const sock = secure
      ? tls.connect({ host, port, servername: host, ...this.tlsOptions })
      : net.connect({ host, port });
    this.#sock = sock;
    sock.setNoDelay(true);
    const fail = (e) => this.#fail(e);
    sock.on('error', fail);
    sock.on('close', () => { this.state = 'closed'; this.#fail(new Error('connection closed')); this.emit('close'); });
    const timer = setTimeout(() => sock.destroy(new Error('RTMP connect timed out')), this.connectTimeoutMs);
    try {
      await new Promise((resolve, reject) => {
        sock.once(secure ? 'secureConnect' : 'connect', resolve);
        sock.once('error', reject);
      });
      await this.#handshake();
      this.#reader = new ChunkReader((m) => this.#onMessage(m));
      sock.on('data', (d) => {
        this.#recv += d.length;
        if (this.#recv - this.#acked >= this.#ackWindow) {
          this.#acked = this.#recv;
          const p = Buffer.alloc(4); p.writeUInt32BE(this.#recv >>> 0);
          this.#write({ csid: CSID.control, timestamp: 0, type: 3, streamId: 0, payload: p });
        }
        try { this.#reader.push(d); } catch (e) { sock.destroy(e); }
      });
      sock.resume();
      const cs = Buffer.alloc(4); cs.writeUInt32BE(OUT_CHUNK);
      this.#write({ csid: CSID.control, timestamp: 0, type: 1, streamId: 0, payload: cs });
      const { app, tcUrl } = this.ingest;
      await this.#call('connect', [{ app, type: 'nonprivate', flashVer: 'FMLE/3.0 (compatible; vmstream)', tcUrl }]);
      this.#command('releaseStream', [null, this.key]);
      this.#command('FCPublish', [null, this.key]);
      const created = await this.#call('createStream', [null]);
      this.#streamId = typeof created[1] === 'number' ? created[1] : 1;
      const started = new Promise((resolve, reject) => { this.#publishWait = { resolve, reject }; });
      this.#command('publish', [null, this.key, 'live'], { streamId: this.#streamId, csid: 8 });
      await started;
      this.state = 'publishing';
    } finally {
      clearTimeout(timer);
    }
  }

  #publishWait = null;

  async #handshake() {
    const sock = this.#sock;
    const c1 = Buffer.alloc(1536);
    c1.writeUInt32BE(0, 0); c1.writeUInt32BE(0, 4);
    randomBytes(1528).copy(c1, 8);
    sock.write(Buffer.concat([Buffer.from([3]), c1]));
    const s = await readExactly(sock, 1 + 1536 + 1536);
    if (s[0] !== 3) throw new Error(`RTMP server answered version ${s[0]}`);
    const s1 = s.subarray(1, 1537);
    sock.write(s1);
  }

  #onMessage(m) {
    switch (m.type) {
      case 1: this.#reader.chunkSize = m.payload.readUInt32BE(0) & 0x7fffffff; break;
      case 5: this.#ackWindow = m.payload.readUInt32BE(0); break;
      case 6: {
        const p = Buffer.alloc(4); p.writeUInt32BE(this.#ackWindow);
        this.#write({ csid: CSID.control, timestamp: 0, type: 5, streamId: 0, payload: p });
        break;
      }
      case 4: {
        if (m.payload.readUInt16BE(0) === 6) {
          const p = Buffer.alloc(6); p.writeUInt16BE(7); m.payload.copy(p, 2, 2, 6);
          this.#write({ csid: CSID.control, timestamp: 0, type: 4, streamId: 0, payload: p });
        }
        break;
      }
      case 17: case 20: {
        let v;
        try { v = amfDecode(m.type === 17 ? m.payload.subarray(1) : m.payload); } catch { return; }
        const [name, txn, , ...rest] = v;
        if (name === '_result' || name === '_error') {
          const p = this.#pending.get(txn);
          if (!p) return;
          this.#pending.delete(txn);
          if (name === '_result') p.resolve(v.slice(2));
          else p.reject(new Error(`${p.name} refused: ${describe(rest[0] ?? v[2])}`));
        } else if (name === 'onStatus') {
          const info = rest[0] ?? {};
          this.emit('status', info);
          const code = String(info.code ?? '');
          if (code === 'NetStream.Publish.Start') { this.#publishWait?.resolve(); this.#publishWait = null; }
          else if (info.level === 'error' || /Failed|BadName|Denied|Rejected|Unpublish/.test(code)) {
            const e = new Error(`publish refused: ${code}${info.description ? ` (${info.description})` : ''}`);
            if (this.#publishWait) { this.#publishWait.reject(e); this.#publishWait = null; } else this.#fail(e);
          }
        }
        break;
      }
      default: break;
    }
  }

  #fail(e) {
    for (const p of this.#pending.values()) p.reject(e);
    this.#pending.clear();
    if (this.#publishWait) { this.#publishWait.reject(e); this.#publishWait = null; }
    if (this.state === 'publishing') { this.state = 'failed'; this.emit('error', e); }
  }

  send(tag) {
    if (this.state !== 'publishing') return false;
    const c = classifyTag(tag);
    if (c.video && !c.config && !this.#gate.pass(c, this.queueBytes, this.maxQueueBytes)) { this.dropped++; return false; }
    if (this.#epoch === null && !c.config && !c.script) {
      this.#epoch = tag.timestamp;
      if (this.#rejoined) this.#offset = this.#lastTs + Math.max(1, Date.now() - this.#lastAt);
    }
    const ts = this.#epoch === null ? this.#lastTs : (this.#offset + Math.max(0, tag.timestamp - this.#epoch)) >>> 0;
    if (!c.config && !c.script) { this.#lastTs = Math.max(this.#lastTs, ts); this.#lastAt = Date.now(); }
    let payload = tag.data, type = tag.type, csid = c.video ? CSID.video : c.audio ? CSID.audio : CSID.data;
    if (c.script) payload = Buffer.concat([amfEncode('@setDataFrame'), tag.data]);
    this.#write({ csid, timestamp: ts, type, streamId: this.#streamId, payload });
    if (c.video && !c.config && c.track === 0) this.frames++;
    return true;
  }

  rejoin() {
    this.#epoch = null;
    this.#rejoined = true;
    this.#gate.restart();
  }

  async close() {
    const sock = this.#sock;
    if (!sock || sock.destroyed) return;
    if (this.state === 'publishing') {
      try {
        this.#command('FCUnpublish', [null, this.key]);
        this.#command('deleteStream', [null, this.#streamId]);
      } catch {}
    }
    this.state = 'closing';
    await new Promise((resolve) => {
      const t = setTimeout(() => { sock.destroy(); resolve(); }, 2000);
      sock.end(() => { clearTimeout(t); resolve(); });
    });
  }
}

function describe(o) {
  if (o && typeof o === 'object') return [o.code, o.description].filter(Boolean).join(': ') || JSON.stringify(o);
  return String(o);
}

function readExactly(sock, n) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let got = 0;
    const onData = (d) => {
      parts.push(d);
      got += d.length;
      if (got >= n) {
        sock.off('data', onData); sock.off('error', onErr); sock.off('close', onClose);
        sock.pause();
        const all = Buffer.concat(parts);
        if (all.length > n) sock.unshift(all.subarray(n));
        resolve(all.subarray(0, n));
      }
    };
    const onErr = (e) => { sock.off('data', onData); reject(e); };
    const onClose = () => { sock.off('data', onData); reject(new Error('closed during handshake')); };
    sock.on('data', onData);
    sock.once('error', onErr);
    sock.once('close', onClose);
  });
}
