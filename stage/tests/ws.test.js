import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { acceptKey, encodeFrame, FrameParser, OP, WsError, upgrade } from '../ws.js';

test('the handshake key: the example from RFC 6455 section 1.3', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('frames round-trip at every length encoding, masked and not', () => {
  for (const len of [0, 1, 125, 126, 127, 65535, 65536, 70000]) {
    const payload = Buffer.alloc(len, 7);
    for (const mask of [null, Buffer.from([1, 2, 3, 250])]) {
      const wire = encodeFrame(OP.BINARY, payload, { mask });
      const headLen = 2 + (len < 126 ? 0 : len < 65536 ? 2 : 8) + (mask ? 4 : 0);
      assert.equal(wire.length, headLen + len, `length ${len}`);
      const [f] = new FrameParser({ masked: mask ? true : false }).push(wire);
      assert.equal(f.opcode, OP.BINARY);
      assert.equal(f.fin, true);
      assert.ok(f.payload.equals(payload), `payload ${len}`);
    }
  }
});

test('the RFC 6455 section 5.7 examples decode', () => {
  const unmasked = Buffer.from([0x81, 0x05, 0x48, 0x65, 0x6c, 0x6c, 0x6f]);
  const masked = Buffer.from([0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58]);
  assert.equal(new FrameParser({ masked: false }).push(unmasked)[0].payload.toString(), 'Hello');
  assert.equal(new FrameParser({ masked: true }).push(masked)[0].payload.toString(), 'Hello');
  assert.ok(encodeFrame(OP.TEXT, 'Hello', { mask: Buffer.from([0x37, 0xfa, 0x21, 0x3d]) }).equals(masked));
});

test('a stream split anywhere gives the same frames', () => {
  const wire = Buffer.concat([
    encodeFrame(OP.TEXT, 'one', { mask: true }),
    encodeFrame(OP.BINARY, Buffer.alloc(300, 9), { mask: true }),
    encodeFrame(OP.PING, 'p', { mask: true }),
  ]);
  for (const step of [1, 2, 3, 7, 64]) {
    const p = new FrameParser();
    const got = [];
    for (let i = 0; i < wire.length; i += step) got.push(...p.push(wire.subarray(i, i + step)));
    assert.deepEqual(got.map((f) => [f.opcode, f.payload.length]), [[OP.TEXT, 3], [OP.BINARY, 300], [OP.PING, 1]], `step ${step}`);
  }
});

test('protocol errors carry the close code to send', () => {
  const fails = (bytes, code, o) => assert.throws(() => new FrameParser(o).push(Buffer.from(bytes)), (e) => e instanceof WsError && e.code === code);
  fails([0x81, 0x01, 0x41], 1002);
  fails([0xc1, 0x80, 0, 0, 0, 0], 1002);
  fails([0x83, 0x80, 0, 0, 0, 0], 1002);
  fails([0x09, 0x80, 0, 0, 0, 0], 1002);
  fails([0x89, 0xfe, 0x00, 0x7e], 1002);
  fails([0x82, 0xfe, 0x00, 0x10], 1002);
  fails([0x82, 0xff, 0, 0, 0, 0, 0, 0x10, 0, 1], 1009, { maxPayload: 1024 });
});

async function echoServer() {
  const server = http.createServer();
  const conns = [];
  server.on('upgrade', (req, socket, head) => {
    const ws = upgrade(req, socket, head, { protocols: ['binary'], maxPayload: 1000 });
    if (!ws) return;
    conns.push(ws);
    ws.on('message', (data) => ws.send(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${server.address().port}/`;
  return { server, url, conns, port: server.address().port };
}

async function rawClient(port) {
  const sock = net.connect(port, '127.0.0.1');
  await once(sock, 'connect');
  sock.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  let buf = Buffer.alloc(0);
  const parser = new FrameParser({ masked: false });
  const frames = [];
  let wake = null;
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    const end = buf.indexOf('\r\n\r\n');
    if (!sock.head && end >= 0) {
      sock.head = buf.subarray(0, end).toString();
      buf = buf.subarray(end + 4);
    }
    if (sock.head && buf.length) { frames.push(...parser.push(buf)); buf = Buffer.alloc(0); }
    wake?.();
  });
  const next = async () => {
    while (!frames.length) await new Promise((r) => { wake = r; });
    return frames.shift();
  };
  return { sock, next, send: (op, data, o) => sock.write(encodeFrame(op, data, { mask: true, ...o })) };
}

test('echo over a real socket: text, binary, fragments with a ping between, and the closing handshake', async () => {
  const { server, port } = await echoServer();
  const c = await rawClient(port);
  c.send(OP.TEXT, 'héllo');
  let f = await c.next();
  assert.deepEqual([f.opcode, f.payload.toString()], [OP.TEXT, 'héllo']);
  assert.match(c.sock.head, /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);
  c.send(OP.BINARY, Buffer.from([0, 1, 255]));
  f = await c.next();
  assert.deepEqual([f.opcode, [...f.payload]], [OP.BINARY, [0, 1, 255]]);
  c.send(OP.TEXT, 'frag', { fin: false });
  c.send(OP.PING, 'mid');
  c.send(OP.CONT, 'men', { fin: false });
  c.send(OP.CONT, 'ted');
  f = await c.next();
  assert.deepEqual([f.opcode, f.payload.toString()], [OP.PONG, 'mid'], 'a ping inside a fragmented message is answered at once');
  f = await c.next();
  assert.deepEqual([f.opcode, f.payload.toString()], [OP.TEXT, 'fragmented']);
  const body = Buffer.alloc(2);
  body.writeUInt16BE(1000);
  c.send(OP.CLOSE, body);
  f = await c.next();
  assert.deepEqual([f.opcode, f.payload.readUInt16BE(0)], [OP.CLOSE, 1000]);
  await once(c.sock, 'close');
  server.close();
});

test('bad input closes with the right code: invalid UTF-8 1007, too big 1009, unmasked 1002', async () => {
  const { server, port } = await echoServer();
  for (const [send, code] of [
    [(c) => c.send(OP.TEXT, Buffer.from([0xc3, 0x28])), 1007],
    [(c) => c.send(OP.BINARY, Buffer.alloc(2000)), 1009],
    [(c) => c.sock.write(encodeFrame(OP.TEXT, 'x')), 1002],
    [(c) => { c.send(OP.TEXT, 'a', { fin: false }); c.send(OP.TEXT, 'b'); }, 1002],
  ]) {
    const c = await rawClient(port);
    send(c);
    const f = await c.next();
    assert.deepEqual([f.opcode, f.payload.readUInt16BE(0)], [OP.CLOSE, code]);
    c.sock.destroy();
  }
  server.close();
});

test("Node's own WebSocket client talks to it, with the binary subprotocol", async () => {
  const { server, url } = await echoServer();
  const ws = new WebSocket(url, ['binary']);
  ws.binaryType = 'arraybuffer';
  await once(ws, 'open');
  assert.equal(ws.protocol, 'binary');
  const big = 'x'.repeat(700);
  ws.send(big);
  const [m] = await once(ws, 'message');
  assert.equal(m.data, big);
  ws.send(new Uint8Array([5, 6, 7]));
  const [b] = await once(ws, 'message');
  assert.deepEqual([...new Uint8Array(b.data)], [5, 6, 7]);
  ws.close(1000);
  await once(ws, 'close');
  server.close();
});

test('an upgrade that is not a WebSocket handshake gets a 400', async () => {
  const { server, port } = await echoServer();
  const sock = net.connect(port, '127.0.0.1');
  sock.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 8\r\nSec-WebSocket-Key: abc\r\n\r\n');
  const [d] = await once(sock, 'data');
  assert.match(d.toString(), /^HTTP\/1.1 400/);
  sock.destroy();
  server.close();
});
