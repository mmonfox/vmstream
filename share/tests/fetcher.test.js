import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveFetcher, socketFetcher, upstream, checkUrl, Throttle, settingsRate } from '../fetcher.js';
import { snapshot, staticStore } from '../catalogue.js';
import { Cache, FetchError } from '../cache.js';
import { DEFAULTS } from '../catalogue.js';
import { entries, bytes } from './helpers.js';

const snap = snapshot({ default: entries });
const e = (id) => snap.byId.get(id);
let dir, server, fetchVia;
const seen = [];

async function fakeFetch(url, init) {
  const u = String(url);
  seen.push(u);
  assert.equal(init.redirect, 'manual');
  const at = (p) => u === `https://downloads.example.org/${p}`;
  if (at('tool-1.0.exe')) return new Response(null, { status: 302, headers: { location: '/mirror/tool-1.0.exe' } });
  if (u === 'https://downloads.example.org/mirror/tool-1.0.exe') {
    return new Response(bytes.tool, { status: 200, headers: { 'content-length': String(bytes.tool.length) } });
  }
  if (at('game.apk')) return new Response(null, { status: 301, headers: { location: 'http://downloads.example.org/game.apk' } });
  if (at('Retro98.exe')) return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/Retro98.exe' } });
  if (at('long.exe')) return new Response(Buffer.concat([bytes.long, bytes.long]), { status: 200 });
  if (at('short.exe')) return new Response(bytes.short, { status: 200, headers: { 'content-length': '5' } });
  if (at('big1.exe')) return new Response('gone', { status: 404 });
  if (at('big2.exe')) return new Response(null, { status: 302, headers: { location: '/big2.exe' } });
  return new Response('?', { status: 500 });
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'apps-fetch-'));
  server = await serveFetcher({ socketPath: join(dir, 'fetch.sock'), catalogue: staticStore(snap), fetchImpl: fakeFetch });
  fetchVia = socketFetcher(join(dir, 'fetch.sock'));
});
after(async () => {
  await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
});

const drain = async (stream) => {
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks);
};

test('streams the file after following an https redirect', async () => {
  const body = await drain(await fetchVia(e('tool')));
  assert.ok(body.equals(bytes.tool));
  assert.deepEqual(seen.slice(-2), ['https://downloads.example.org/tool-1.0.exe', 'https://downloads.example.org/mirror/tool-1.0.exe']);
});

test('refuses what it can see is wrong before sending a byte', async () => {
  await assert.rejects(fetchVia(e('game')), /refused http: URL/);
  await assert.rejects(fetchVia(e('retro')), /refused host 127.0.0.1/);
  await assert.rejects(fetchVia(e('short')), (err) => err.code === 'mismatch' && /says 5 bytes/.test(err.message));
  await assert.rejects(fetchVia(e('big1')), /HTTP 404/);
  await assert.rejects(fetchVia(e('big2')), /too many redirects/);
  await assert.rejects(fetchVia({ ...e('tool'), id: 'nope' }), /not in the list/);
  await assert.rejects(fetchVia({ ...e('tool'), sha256: '0'.repeat(64) }), /not in the list/);
});

test('cuts a body that runs past the listed size', async () => {
  const body = await drain(await fetchVia(e('long'))).catch(() => Buffer.alloc(0));
  assert.ok(body.length <= bytes.long.length);
});

test('the cache and the fetcher together: a good file lands, an oversized one does not', async () => {
  const cdir = join(dir, 'cache');
  const cache = await new Cache({ dir: cdir, fetcher: fetchVia, settings: () => ({ ...DEFAULTS, minFreeMB: 0 }) }).init();
  const fh = await cache.obtain(e('tool'));
  assert.ok((await drain(fh.createReadStream())).equals(bytes.tool));
  await assert.rejects(cache.obtain(e('long')), (err) => err instanceof FetchError && ['mismatch', 'upstream'].includes(err.code));
  assert.equal(await cache.lookup(e('long')), null);
});

test('URL rules', () => {
  for (const u of ['http://a.org/x', 'https://localhost/x', 'https://10.0.2.100/x', 'https://[::1]/x', 'https://a:b@c.org/x', 'https://intranet/x', 'ftp://a.org/x']) {
    assert.throws(() => checkUrl(new URL(u)), FetchError, u);
  }
  assert.doesNotThrow(() => checkUrl(new URL('https://get.videolan.org/vlc/x.exe')));
  return assert.rejects(upstream({ url: 'https://downloads.example.org/big1.exe', size: 1 }, { fetchImpl: fakeFetch }), /HTTP 404/);
});

test('the throttle books every chunk on one shared clock', async () => {
  let t = 0;
  const waits = [];
  const th = new Throttle(() => 1000, { now: () => t, wait: async (ms) => { waits.push(ms); t += ms; }, burstMs: 0 });
  await th.take(500);
  await th.take(250);
  assert.deepEqual(waits, [500, 250]);
  waits.length = 0;
  const th2 = new Throttle(() => 1000, { now: () => t, wait: async (ms) => { waits.push(ms); }, burstMs: 0 });
  await Promise.all([th2.take(1000), th2.take(1000)]);
  assert.deepEqual(waits, [1000, 2000]);
  const th3 = new Throttle(() => 1000, { now: () => t, wait: async (ms) => { waits.push(ms); }, burstMs: 250 });
  waits.length = 0;
  await th3.take(200);
  await th3.take(100);
  assert.deepEqual(waits, [50]);
  const th4 = new Throttle(async () => 0, { now: () => t, wait: async () => assert.fail('waited with no cap') });
  await th4.take(1e9);
});

test('the cap comes from share.fetchMaxMbps, and 0 turns it off', async () => {
  assert.equal(DEFAULTS.fetchMaxMbps, 40);
  assert.equal(await settingsRate(staticStore(snap))(), 5_000_000);
  assert.equal(await settingsRate(staticStore(snapshot({ default: [], share: { fetchMaxMbps: 8 } })))(), 1_000_000);
  assert.equal(await settingsRate(staticStore(snapshot({ default: [], share: { fetchMaxMbps: 0 } })))(), 0);
  for (const bad of [-1, 1.5, '10']) assert.throws(() => snapshot({ default: [], share: { fetchMaxMbps: bad } }), /whole number/);
});

test('a capped fetch still sends every byte, paced', async () => {
  const waits = [];
  const sock = join(dir, 'slow.sock');
  const throttle = new Throttle(() => 125_000, { wait: async (ms) => { waits.push(ms); }, burstMs: 0 });
  const slow = await serveFetcher({ socketPath: sock, catalogue: staticStore(snap), fetchImpl: fakeFetch, throttle });
  try {
    const body = await drain(await socketFetcher(sock)(e('tool')));
    assert.ok(body.equals(bytes.tool));
    assert.ok(waits.length > 0 && Math.max(...waits) > 2000, `last wait ${Math.max(...waits)} ms`);
  } finally {
    await new Promise((r) => slow.close(r));
  }
});
