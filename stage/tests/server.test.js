import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStage, readIcons } from '../server.js';
import { StageState } from '../state.js';

function get(port, path, host = `127.0.0.1:${port}`, extra = {}) {
  return new Promise((ok, fail) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: { host, ...extra } }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => ok({ status: res.statusCode, body, type: res.headers['content-type'] }));
    });
    req.on('error', fail);
    req.end();
  });
}

async function client(url) {
  const ws = new WebSocket(url);
  const msgs = [];
  let wake = null;
  ws.addEventListener('message', (e) => { msgs.push(JSON.parse(e.data)); wake?.(); });
  await once(ws, 'open');
  const next = async (t) => {
    for (;;) {
      const i = msgs.findIndex((m) => !t || m.t === t);
      if (i >= 0) return msgs.splice(i, 1)[0];
      await new Promise((r) => { wake = r; });
    }
  };
  return { ws, next, msgs };
}

test('listens on 127.0.0.1 only, and only answers its own Host names', async () => {
  const stage = await startStage({ port: 0, watchFiles: false, log: () => {} });
  assert.equal(stage.url, `http://127.0.0.1:${stage.port}/`);
  const outside = net.connect(stage.port, '::1');
  const refused = await new Promise((r) => { outside.on('error', () => r(true)); outside.on('connect', () => r(false)); });
  outside.destroy();
  assert.ok(refused, 'not on ::1');
  assert.equal((await get(stage.port, '/')).status, 200);
  assert.equal((await get(stage.port, '/', `localhost:${stage.port}`)).status, 200);
  assert.equal((await get(stage.port, '/', 'evil.example')).status, 403, 'DNS rebinding gets nothing');
  assert.equal((await get(stage.port, '/', 'localhost:8099')).status, 200, 'another port: Docker mapped it');
  assert.equal((await get(stage.port, '/', 'evil.example:8099')).status, 403);
  assert.equal((await get(stage.port, '/', '127.0.0.1.evil.example')).status, 403);
  await stage.close();
});

test('names in $VMSTREAM_HOSTS may ask too, with or without a port', async () => {
  process.env.VMSTREAM_HOSTS = 'box.lan, 192.168.1.5:8080';
  try {
    const stage = await startStage({ port: 0, watchFiles: false, log: () => {} });
    assert.equal((await get(stage.port, '/', 'box.lan:8080')).status, 200);
    assert.equal((await get(stage.port, '/', '192.168.1.5:8080')).status, 200);
    assert.equal((await get(stage.port, '/', '192.168.1.5:9999')).status, 403);
    await stage.close();
  } finally {
    delete process.env.VMSTREAM_HOSTS;
  }
});

test('pages, versioned files, vendor files and icons are served; nothing outside them is', async () => {
  const stage = await startStage({ port: 0, watchFiles: false, log: () => {} });
  const p = stage.port;
  const shell = await get(p, '/');
  assert.match(shell.body, new RegExp(`load\\('${stage.version}'\\)`), 'the shell loads the current version');
  const app = await get(p, '/app.html');
  assert.match(app.body, new RegExp(`/v${stage.version}/js/app.js`));
  assert.match((await get(p, `/v${stage.version}/js/app.js`)).type, /text\/javascript/);
  assert.match((await get(p, '/vxyz/css/stage.css')).type, /text\/css/, 'any version serves the files');
  assert.equal((await get(p, '/vendor/novnc/core/rfb.js')).status, 200);
  assert.equal((await get(p, '/vendor/fonts/fonts.css')).status, 200);
  const icons = JSON.parse((await get(p, '/icons.json')).body);
  for (const n of ['check', 'x', 'clock', 'pause', 'loader-circle', 'vote', 'keyboard', 'history', 'gamepad-2', 'bookmark', 'wifi-off', 'chevron-right', 'lock']) assert.ok(icons[n], n);
  assert.doesNotMatch(icons.check, /<svg/);
  for (const bad of ['/v1/../server.js', '/v1/..%2f..%2fserver.js', '/vendor/../server.js', '/vendor/%2e%2e/server.js', '/v1/%00', '/state.js']) {
    assert.equal((await get(p, bad)).status, 404, bad);
  }
  await stage.close();
});

