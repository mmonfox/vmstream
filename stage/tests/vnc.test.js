import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStage } from '../server.js';
import { vncSocketPath, bridgeVnc, ServerParser, HUB_ENCODINGS, HUB_PIXEL_FORMAT } from '../vnc.js';
import { upgrade, encodeFrame, FrameParser, OP } from '../ws.js';
import { FakeVnc } from '../fakevnc.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'stage-vnc-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(ok, what, ms = 3000) {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

function reader(ws) {
  let buf = Buffer.alloc(0);
  let wake = null;
  ws.binaryType = 'arraybuffer';
  ws.addEventListener('message', (e) => {
    assert.ok(e.data instanceof ArrayBuffer, 'VNC comes as binary frames');
    buf = Buffer.concat([buf, Buffer.from(e.data)]);
    wake?.();
  });
  return async (n) => {
    while (buf.length < n) await new Promise((r) => { wake = r; });
    const out = buf.subarray(0, n);
    buf = buf.subarray(n);
    return out;
  };
}

const rectHead = (x, y, w, h, enc) => {
  const b = Buffer.alloc(12);
  b.writeUInt16BE(x, 0); b.writeUInt16BE(y, 2); b.writeUInt16BE(w, 4); b.writeUInt16BE(h, 6); b.writeInt32BE(enc, 8);
  return b;
};
const compact = (n) => (n < 128 ? [n] : n < 16384 ? [(n & 0x7f) | 0x80, n >> 7] : [(n & 0x7f) | 0x80, ((n >> 7) & 0x7f) | 0x80, n >> 14]);
const data = (n, seed) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255));
const R = {
  fill: (x, y, w, h, rgb) => Buffer.concat([rectHead(x, y, w, h, -260), Buffer.from([0x80, ...rgb])]),
  jpeg: (x, y, w, h, n, seed = 1) => Buffer.concat([rectHead(x, y, w, h, -260), Buffer.from([0x90, ...compact(n)]), data(n, seed)]),
  png: (x, y, w, h, n, seed = 2) => Buffer.concat([rectHead(x, y, w, h, -260), Buffer.from([0xa0, ...compact(n)]), data(n, seed)]),
  cursor: (hotx, hoty, w, h, seed = 3) => Buffer.concat([rectHead(hotx, hoty, w, h, -239), data(w * h * 4, seed), Buffer.alloc(Math.ceil(w / 8) * h, 0xff)]),
  led: (bits) => Buffer.concat([rectHead(0, 0, 0, 0, -261), Buffer.from([bits])]),
  size: (w, h) => rectHead(0, 0, w, h, -223),
  raw: (x, y, w, h) => Buffer.concat([rectHead(x, y, w, h, 0), data(w * h * 4, 4)]),
  odd: (enc) => Buffer.concat([rectHead(0, 0, 4, 4, enc), Buffer.alloc(16)]),
};
const update = (...rects) => Buffer.concat([Buffer.from([0, 0, rects.length >> 8, rects.length & 255]), ...rects]);

class ScriptedVnc {
  constructor({ w = 64, h = 48, name = 'scripted', piece = [1, 3, 7, 13, 101, 997, 4093] } = {}) {
    Object.assign(this, { w, h, name, piece });
    this.queue = [];
    this.conns = [];
    this.sent = [];
  }

  get connections() { return this.conns.length; }

