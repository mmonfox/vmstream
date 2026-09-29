import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile, mkdir, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cache, FetchError } from '../cache.js';
import { snapshot, DEFAULTS } from '../catalogue.js';
import { entries, fakeFetcher, bytes, sha } from './helpers.js';

const snap = snapshot({ default: entries });
const e = (id) => snap.byId.get(id);

async function withCache(settings, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'apps-cache-'));
  const f = fakeFetcher();
  let t = 1_000_000;
  const mk = () => new Cache({ dir, fetcher: f.fetcher, settings: () => ({ ...DEFAULTS, minFreeMB: 0, ...settings }), now: () => (t += 1000) }).init();
  try {
    await fn({ dir, calls: f.calls, cache: await mk(), reopen: mk });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const read = async (fh) => {
  const chunks = [];
  for await (const c of fh.createReadStream()) chunks.push(c);
  return Buffer.concat(chunks);
};
const files = async (dir) => (await readdir(dir)).filter((n) => n !== 'tmp').sort();

test('miss fetches and verifies, hit does not fetch', async () => {
  await withCache({}, async ({ dir, calls, cache }) => {
    assert.equal(await cache.lookup(e('tool')), null);
    assert.ok((await read(await cache.obtain(e('tool')))).equals(bytes.tool));
    assert.ok((await read(await cache.lookup(e('tool')))).equals(bytes.tool));
    assert.deepEqual(calls, ['tool']);
    assert.deepEqual(await files(dir), [sha(bytes.tool)]);
  });
});

test('mismatches are refused and remembered', async () => {
  await withCache({ retryAfterS: 60 }, async ({ dir, calls, cache }) => {
    await assert.rejects(cache.obtain(e('bad')), (err) => err instanceof FetchError && err.code === 'mismatch');
    await assert.rejects(cache.obtain(e('long')), { code: 'mismatch' });
    await assert.rejects(cache.obtain(e('short')), { code: 'upstream' });
    await assert.rejects(cache.obtain(e('bad')), { code: 'mismatch' });
    assert.deepEqual(calls, ['bad', 'long', 'short']);
    assert.deepEqual(await files(dir), []);
    assert.deepEqual(await readdir(join(dir, 'tmp')), []);
  });
});

test('least recently opened goes first, and the order survives a restart', async () => {
  await withCache({ cacheMaxMB: 1 }, async ({ dir, calls, cache, reopen }) => {
    await (await cache.obtain(e('big1'))).close();
    await (await cache.obtain(e('big2'))).close();
    await (await cache.lookup(e('big1'))).close();
    await (await cache.obtain(e('big3'))).close();
    assert.deepEqual(await files(dir), [sha(bytes.big1), sha(bytes.big3)].sort());
    const again = await reopen();
    await (await again.obtain(e('big2'))).close();
    assert.deepEqual(await files(dir), [sha(bytes.big2), sha(bytes.big3)].sort());
    assert.deepEqual(calls, ['big1', 'big2', 'big3', 'big2']);
    await assert.rejects(again.obtain({ ...e('big1'), size: 2 * 1024 * 1024 }), { code: 'space' });
  });
});

test('startup clears temp files, drops truncated copies and leaves strangers alone', async () => {
  await withCache({}, async ({ dir, reopen }) => {
    await mkdir(join(dir, 'tmp'), { recursive: true });
    await writeFile(join(dir, 'tmp', 'half.part'), 'x');
    await writeFile(join(dir, sha(bytes.tool)), bytes.tool.subarray(0, 10));
    await writeFile(join(dir, 'README'), 'not ours');
    const t = new Date(0);
    await utimes(join(dir, 'README'), t, t);
    const c = await reopen();
    assert.deepEqual(await readdir(join(dir, 'tmp')), []);
    assert.equal(await c.lookup(e('tool')), null, 'wrong size is a miss');
    assert.deepEqual(await files(dir), ['README']);
  });
});

test('a fetch runs to the end when its waiter stops waiting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apps-cache-'));
  try {
    const f = fakeFetcher({ delayMs: 30, chunk: 4096 });
    const cache = await new Cache({ dir, fetcher: f.fetcher, settings: () => ({ ...DEFAULTS, minFreeMB: 0 }) }).init();
    const ac = new AbortController();
    const p = cache.obtain(e('tool'), { signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(p, { code: 'aborted' });
    assert.equal(cache.jobs.size, 1, 'still fetching');
    await cache.jobs.get(sha(bytes.tool)).done;
    assert.deepEqual(await files(dir), [sha(bytes.tool)]);
    assert.ok((await read(await cache.lookup(e('tool')))).equals(bytes.tool));
    assert.deepEqual(f.calls, ['tool']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a fetch that stops sending fails after the stall limit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apps-cache-'));
  try {
    const f = fakeFetcher({ pauseAt: 1000 });
    const cache = await new Cache({ dir, fetcher: f.fetcher, settings: () => ({ ...DEFAULTS, minFreeMB: 0 }), stallMs: 200 }).init();
    await assert.rejects(cache.obtain(e('tool')), (err) => err.code === 'upstream' && /no data for 0.2 s/.test(err.message));
    assert.deepEqual(await files(dir), []);
    assert.deepEqual(await readdir(join(dir, 'tmp')), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