test('the host console needs the token; the stream page never sees the console state', async () => {
  const state = new StageState();
  const calls = [];
  const handlers = {
    take: (vm) => calls.push(['take', vm]),
    run: (vm, text) => calls.push(['run', vm, text]),
    pauseChat: (on) => calls.push(['pause', on]),
    timeOut: (name) => calls.push(['timeout', name]),
    input: (vm, ev) => calls.push(['input', vm, ev]),
  };
  const stage = await startStage({ port: 0, state, handlers, token: 'sesame', watchFiles: false, log: () => {} });
  const p = stage.port;
  assert.equal((await get(p, '/host')).status, 403);
  assert.equal((await get(p, '/host?t=nope')).status, 403);
  assert.equal((await get(p, '/host?t=sesame')).status, 200);
  const setup = await get(p, '/setup');
  assert.equal(setup.status, 403, 'the setup page needs it too');
  assert.match(setup.body, /docker compose logs vmstream \| grep setup/, 'and says where the link with it is');
  assert.equal((await get(p, '/setup?t=sesame')).status, 200);
  assert.equal(stage.hostUrl, `${stage.url}host?t=sesame`);

  const ws = stage.url.replace('http', 'ws');
  const bad = new WebSocket(`${ws}ws?t=nope`);
  await once(bad, 'error');
  const host = await client(`${ws}ws?t=sesame`);
  const stream = await client(`${ws}ws`);
  assert.equal((await host.next('hello')).host, true);
  assert.equal((await stream.next('hello')).host, false);
  assert.ok((await host.next('snap')).state.console);
  assert.equal((await stream.next('snap')).state.console, undefined);

  state.console({ chatPaused: true });
  state.active(4);
  const hp = await host.next('patch');
  const sp = await stream.next('patch');
  assert.equal(hp.rev, sp.rev, 'both get every rev');
  assert.deepEqual(hp.ops.map(([path]) => path[0]), ['console', 'active']);
  assert.deepEqual(sp.ops.map(([path]) => path[0]), ['active']);

  host.ws.send(JSON.stringify({ t: 'take', vm: 2 }));
  host.ws.send(JSON.stringify({ t: 'run', vm: 1, text: '!os xp' }));
  host.ws.send(JSON.stringify({ t: 'pause', on: true }));
  host.ws.send(JSON.stringify({ t: 'timeout', name: 'spamton' }));
  host.ws.send(JSON.stringify({ t: 'input', vm: 1, ev: { type: 'button', button: 'right', down: true, x: 10.6, y: -3, extra: 1 } }));
  host.ws.send(JSON.stringify({ t: 'view', brb: true }));
  stream.ws.send(JSON.stringify({ t: 'take', vm: 1 }));
  const vp = await stream.next('patch');
  assert.deepEqual(vp.ops.filter(([path]) => path[1] !== 'brbAt'), [[['view', 'brb'], true]]);
  assert.equal(typeof vp.ops.find(([path]) => path[1] === 'brbAt')?.[1], 'number');
  assert.deepEqual(calls, [
    ['take', 2], ['run', 1, '!os xp'], ['pause', true], ['timeout', 'spamton'],
    ['input', 1, { type: 'button', button: 'right', down: true, x: 11, y: 0 }],
  ]);
  host.ws.close();
  stream.ws.close();
  await stage.close();
});

test('WebSockets from another origin are refused', async () => {
  const stage = await startStage({ port: 0, watchFiles: false, log: () => {} });
  const tryOrigin = (origin) => new Promise((ok) => {
    const req = http.request({ host: '127.0.0.1', port: stage.port, path: '/ws', headers: {
      host: `127.0.0.1:${stage.port}`, origin, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    } });
    req.on('upgrade', (res, sock) => { sock.destroy(); ok(101); });
    req.on('response', (res) => ok(res.statusCode));
    req.end();
  });
  assert.equal(await tryOrigin('https://evil.example'), 403);
  assert.equal(await tryOrigin(`http://127.0.0.1:${stage.port}`), 101);
  await stage.close();
});

test('a snapshot on connect, then every patch in order, and a swap notice when the page changes', async () => {
  const state = new StageState();
  state.system('before');
  const stage = await startStage({ port: 0, state, watchFiles: false, log: () => {} });
  const c = await client(`${stage.url.replace('http', 'ws')}ws`);
  const hello = await c.next('hello');
  assert.equal(hello.v, stage.version);
  const snap = await c.next('snap');
  assert.equal(Object.values(snap.state.feed)[0].text, 'before');
  for (let i = 0; i < 5; i++) {
    state.active(i + 1);
    await Promise.resolve();
  }
  for (let i = 0; i < 5; i++) assert.equal((await c.next('patch')).rev, snap.rev + 1 + i);
  await new Promise((r) => setTimeout(r, 5));
  const v = stage.swap();
  assert.equal((await c.next('swap')).v, v);
  c.ws.close();
  await stage.close();
});

test('snapshot images are served from the state', async () => {
  const state = new StageState();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  state.snapshots(1, [{ at: 42, image: png }]);
  const stage = await startStage({ port: 0, state, watchFiles: false, log: () => {} });
  const url = state.snapshot().state.snapshots[1][0].img;
  const r = await fetch(stage.url + url.slice(1));
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(png));
  assert.equal((await fetch(`${stage.url}img/nope`)).status, 404);
  await stage.close();
});

