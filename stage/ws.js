import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

export const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const OP = Object.freeze({ CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa });

export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

export class WsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const toBuf = (data) => (typeof data === 'string' ? Buffer.from(data, 'utf8')
  : Buffer.isBuffer(data) ? data
  : ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  : Buffer.from(data));

export function encodeFrame(opcode, payload = Buffer.alloc(0), { fin = true, mask = null } = {}) {
  const data = toBuf(payload);
  const len = data.length;
  const ext = len < 126 ? 0 : len < 65536 ? 2 : 8;
  const key = mask === true ? Buffer.from([1, 2, 3, 4].map(() => Math.floor(Math.random() * 256))) : mask;
  const head = Buffer.alloc(2 + ext + (key ? 4 : 0));
  head[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  head[1] = (key ? 0x80 : 0) | (ext === 0 ? len : ext === 2 ? 126 : 127);
  if (ext === 2) head.writeUInt16BE(len, 2);
  if (ext === 8) head.writeBigUInt64BE(BigInt(len), 2);
  if (!key) return len ? Buffer.concat([head, data]) : head;
  key.copy(head, 2 + ext);
  const body = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) body[i] = data[i] ^ key[i & 3];
  return Buffer.concat([head, body]);
}

export class FrameParser {
  #buf = Buffer.alloc(0);

  constructor({ maxPayload = 16 * 1024 * 1024, masked = true } = {}) {
    this.maxPayload = maxPayload;
    this.masked = masked;
  }

  push(chunk) {
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    const frames = [];
    for (;;) {
      const f = this.#one();
      if (!f) break;
      frames.push(f);
    }
    return frames;
  }

  #one() {
    const b = this.#buf;
    if (b.length < 2) return null;
    const fin = (b[0] & 0x80) !== 0;
    const rsv = b[0] & 0x70;
    const opcode = b[0] & 0x0f;
    const isMasked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;
    if (rsv) throw new WsError(1002, 'reserved bits set');
    if (![0, 1, 2, 8, 9, 10].includes(opcode)) throw new WsError(1002, `unknown opcode ${opcode}`);
    if (this.masked === true && !isMasked) throw new WsError(1002, 'client frames must be masked');
    if (this.masked === false && isMasked) throw new WsError(1002, 'server frames must not be masked');
    if (opcode >= 8 && (!fin || len > 125)) throw new WsError(1002, 'bad control frame');
    if (len === 126) {
      if (b.length < 4) return null;
      len = b.readUInt16BE(2);
      off = 4;
      if (len < 126) throw new WsError(1002, 'length not minimal');
    } else if (len === 127) {
      if (b.length < 10) return null;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new WsError(1009, 'frame too big');
      len = Number(big);
      off = 10;
      if (len < 65536) throw new WsError(1002, 'length not minimal');
    }
    if (len > this.maxPayload) throw new WsError(1009, 'frame too big');
    const keyAt = off;
    if (isMasked) off += 4;
    if (b.length < off + len) return null;
    let payload = b.subarray(off, off + len);
    if (isMasked) {
      const out = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) out[i] = payload[i] ^ b[keyAt + (i & 3)];
      payload = out;
    } else {
      payload = Buffer.from(payload);
    }
    this.#buf = b.subarray(off + len);
    return { fin, opcode, payload };
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
const validCloseCode = (c) => (c >= 1000 && c <= 1014 && ![1004, 1005, 1006].includes(c)) || (c >= 3000 && c <= 4999);

export class WsConn extends EventEmitter {
  #parser;
  #parts = null;
  #closing = false;
  #closed = false;

