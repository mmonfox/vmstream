import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, stat, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PageStore } from '../store.js';
import { ramBlocks, holes, PAGE } from '../mapped.js';
import { StatesClient } from '../client.js';

const MIB = 1 << 20;
const roundUp = (x, a) => Math.ceil(x / a) * a;

function stateFile(blocks, tail = Buffer.from('devices-state-and-EOF')) {
  const parts = [];
  let pos = 0;
  const put = (at, buf) => { parts.push([at, buf]); pos = Math.max(pos, at + buf.length); };
  const head = Buffer.alloc(9);
  head.writeUInt32BE(0x5145564d, 0);
  head.writeUInt32BE(3, 4);
  put(0, head);
  let at = 9 + 8;
  for (const b of blocks) {
    const used = b.pages.length * PAGE;
    const rec = Buffer.alloc(1 + b.id.length + 8 + 28);
    rec[0] = b.id.length;
    rec.write(b.id, 1, 'latin1');
    rec.writeBigUInt64BE(BigInt(used), 1 + b.id.length);
    const h = at + 1 + b.id.length + 8;
    const bitmapBytes = Math.ceil(b.pages.length / 64) * 8;
    const pagesOffset = roundUp(h + 28 + bitmapBytes, MIB);
    rec.writeUInt32BE(1, 1 + b.id.length + 8);
    rec.writeBigUInt64BE(BigInt(PAGE), 1 + b.id.length + 12);
    rec.writeBigUInt64BE(BigInt(h + 28), 1 + b.id.length + 20);
    rec.writeBigUInt64BE(BigInt(pagesOffset), 1 + b.id.length + 28);
    put(at, rec);
    const bitmap = Buffer.alloc(bitmapBytes);
    b.pages.forEach((p, i) => { if (p) { bitmap[i >> 3] |= 1 << (i & 7); put(pagesOffset + i * PAGE, p); } });
    put(h + 28, bitmap);
    at = pagesOffset + used;
  }
  put(at, tail);
  const out = Buffer.alloc(pos);
  for (const [o, buf] of parts) buf.copy(out, o);
  return out;
}

const page = (byte, salt = 0) => { const p = Buffer.alloc(PAGE, byte); p.writeUInt32LE(salt, 100); return p; };

function loaded(buf) {
  const blocks = ramBlocksOf(buf);
  const skip = holes(blocks, buf.length);
  const out = Buffer.from(buf);
  for (let b = 0; b < skip.length; b++) if (skip[b]) out.fill(0, b * PAGE, Math.min(buf.length, (b + 1) * PAGE));
  return out;
}

let tmp;
const ramBlocksOf = (buf) => {
  const { openSync, writeFileSync, closeSync } = awaitFs;
  const f = join(tmp, `parse-${Math.random()}.bin`);
  writeFileSync(f, buf);
  const fd = openSync(f, 'r');
  try { return ramBlocks(fd, buf.length); } finally { closeSync(fd); }
};
const awaitFs = await import('node:fs');

test('mapped.js finds each RAM block and which of its pages QEMU wrote', async () => {
  tmp = await mkdtemp(join(tmpdir(), 'states-'));
  const f = stateFile([{ id: 'pc.ram', pages: [page(1), null, page(2), null] }, { id: 'vga.vram', pages: [page(3)] }]);
  const blocks = ramBlocksOf(f);
  assert.deepEqual(blocks.map((b) => [b.id, b.used]), [['pc.ram', 4 * PAGE], ['vga.vram', PAGE]]);
  const skip = holes(blocks, f.length);
  const first = blocks[0].pagesOffset / PAGE;
  assert.deepEqual([...skip.subarray(first, first + 4)], [0, 1, 0, 1]);
  await rm(tmp, { recursive: true, force: true });
});