test("core's shapes: snapshots [{at, image}, ..., {base}] and bookmarks {os: [{name, at, thumb}]}, pictures as host PNG paths", async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-img-'));
  const png = (n) => Buffer.from([0x89, 0x50, 0x4e, 0x47, n]);
  await writeFile(join(dir, 'snap.png'), png(1));
  await writeFile(join(dir, 'house.png'), png(2));
  await writeFile(join(dir, 'cat.png'), png(3));
  const state = new StageState();
  state.slots({ 1: 'xp' });
  state.snapshots(1, [{ at: 60_000, image: join(dir, 'snap.png') }, { base: true }]);
  state.bookmarks({ xp: [{ name: 'cat', at: 1, thumb: join(dir, 'cat.png') }, { name: 'house', at: 2, thumb: join(dir, 'house.png') }] });
  const stage = await startStage({ port: 0, state, watchFiles: false, log: () => {} });
  const s = state.snapshot().state;
  assert.deepEqual(s.snapshots[1].map((x) => [x.at ?? 'base', !!x.img]), [[60_000, true], ['base', false]], 'no base picture yet: the page draws a plain card');
  assert.deepEqual(s.bookmarks.xp.map((b) => b.name), ['house', 'cat'], 'newest first, whatever order they come in');
  const body = async (url) => Buffer.from(await (await fetch(stage.url + url.slice(1))).arrayBuffer());
  assert.ok((await body(s.snapshots[1][0].img)).equals(png(1)));
  assert.ok((await body(s.bookmarks.xp[0].img)).equals(png(2)));
  assert.ok((await body(s.bookmarks.xp[1].img)).equals(png(3)));
  const again = s.bookmarks.xp[0].img;
  state.bookmarks({ xp: [{ name: 'cat', at: 1, thumb: join(dir, 'cat.png') }, { name: 'house', at: 2, thumb: join(dir, 'house.png') }] });
  assert.equal(state.snapshot().state.bookmarks.xp[0].img, again, 'the same file keeps its URL, so the page does not reload it');
  await stage.close();
  await rm(dir, { recursive: true, force: true });
});

test('the vendored icons all parse', async () => {
  const icons = await readIcons();
  assert.ok(Object.keys(icons).length >= 25);
  for (const [name, svg] of Object.entries(icons)) assert.match(svg, /^<(path|circle|rect|line|polyline|polygon)/, name);
});

test('close() never waits on a peer: WebSockets get 1001, and silent or half-open connections are dropped after a short grace', async () => {
  const { FakeVnc } = await import('../fakevnc.js');
  const dir = await mkdtemp(join(tmpdir(), 'stage-close-'));
  const vnc = new FakeVnc({ w: 16, h: 12 });
  await vnc.listen(join(dir, 'vm1.sock'));
  const stage = await startStage({ port: 0, watchFiles: false, log: () => {}, socketPath: (vm) => join(dir, `vm${vm}.sock`) });
  const host = `127.0.0.1:${stage.port}`;
  const wsHead = (path) => `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${path.startsWith('/vnc') ? 'Sec-WebSocket-Protocol: binary\r\n' : ''}\r\n`;
  const raw = async (text) => {
    const s = net.connect(stage.port, '127.0.0.1');
    await once(s, 'connect');
    s.on('error', () => {});
    s.resume();
    s.write(text);
    return s;
  };
  const good = new WebSocket(`ws://${host}/ws`);
  await once(good, 'open');
  const silentWs = await raw(wsHead('/ws'));
  const silentVnc = await raw(wsHead('/vnc/1'));
  const halfRequest = await raw(`GET / HTTP/1.1\r\nHost: ${host}\r\n`);
  const agent = new http.Agent({ keepAlive: true });
  await new Promise((ok) => http.get({ host: '127.0.0.1', port: stage.port, path: '/', agent, headers: { host } }, (res) => { res.resume(); res.on('end', ok); }));
  await new Promise((r) => setTimeout(r, 100));
  const goodClosed = once(good, 'close');
  const drops = [silentWs, silentVnc, halfRequest].map((s) => once(s, 'close'));
  const t0 = Date.now();
  await stage.close({ graceMs: 300 });
  const took = Date.now() - t0;
  assert.ok(took < 1500, `close() took ${took} ms`);
  assert.equal((await goodClosed)[0].code, 1001, 'a well-behaved page is told the stage is going');
  await Promise.all(drops);
  agent.destroy();
  await vnc.close();
  await rm(dir, { recursive: true, force: true });
});