  listen(path) {
    this.server = net.createServer((s) => this.#conn(s));
    return new Promise((ok) => this.server.listen(path, ok));
  }

  close() {
    for (const c of this.conns) c.sock.destroy();
    return new Promise((ok) => this.server.close(() => ok()));
  }

  push(...msgs) {
    this.queue.push(...msgs);
    for (const c of this.conns) if (c.pending && !c.closed) this.#next(c);
  }

  #conn(sock) {
    const c = { sock, buf: Buffer.alloc(0), st: 'version', got: [], pending: false, out: Promise.resolve(), k: 0 };
    this.conns.push(c);
    this.last = c;
    sock.on('error', () => {});
    sock.on('close', () => { c.closed = true; });
    sock.write('RFB 003.008\n');
    sock.on('data', (d) => {
      c.buf = Buffer.concat([c.buf, d]);
      for (;;) {
        const need = { version: 12, security: 1, init: 1 }[c.st]
          ?? ({ 0: 20, 3: 10 }[c.buf[0]] ?? (c.buf[0] === 2 && c.buf.length >= 4 ? 4 + 4 * c.buf.readUInt16BE(2) : Infinity));
        if (!c.buf.length || c.buf.length < need) return;
        const m = c.buf.subarray(0, need);
        c.buf = c.buf.subarray(need);
        if (c.st === 'version') { sock.write(Buffer.from([1, 1])); c.st = 'security'; }
        else if (c.st === 'security') { sock.write(Buffer.alloc(4)); c.st = 'init'; }
        else if (c.st === 'init') {
          const nm = Buffer.from(this.name);
          const si = Buffer.alloc(24 + nm.length);
          si.writeUInt16BE(this.w, 0); si.writeUInt16BE(this.h, 2);
          Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]).copy(si, 4);
          si.writeUInt32BE(nm.length, 20); nm.copy(si, 24);
          sock.write(si);
          c.shared = m[0];
          c.st = 'run';
        } else {
          c.got.push(Buffer.from(m));
          if (m[0] === 3) {
            if (!m[1]) this.#send(c, update(R.png(0, 0, this.w, this.h, 20000, this.sent.length)));
            else { c.pending = true; this.#next(c); }
          }
        }
      }
    });
  }

  #next(c) {
    if (!c.pending || !this.queue.length) return;
    c.pending = false;
    this.#send(c, this.queue.shift());
  }

  #send(c, msg) {
    this.sent.push(msg);
    c.out = c.out.then(async () => {
      for (let i = 0; i < msg.length;) {
        const n = this.piece[c.k++ % this.piece.length];
        if (c.closed) return;
        c.sock.write(msg.subarray(i, i + n));
        i += n;
        await new Promise((r) => setImmediate(r));
      }
    });
  }

  got(type, c = this.last) { return c.got.filter((m) => m[0] === type); }
}

async function page(stage, vm = 1, query = '') {
  const ws = new WebSocket(`${stage.url.replace('http', 'ws')}vnc/${vm}${query}`, ['binary']);
  ws.binaryType = 'arraybuffer';
  const frames = [];
  let wake = null;
  ws.addEventListener('message', (e) => { frames.push(Buffer.from(e.data)); wake?.(); });
  const closed = once(ws, 'close');
  const next = async () => {
    while (!frames.length) await new Promise((r) => { wake = r; });
    return frames.shift();
  };
  await once(ws, 'open');
  assert.equal((await next()).toString(), 'RFB 003.008\n');
  ws.send(Buffer.from('RFB 003.008\n'));
  assert.deepEqual([...(await next())], [1, 1]);
  ws.send(Buffer.from([1]));
  assert.equal((await next()).readUInt32BE(0), 0);
  ws.send(Buffer.from([1]));
  const si = await next();
  const p = { ws, frames, next, closed, w: si.readUInt16BE(0), h: si.readUInt16BE(2), pf: si.subarray(4, 20), name: si.subarray(24).toString() };
  p.ask = () => ws.send(Buffer.from([3, 1, 0, 0, 0, 0, 0, p.w, 0, p.h]));
  const enc = Buffer.alloc(4 + 4 * 3);
  enc[0] = 2; enc.writeUInt16BE(3, 2); enc.writeInt32BE(1, 4); enc.writeInt32BE(7, 8); enc.writeInt32BE(-239, 12);
  ws.send(Buffer.concat([Buffer.from([0, 0, 0, 0]), HUB_PIXEL_FORMAT, enc, Buffer.from([3, 0, 0, 0, 0, 0, 0, p.w, 0, p.h])]));
  return p;
}