test('a state comes back as QEMU would load it; the same pages across states are kept once', async () => {
  tmp = await mkdtemp(join(tmpdir(), 'states-'));
  const s = new PageStore({ workers: 2 });
  try {
    const pagesA = Array.from({ length: 300 }, (_, i) => (i % 7 === 3 ? null : page(i % 5, i)));
    const a = stateFile([{ id: 'pc.ram', pages: pagesA }, { id: 'vga.vram', pages: [page(9, 1), page(0)] }]);
    const pagesB = pagesA.map((p, i) => (i === 10 ? page(7, 999) : i === 3 ? page(8, 3) : i === 20 ? null : p));
    const b = stateFile([{ id: 'pc.ram', pages: pagesB }, { id: 'vga.vram', pages: [page(9, 1), page(0)] }]);
    const firstPage = ramBlocksOf(b)[0].pagesOffset / PAGE;
    page(0xee).copy(b, (firstPage + 20) * PAGE);
    await writeFile(join(tmp, 'a.mig'), a);
    await writeFile(join(tmp, 'b.mig'), b);
    const ra = await s.put('vista/r-1', join(tmp, 'a.mig'));
    const rb = await s.put('vista/r-2', join(tmp, 'b.mig'));
    assert.ok(ra.fresh > 250, `the first state is mostly new pages (${ra.fresh})`);
    assert.equal(rb.fresh, 3, 'the second adds only its two changed pages and its bitmap');
    for (const [k, want] of [['vista/r-1', a], ['vista/r-2', b]]) {
      const out = join(tmp, `${k.replace('/', '_')}.out`);
      await s.get(k, out);
      const got = await readFile(out);
      assert.equal(got.length, want.length);
      assert.ok(got.equals(loaded(want)), `${k} reads back as QEMU would load it`);
    }
    s.copy('vista/r-2', 'vista@vm2/r-3');
    assert.equal(s.drop('vista/r-2'), true);
    const st = s.stats();
    assert.equal(st.states, 2);
    assert.ok(s.has('vista@vm2/r-3'));
    s.drop('vista/r-1');
    s.drop('vista@vm2/r-3');
    assert.deepEqual([s.stats().pages, s.stats().packs, s.stats().packed], [0, 0, 0], 'nothing kept once no state uses it');
  } finally {
    await s.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('the store survives a save and a load; a file that is not mapped-ram is kept as it is', async () => {
  tmp = await mkdtemp(join(tmpdir(), 'states-'));
  const s = new PageStore({ workers: 2 });
  const s2 = new PageStore({ workers: 2 });
  try {
    const a = stateFile([{ id: 'pc.ram', pages: Array.from({ length: 100 }, (_, i) => page(i % 3, i)) }]);
    const raw = Buffer.concat([Buffer.from('not a qemu file'), Buffer.alloc(3 * PAGE + 17, 5)]);
    await writeFile(join(tmp, 'a.mig'), a);
    await writeFile(join(tmp, 'raw.bin'), raw);
    await s.put('a', join(tmp, 'a.mig'));
    await s.put('raw', join(tmp, 'raw.bin'));
    await s.save(join(tmp, 'store.bin'));
    assert.equal(await s2.load(join(tmp, 'store.bin')), true);
    assert.deepEqual(s2.list().map((x) => x.key).sort(), ['a', 'raw']);
    await s2.get('a', join(tmp, 'a.out'));
    await s2.get('raw', join(tmp, 'raw.out'));
    assert.ok((await readFile(join(tmp, 'a.out'))).equals(loaded(a)));
    assert.ok((await readFile(join(tmp, 'raw.out'))).equals(raw));
    const b = stateFile([{ id: 'pc.ram', pages: [...Array.from({ length: 100 }, (_, i) => page(i % 3, i)), page(4, 4)] }]);
    await writeFile(join(tmp, 'b.mig'), b);
    assert.equal((await s2.put('b', join(tmp, 'b.mig'))).fresh <= 3, true);
    const s3 = new PageStore({ workers: 1 });
    assert.equal(await s3.load(join(tmp, 'none.bin')), false);
    await s3.close();
  } finally {
    await s.close();
    await s2.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('a checkpoint writes only what is new since the last one, and reads back as the store was', async () => {
  tmp = await mkdtemp(join(tmpdir(), 'states-'));
  const cp = join(tmp, 'cp');
  await awaitFs.promises.mkdir(cp);
  const s = new PageStore({ workers: 2, compactMin: 1 });
  const readers = [];
  const reader = async () => { const r = new PageStore({ workers: 1 }); readers.push(r); assert.equal(await r.loadCheckpoint(cp), true); return r; };
  const same = async (store, key, want) => {
    const out = join(tmp, `${key}-${Math.random()}.out`);
    await store.get(key, out);
    assert.ok((await readFile(out)).equals(loaded(want)), `${key} reads back`);
  };
  try {
    assert.equal(await s.loadCheckpoint(cp), false, 'none yet');
    const a = stateFile([{ id: 'pc.ram', pages: Array.from({ length: 600 }, (_, i) => page(i % 9, i)) }]);
    const b = stateFile([{ id: 'pc.ram', pages: Array.from({ length: 200 }, (_, i) => page(i % 9, i + 1000)) }]);
    await writeFile(join(tmp, 'a.mig'), a);
    await writeFile(join(tmp, 'b.mig'), b);
    await s.put('a', join(tmp, 'a.mig'));
    const first = await s.checkpoint(cp);
    assert.equal(s.dirty, false);
    await s.put('b', join(tmp, 'b.mig'));
    const second = await s.checkpoint(cp);
    assert.equal(second.file, first.file, 'the same packs file, added to');
    assert.equal(second.packs, s.stats().packs - first.packs, "only b's packs went out");
    assert.equal(second.size - first.size, second.packBytes, 'onto the end of the file');
    const r1 = await reader();
    await same(r1, 'a', a);
    await same(r1, 'b', b);

    s.drop('a');
    const third = await s.checkpoint(cp);
    assert.equal(third.compacted, true);
    assert.notEqual(third.file, first.file);
    assert.deepEqual((await awaitFs.promises.readdir(cp)).sort(), ['index.bin', third.file].sort(), 'the old packs file is gone');
    const r2 = await reader();
    assert.deepEqual(r2.list().map((x) => x.key), ['b']);
    await same(r2, 'b', b);
    await r2.put('a', join(tmp, 'a.mig'));
    const fourth = await r2.checkpoint(cp);
    assert.equal(fourth.file, third.file);
    await same(await reader(), 'a', a);
  } finally {
    await s.close();
    for (const r of readers) await r.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('the service: put deletes the staged file, get writes one, files stay inside the stage folder, shutdown saves', async () => {
  tmp = await mkdtemp(join(tmpdir(), 'states-'));
  const stage = join(tmp, 'stage');
  const data = join(tmp, 'data');
  await awaitFs.promises.mkdir(join(stage, 'vm1'), { recursive: true });
  const sock = join(tmp, 's.sock');
  const main = fileURLToPath(new URL('../main.js', import.meta.url));
  const run = () => {
    const p = spawn(process.execPath, [main, '--socket', sock, '--stage', stage, '--data', data, '--workers', '2'], { stdio: ['ignore', 'pipe', 'inherit'] });
    return new Promise((resolve) => p.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve(p); }));
  };
  let p = await run();
  const c = new StatesClient(sock);
  try {
    const a = stateFile([{ id: 'pc.ram', pages: Array.from({ length: 64 }, (_, i) => page(1, i)) }]);
    await writeFile(join(stage, 'vm1', 'r-1.mig'), a);
    const r = await c.put('vista/r-1', 'vm1/r-1.mig');
    assert.equal(r.size, a.length);
    await assert.rejects(access(join(stage, 'vm1', 'r-1.mig')), 'the staged file is gone once kept');
    await c.get('vista/r-1', 'vm1/load-r-1.mig');
    assert.ok((await readFile(join(stage, 'vm1', 'load-r-1.mig'))).equals(loaded(a)));
    await assert.rejects(c.get('vista/r-1', '../escape.mig'), /stage folder/);
    await assert.rejects(c.get('vista/r-1', '/etc/passwd'), /stage folder/);
    await assert.rejects(c.get('vista/none', 'vm1/x.mig'), /no state/);
    assert.deepEqual((await c.list()).states.map((x) => x.key), ['vista/r-1']);
    await c.call('shutdown');
    await new Promise((resolve) => p.on('exit', resolve));
    assert.ok((await stat(join(data, 'index.bin'))).size > 0);
    p = await run();
    const c2 = new StatesClient(sock);
    assert.deepEqual((await c2.list()).states.map((x) => x.key), ['vista/r-1']);
    assert.ok((await stat(join(data, 'index.bin'))).size > 0, 'kept: it is the copy on disk');
    assert.deepEqual(await c2.checkpoint(), { skipped: true }, 'nothing changed since');
    c2.close();

    await new StatesClient(sock).call('shutdown').catch(() => {});
    await new Promise((resolve) => p.on('exit', resolve));
    const old = new PageStore({ workers: 1 });
    await writeFile(join(stage, 'old.mig'), a);
    await old.put('xp/r-9', join(stage, 'old.mig'));
    await old.save(join(data, 'store.bin'));
    await old.close();
    await rm(join(data, 'index.bin'));
    p = await run();
    const c3 = new StatesClient(sock);
    assert.deepEqual((await c3.list()).states.map((x) => x.key), ['xp/r-9']);
    await assert.rejects(access(join(data, 'store.bin')));
    assert.ok((await stat(join(data, 'index.bin'))).size > 0);
    c3.close();
  } finally {
    c.close();
    p.kill('SIGKILL');
    await rm(tmp, { recursive: true, force: true });
  }
});