  constructor(socket, { maxPayload = 16 * 1024 * 1024, protocol = '', masked = true, head = null } = {}) {
    super();
    this.socket = socket;
    this.protocol = protocol;
    this.maxPayload = maxPayload;
    this.isServer = masked;
    this.lastPong = Date.now();
    this.#parser = new FrameParser({ maxPayload, masked });
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('drain', () => this.emit('drain'));
    socket.on('error', () => {});
    socket.on('close', () => this.#finish(1006, ''));
    if (head?.length) queueMicrotask(() => this.#onData(head));
  }

  get open() {
    return !this.#closing && !this.#closed;
  }

  get bufferedAmount() {
    return this.socket.writableLength;
  }

  send(data) {
    if (!this.open) return false;
    const op = typeof data === 'string' ? OP.TEXT : OP.BINARY;
    return this.socket.write(encodeFrame(op, data, { mask: this.isServer ? null : true }));
  }

  ping(data = '') {
    if (this.open) this.socket.write(encodeFrame(OP.PING, data, { mask: this.isServer ? null : true }));
  }

  close(code = 1000, reason = '') {
    if (this.#closing || this.#closed) return;
    this.#closing = true;
    const r = Buffer.from(String(reason).slice(0, 120), 'utf8');
    const body = Buffer.alloc(2 + r.length);
    body.writeUInt16BE(code, 0);
    r.copy(body, 2);
    this.socket.write(encodeFrame(OP.CLOSE, body, { mask: this.isServer ? null : true }));
    this.closeCode = code;
    setTimeout(() => this.terminate(), 3000).unref();
  }

  terminate() {
    this.socket.destroy();
  }

  pause() { this.socket.pause(); }
  resume() { this.socket.resume(); }

  #onData(chunk) {
    let frames;
    try {
      frames = this.#parser.push(chunk);
    } catch (e) {
      this.#fail(e.code ?? 1002, e.message);
      return;
    }
    for (const f of frames) {
      if (this.#closed) return;
      try {
        this.#frame(f);
      } catch (e) {
        this.#fail(e.code ?? 1011, e.message);
        return;
      }
    }
  }

  #frame({ fin, opcode, payload }) {
    if (opcode === OP.PING) {
      if (!this.#closing) this.socket.write(encodeFrame(OP.PONG, payload, { mask: this.isServer ? null : true }));
      return;
    }
    if (opcode === OP.PONG) {
      this.lastPong = Date.now();
      this.emit('pong', payload);
      return;
    }
    if (opcode === OP.CLOSE) {
      if (payload.length === 1) throw new WsError(1002, 'bad close frame');
      let code = 1005;
      let reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        if (!validCloseCode(code)) throw new WsError(1002, `bad close code ${code}`);
        try { reason = utf8.decode(payload.subarray(2)); } catch { throw new WsError(1007, 'bad close reason'); }
      }
      if (!this.#closing) {
        this.#closing = true;
        const echo = Buffer.alloc(2);
        echo.writeUInt16BE(code === 1005 ? 1000 : code, 0);
        this.socket.write(encodeFrame(OP.CLOSE, echo, { mask: this.isServer ? null : true }));
      }
      this.#finish(code, reason);
      this.socket.end();
      return;
    }
    if (this.#closing) return;
    if (opcode === OP.CONT) {
      if (!this.#parts) throw new WsError(1002, 'continuation without a start');
      this.#parts.chunks.push(payload);
      this.#parts.size += payload.length;
      if (this.#parts.size > this.maxPayload) throw new WsError(1009, 'message too big');
      if (fin) {
        const { opcode: op, chunks } = this.#parts;
        this.#parts = null;
        this.#deliver(op, Buffer.concat(chunks));
      }
      return;
    }
    if (this.#parts) throw new WsError(1002, 'new message inside a fragmented one');
    if (!fin) {
      this.#parts = { opcode, chunks: [payload], size: payload.length };
      return;
    }
    this.#deliver(opcode, payload);
  }

  #deliver(opcode, payload) {
    if (opcode === OP.TEXT) {
      let text;
      try { text = utf8.decode(payload); } catch { throw new WsError(1007, 'text is not UTF-8'); }
      this.emit('message', text, false);
    } else {
      this.emit('message', payload, true);
    }
  }

  #fail(code, reason) {
    if (!this.#closed && !this.#closing) {
      const r = Buffer.from(String(reason).slice(0, 120));
      const body = Buffer.alloc(2 + r.length);
      body.writeUInt16BE(code, 0);
      r.copy(body, 2);
      this.socket.write(encodeFrame(OP.CLOSE, body, { mask: this.isServer ? null : true }));
      this.#closing = true;
    }
    this.#finish(code, reason);
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 1000).unref();
  }

  #finish(code, reason) {
    if (this.#closed) return;
    this.#closed = true;
    this.closeCode ??= code;
    this.emit('close', code, reason);
  }
}

export function upgrade(req, socket, head, { protocols = [], maxPayload } = {}) {
  const key = req.headers['sec-websocket-key'];
  const tokens = (h) => String(h ?? '').toLowerCase().split(',').map((s) => s.trim());
  const ok = req.method === 'GET'
    && tokens(req.headers.upgrade).includes('websocket')
    && tokens(req.headers.connection).includes('upgrade')
    && req.headers['sec-websocket-version'] === '13'
    && typeof key === 'string' && Buffer.from(key, 'base64').length === 16;
  if (!ok) {
    refuse(socket, 400, 'Bad Request');
    return null;
  }
  const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const protocol = offered.length ? protocols.find((p) => offered.includes(p)) : '';
  if (offered.length && !protocol) {
    refuse(socket, 400, 'Bad Request');
    return null;
  }
  const lines = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
  ];
  if (protocol) lines.push(`Sec-WebSocket-Protocol: ${protocol}`);
  socket.write(lines.join('\r\n') + '\r\n\r\n');
  return new WsConn(socket, { protocol, maxPayload, head });
}

export function refuse(socket, status, text) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