function assertWhole(frames) {
  for (const f of frames) {
    const got = [];
    const parser = new ServerParser((m) => got.push(m));
    parser.push(f);
    assert.equal(got.length, 1, 'one message per frame');
    assert.ok(got[0].equals(f), 'and all of it');
  }
}

test('the socket path is $XDG_RUNTIME_DIR/vmstream/vm<n>/vnc.sock', () => {
  assert.equal(vncSocketPath(2, { XDG_RUNTIME_DIR: '/run/user/1000' }), '/run/user/1000/vmstream/vm2/vnc.sock');
});

test('bridgeVnc: bytes go both ways between a WebSocket and a unix socket, and a close on either side ends both', async () => {
  const dir = tmp();
  const path = join(dir, 'vm1', 'vnc.sock');
  mkdirSync(join(dir, 'vm1'));
  const got = [];
  let peer = null;
  const fake = net.createServer((s) => {
    peer = s;
    s.write(Buffer.from('RFB 003.008\n'));
    s.on('data', (d) => got.push(d));
  });
  fake.listen(path);
  await once(fake, 'listening');
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => {
    const ws = upgrade(req, socket, head, { protocols: ['binary'] });
    if (ws) bridgeVnc(ws, path);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${server.address().port}/`;
  const ws = new WebSocket(url, ['binary']);
  const read = reader(ws);
  await once(ws, 'open');
  assert.equal((await read(12)).toString(), 'RFB 003.008\n');
  ws.send(new TextEncoder().encode('RFB 003.008\n'));
  const big = Buffer.alloc(200_000, 0xab);
  peer.write(big);
  assert.ok((await read(big.length)).equals(big));
  ws.send(new Uint8Array([3, 0, 0, 0, 0, 0, 4, 0, 3, 0]));
  await until(() => Buffer.concat(got).length >= 22, 'the request');
  assert.equal(Buffer.concat(got).subarray(12).toString('hex'), '03000000000004000300');
  peer.end();
  await once(ws, 'close');
  const ws2 = new WebSocket(url);
  await once(ws2, 'open');
  await sleep(20);
  const closed = once(peer, 'close');
  ws2.close();
  await closed;
  server.close();
  fake.close();
  rmSync(dir, { recursive: true, force: true });
});

test('no VNC socket (the VM is not running): the WebSocket closes and the page can retry', async () => {
  const dir = tmp();
  const stage = await startStage({ port: 0, watchFiles: false, log: () => {}, socketPath: () => join(dir, 'missing.sock') });
  const ws = new WebSocket(`${stage.url.replace('http', 'ws')}vnc/2`);
  const [ev] = await once(ws, 'close');
  assert.equal(ev.code, 1011);
  assert.equal(ev.reason, 'VM not running');
  await stage.close();
  rmSync(dir, { recursive: true, force: true });
});

test('through the hub, the fake RFB server (raw encoding) gives a page its picture, cursor and LED state', async () => {
  const dir = tmp();
  const vnc = new FakeVnc({ w: 16, h: 12 });
  await vnc.listen(join(dir, 'vm1.sock'));
  const stage = await startStage({ port: 0, watchFiles: false, log: () => {}, socketPath: (vm) => join(dir, `vm${vm}.sock`), vncHub: {} });
  const p = await page(stage);
  assert.deepEqual([p.w, p.h, p.name], [16, 12, 'fake']);
  assert.ok(p.pf.equals(HUB_PIXEL_FORMAT), "the ServerInit carries the hub's pixel format");
  const m = await p.next();
  assertWhole([m]);
  assert.equal(m.readUInt16BE(2), 3, 'the LEDs, the cursor and the picture');
  assert.equal(m.readInt32BE(4 + 8), -261);
  assert.equal(m[4 + 12], 2, 'num lock on, the others off');
  p.ws.close();
  await stage.close();
  await vnc.close();
  rmSync(dir, { recursive: true, force: true });
});

test("the fake server sends the guest's cursor (image, hotspot, mask) to a client that asks for it, as QEMU does", async () => {
  const dir = tmp();
  const vnc = new FakeVnc({ w: 16, h: 12 });
  const path = join(dir, 'vm1.sock');
  await vnc.listen(path);
  const sock = net.connect(path);
  let buf = Buffer.alloc(0);
  let wake = null;
  sock.on('data', (d) => { buf = Buffer.concat([buf, d]); wake?.(); });
  const read = async (n) => {
    while (buf.length < n) await new Promise((r) => { wake = r; });
    const out = buf.subarray(0, n);
    buf = buf.subarray(n);
    return out;
  };
  await read(12);
  sock.write('RFB 003.008\n');
  await read(2);
  sock.write(Buffer.from([1]));
  await read(4);
  sock.write(Buffer.from([1]));
  const init = await read(24);
  await read(init.readUInt32BE(20));
  const enc = Buffer.alloc(8);
  enc[0] = 2;
  enc.writeUInt16BE(1, 2);
  enc.writeInt32BE(-239, 4);
  sock.write(enc);
  sock.write(Buffer.from([3, 1, 0, 0, 0, 0, 0, 16, 0, 12]));
  const head = await read(4);
  assert.equal(head.readUInt16BE(2), 1, 'one rect: the cursor');
  const rect = await read(12);
  const [hotx, hoty, w, h, e] = [rect.readUInt16BE(0), rect.readUInt16BE(2), rect.readUInt16BE(4), rect.readUInt16BE(6), rect.readInt32BE(8)];
  assert.deepEqual([hotx, hoty, w, h, e], [0, 0, 12, 19, -239], 'the arrow, hotspot at its tip');
  const pix = await read(w * h * 4);
  const mask = await read(Math.ceil(w / 8) * h);
  assert.equal(mask[0] & 0x80, 0x80, 'the tip pixel is drawn');
  assert.equal(pix.readUInt32LE(0), 0, 'in the outline colour, black');
  assert.equal(pix.readUInt32LE((2 * w + 1) * 4) & 0xffffff, 0xffffff, 'with a white fill inside');
  sock.destroy();
  await vnc.close();
  rmSync(dir, { recursive: true, force: true });
});

test('the hub: one upstream for two pages, whole messages to both, a late page gets the cursor, the LEDs and a full picture', async () => {
  const dir = tmp();
  const vnc = new ScriptedVnc();
  await vnc.listen(join(dir, 'vm1.sock'));
  const stage = await startStage({ port: 0, watchFiles: false, log: () => {}, socketPath: (vm) => join(dir, `vm${vm}.sock`), vncHub: {} });
  const a = await page(stage);
  assert.deepEqual([a.w, a.h, a.name], [64, 48, 'scripted']);
  await until(() => vnc.got(3).length >= 1, 'the first request');
  const c = vnc.last;
  assert.equal(c.shared, 1, 'ClientInit: shared');
  assert.ok(vnc.got(0)[0].subarray(4).equals(HUB_PIXEL_FORMAT), "noVNC's pixel format");
  const encs = vnc.got(2)[0];
  assert.deepEqual(Array.from({ length: encs.readUInt16BE(2) }, (_, i) => encs.readInt32BE(4 + 4 * i)), HUB_ENCODINGS);
  assert.deepEqual(HUB_ENCODINGS, [-260, -26, -254, -239, -223, -261], 'TightPNG, quality 6, compression 2, cursor, size, LEDs; no CopyRect, Tight or ZRLE');
  assert.equal(vnc.got(3)[0][1], 0, 'the first request is for the whole picture');
  const full1 = await a.next();
  assert.ok(full1.equals(vnc.sent[0]), 'the full update, whole, though it came in odd pieces');
  const cursor = R.cursor(1, 2, 3, 2);
  const led = R.led(4);
  const inc = [
    update(R.fill(0, 0, 8, 8, [1, 2, 3]), R.jpeg(8, 0, 16, 16, 200)),
    update(R.png(0, 16, 64, 32, 17000), cursor),
    update(led),
    Buffer.from([2]),
  ];
  vnc.push(...inc);
  for (const m of inc) assert.ok((await a.next()).equals(m), 'each message whole and in order');
  assert.ok(vnc.got(3).length >= 5 && vnc.got(3).slice(1).every((r) => r[1] === 1), 'one incremental request after each update');
  const fullsBefore = vnc.got(3).filter((r) => !r[1]).length;
  const b = await page(stage);
  const cached = await b.next();
  assert.ok(cached.equals(update(cursor, led)), 'straight away: the last cursor and LED state');
  await until(() => vnc.got(3).filter((r) => !r[1]).length === fullsBefore + 1, 'a full request for the new page');
  const fullA = await a.next();
  const fullB = await b.next();
  assert.ok(fullA.equals(fullB) && fullA.readInt32BE(4 + 8) === -260 && fullA.readUInt16BE(4 + 4) === 64, 'the full picture goes to both');
  const more = [update(R.fill(1, 1, 2, 2, [9, 9, 9])), update(R.size(80, 60)), update(R.jpeg(0, 0, 80, 60, 5000))];
  vnc.push(...more);
  for (const m of more) {
    assert.ok((await a.next()).equals(m));
    assert.ok((await b.next()).equals(m));
  }
  await sleep(30);
  assert.equal(vnc.got(3).filter((r) => !r[1]).length, fullsBefore + 1, "a new page's own first full request isn't asked twice");
  a.ws.send(Buffer.from([3, 0, 0, 0, 0, 0, 0, 1, 0, 1]));
  await until(() => vnc.got(3).filter((r) => !r[1]).length === fullsBefore + 2, 'the passed-on full request');
  const again = vnc.got(3).filter((r) => !r[1]).at(-1);
  assert.deepEqual([again.readUInt16BE(6), again.readUInt16BE(8)], [80, 60], 'for the whole picture, at the new size');
  assertWhole([await a.next(), await b.next()]);
  const c3 = await page(stage);
  assert.deepEqual([c3.w, c3.h], [80, 60]);
  assert.equal(vnc.connections, 1, 'one upstream for every page');
  assertWhole([full1, ...a.frames, ...b.frames]);
  for (const p of [a, b, c3]) p.ws.close();
  await stage.close();
  await vnc.close();
  rmSync(dir, { recursive: true, force: true });
});

test('the hub drops a page that falls behind, and the others carry on', async () => {
  const dir = tmp();
  const logs = [];
  const vnc = new ScriptedVnc({ piece: [65536] });
  await vnc.listen(join(dir, 'vm1.sock'));
  const stage = await startStage({ port: 0, watchFiles: false, log: (s) => logs.push(s), socketPath: (vm) => join(dir, `vm${vm}.sock`), vncHub: { maxBuffered: 256 * 1024 } });
  const a = await page(stage);
  await a.next();
  const s = net.connect(stage.port, '127.0.0.1');
  await once(s, 'connect');
  s.on('error', () => {});
  s.write(`GET /vnc/1 HTTP/1.1\r\nHost: 127.0.0.1:${stage.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: binary\r\n\r\n`);
  const fp = new FrameParser({ masked: false });
  let got = Buffer.alloc(0);
  let headers = true;
  s.on('data', (d) => {
    if (headers) {
      const at = d.indexOf('\r\n\r\n');
      if (at < 0) return;
      headers = false;
      d = d.subarray(at + 4);
    }
    for (const f of fp.push(d)) if (f.opcode === OP.BINARY) got = Buffer.concat([got, f.payload]);
  });
  const say = (b) => s.write(encodeFrame(OP.BINARY, b, { mask: true }));
  await until(() => got.length >= 12, 'the version');
  say(Buffer.from('RFB 003.008\n'));
  await until(() => got.length >= 14, 'the security types');
  say(Buffer.from([1]));
  await until(() => got.length >= 18, 'the result');
  say(Buffer.from([1]));
  await until(() => got.length >= 18 + 24 + 8, 'the ServerInit');
  s.pause();
  await a.next();

  const dropped = () => logs.some((l) => l.includes('fell too far behind'));
  let n = 0;
  while (!dropped()) {
    assert.ok(n < 400, 'the slow page was never dropped');
    const batch = Array.from({ length: 8 }, () => update(R.png(0, 0, 64, 48, 512 * 1024, n++)));
    vnc.push(...batch);
    for (const m of batch) assert.ok((await a.next()).equals(m), 'the good page gets every update whole');
  }
  assert.ok(a.ws.readyState === WebSocket.OPEN, 'and stays');
  s.destroy();
  assert.equal(vnc.connections, 1);
  a.ws.close();
  await stage.close();
  await vnc.close();
  rmSync(dir, { recursive: true, force: true });
});

test('the hub keeps pace with a stream page: it waits while the page is behind, drops one that stops asking, and other pages just follow', async () => {
  const dir = tmp();
  const logs = [];
  const vnc = new ScriptedVnc();
  await vnc.listen(join(dir, 'vm1.sock'));
  const stage = await startStage({ port: 0, watchFiles: false, log: (s) => logs.push(s), socketPath: (vm) => join(dir, `vm${vm}.sock`), vncHub: { leadWaitMs: 300 } });
  const lead = await page(stage, 1, '?lead=1');
  await lead.next();
  await sleep(30);
  vnc.push(...Array.from({ length: 8 }, (_, i) => update(R.fill(i, 0, 1, 1, [i, i, i]))));
  await sleep(100);
  const taken = 8 - vnc.queue.length;
  assert.ok(taken >= 1 && taken <= 2, `the hub asked QEMU for ${taken} pictures the page hadn't asked for`);
  for (let i = 0; i < 3; i++) lead.ask();
  await until(() => 8 - vnc.queue.length > taken, 'the next pictures');
  const now = 8 - vnc.queue.length;
  await sleep(100);
  assert.equal(8 - vnc.queue.length, now, 'and no more than it asked for');
  const follow = await page(stage, 1);
  await until(() => logs.some((l) => l.includes('stopped keeping up')), 'the stuck stream page dropped');
  await lead.closed;
  await until(() => vnc.queue.length === 0, 'the rest of the pictures, for the page that follows');
  assert.equal(vnc.connections, 1);
  follow.ws.close();
  await stage.close();
  await vnc.close();
  rmSync(dir, { recursive: true, force: true });
});

test('the upstream closing closes every page, the next page opens a new one, and with no pages it closes after a while', async () => {
  const dir = tmp();
  const vnc = new ScriptedVnc();
  await vnc.listen(join(dir, 'vm1.sock'));
  const stage = await startStage({ port: 0, watchFiles: false, log: () => {}, socketPath: (vm) => join(dir, `vm${vm}.sock`), vncHub: { idleMs: 100 } });
  const a = await page(stage);
  const b = await page(stage);
  vnc.last.sock.destroy();
  const [ea] = await a.closed;
  const [eb] = await b.closed;
  assert.deepEqual([ea.code, ea.reason, eb.code], [1000, 'VNC closed', 1000], `closed: ${ea.code} ${ea.reason}`);
  const c = await page(stage);
  assert.equal(c.name, 'scripted');
  assert.equal(vnc.connections, 2, 'a new upstream for the next page');
  const up = vnc.last;
  c.ws.close();
  await c.closed;
  await sleep(40);
  assert.ok(!up.closed, 'not at once');
  await until(() => up.closed, 'the idle upstream to close', 2000);
  const d = await page(stage);
  await d.next();
  vnc.push(update(R.odd(16)));
  const [ed] = await d.closed;
  assert.deepEqual([ed.code, ed.reason], [1011, 'VNC protocol']);
  assert.equal(vnc.connections, 3);
  const e = await page(stage);
  const upE = vnc.last;
  stage.moveVnc();
  assert.equal((await e.closed)[0].code, 1012);
  await until(() => upE.closed, "the old unit's connection to close");
  await stage.close();
  await vnc.close();
  rmSync(dir, { recursive: true, force: true });
});
