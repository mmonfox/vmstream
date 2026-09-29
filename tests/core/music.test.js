import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Ducker, Music, rmsOf, shuffle } from '../../core/music.js';

const LOUD = 3000, QUIET = 0;

test('short sounds pass over the music; a guest sounding for most of 6 s takes over, 20 s of quiet gives it back', () => {
  const d = new Ducker({ periodMs: 20 });
  for (let i = 0; i < 500; i++) assert.equal(d.feed(i % 5 === 0 ? LOUD : QUIET), true);
  let off = null;
  for (let i = 0; i < 400 && off === null; i++) if (!d.feed(LOUD)) off = i;
  assert.ok(off !== null && off * 20 >= 3000 && off * 20 <= 6000, `took over after ${off * 20} ms`);
  for (let i = 0; i < 950; i++) assert.equal(d.feed(QUIET), false);
  d.feed(LOUD);
  for (let i = 0; i < 999; i++) assert.equal(d.feed(QUIET), false);
  assert.equal(d.feed(QUIET), true);
});

test('rms and the shuffle: each track once, the last one never first again', () => {
  const b = Buffer.alloc(8);
  b.writeInt16LE(100, 0); b.writeInt16LE(-100, 2); b.writeInt16LE(100, 4); b.writeInt16LE(-100, 6);
  assert.equal(rmsOf(b), 100);
  const files = ['a', 'b', 'c', 'd'];
  for (let k = 0; k < 20; k++) {
    const s = shuffle(files, 'c');
    assert.deepEqual([...s].sort(), files);
    assert.notEqual(s[0], 'c');
  }
});

test('the music plays at its volume, fades out and holds its place, then comes back from there', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'music-'));
  try {
    writeFileSync(join(dir, 'one.mp3'), '');
    const rate = 1000;
    const pcm = Buffer.alloc(4 * 5000);
    for (let i = 0; i < 5000; i++) { pcm.writeInt16LE(i, i * 4); pcm.writeInt16LE(i, i * 4 + 2); }
    const decode = () => { const p = new PassThrough(); const proc = { stdout: p, kill() {}, on() {} }; setImmediate(() => p.end(pcm)); return proc; };
    const m = new Music({ dir, rate, volume: 0.5, fadeOutMs: 100, fadeInMs: 100, aheadMs: 10_000, decode });
    assert.equal(m.take(400).readInt16LE(0), 0);
    await sleep(20);
    let out = m.take(400);
    assert.equal(out.readInt16LE(4 * 50), 25);
    m.set(false);
    out = m.take(4 * 200);
    assert.ok(Math.abs(out.readInt16LE(4 * 50) - 150 * 0.25) <= 1, 'half way down');
    assert.equal(out.readInt16LE(4 * 150), 0);
    out = m.take(4 * 100);
    assert.equal(out.readInt16LE(4 * 50), 0);
    m.set(true);
    out = m.take(4 * 200);
    assert.ok(out.readInt16LE(4 * 150) >= 349 * 0.5 - 1, 'the track went on from where it stopped');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('songs added to the folder play from the next track on, and one removed never plays again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'music-'));
  try {
    let t = 0;
    const played = [];
    const decode = (file) => { played.push(file); const p = new PassThrough(); setImmediate(() => p.end(Buffer.alloc(4 * 10))); return { stdout: p, kill() {}, on() {} }; };
    const m = new Music({ dir, rate: 1000, gapMs: 0, rescanMs: 10_000, decode, now: () => t });
    m.take(40);
    assert.deepEqual(played, [], 'an empty folder: silence');
    writeFileSync(join(dir, 'a.mp3'), '');
    writeFileSync(join(dir, 'cover.jpg'), '');
    m.take(40);
    assert.deepEqual(played, [], 'not looked at again within rescanMs');
    t = 10_000;
    m.take(40);
    assert.deepEqual(played, [join(dir, 'a.mp3')], 'the new song, and only songs');
    writeFileSync(join(dir, 'b.ogg'), '');
    rmSync(join(dir, 'a.mp3'));
    for (let i = 0; i < 4; i++) { t += 10_000; await sleep(5); m.take(40); m.take(40); }
    assert.ok(played.length > 2 && played.slice(1).every((f) => f === join(dir, 'b.ogg')), played.join());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
