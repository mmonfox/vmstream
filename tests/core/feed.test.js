import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GameFeed } from '../../core/feed.js';

async function fakeGame(answer) {
  const dir = await mkdtemp(join(tmpdir(), 'vmfeed-'));
  const path = join(dir, 'feed.sock');
  const socks = [];
  const server = createServer((s) => {
    socks.push(s);
    let buf = '';
    s.setEncoding('utf8');
    s.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const req = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        const r = answer(req);
        if (r === undefined) continue;
        s.write(typeof r === 'string' ? r : `${JSON.stringify({ id: req.id, ...r })}\n`);
      }
    });
  });
  await new Promise((r) => server.listen(path, r));
  return { path, socks, close: async () => { for (const s of socks) s.destroy(); server.close(); await rm(dir, { recursive: true, force: true }); } };
}

test('a query goes out with its id and arguments; its answer comes back, and the game\'s errors throw', async () => {
  const seen = [];
  const g = await fakeGame((req) => {
    seen.push(req);
    if (req.q === 'status') return { ok: { health: 20, pos: [1.5, 64, -3.25] } };
    return { err: `unknown q ${req.q}` };
  });
  const f = new GameFeed(g.path, { timeoutMs: 500 });
  try {
    assert.deepEqual(await f.ask('status'), { health: 20, pos: [1.5, 64, -3.25] });
    await assert.rejects(f.ask('nope', { r: 3 }), /unknown q nope/);
    assert.equal(seen[1].r, 3, 'arguments beside q');
    assert.ok(seen[1].id > seen[0].id, 'each its own id');
  } finally {
    f.close();
    await g.close();
  }
});

test('answers out of order find their own request; a late answer and noise are dropped', async () => {
  const pending = [];
  const g = await fakeGame((req) => {
    if (req.q === 'slow') { pending.push(req); return undefined; }
    if (req.q === 'fast') {
      const s = pending.shift();
      return `not json\n${JSON.stringify({ id: req.id, ok: 'fast' })}\n${s ? JSON.stringify({ id: s.id, ok: 'slow' }) : ''}\n`;
    }
    return undefined;
  });
  const f = new GameFeed(g.path, { timeoutMs: 400 });
  try {
    const slow = f.ask('slow');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await f.ask('fast'), 'fast');
    assert.equal(await slow, 'slow');
    await assert.rejects(f.ask('silent'), /no answer to silent/);
  } finally {
    f.close();
    await g.close();
  }
});

test('a feed that isn\'t there, or goes away mid-question, is "no answer" rather than a hang', async () => {
  const f = new GameFeed('/nonexistent/feed.sock', { timeoutMs: 300 });
  await assert.rejects(f.ask('status'), /isn't there/);
  const g = await fakeGame(() => undefined);
  const f2 = new GameFeed(g.path, { timeoutMs: 5000 });
  try {
    const q = f2.ask('status');
    await new Promise((r) => setTimeout(r, 50));
    for (const s of g.socks) s.destroy();
    await assert.rejects(q, /closed/);
  } finally {
    f2.close();
    await g.close();
  }
});
