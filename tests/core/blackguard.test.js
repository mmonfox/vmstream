import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlackGuard, isBlack, CHECK_MS, WAKE_MS, BLACK_MS, AGAIN_MS } from '../../core/blackguard.js';

const frame = (lit = 0, w = 64, h = 48) => {
  const rgb = Buffer.alloc(w * h * 3);
  for (let i = 0; i < lit; i++) rgb[i * 3 * 7] = 200;
  return { w, h, rgb };
};

test('a frame is black when next to no pixel is lit', () => {
  assert.equal(isBlack(frame(0)), true);
  assert.equal(isBlack(frame(1)), true, 'a pointer alone is still black');
  assert.equal(isBlack(frame(40)), false, 'a line of text is not');
  const grey = { w: 4, h: 4, rgb: Buffer.alloc(48, 30) };
  assert.equal(isBlack(grey), true, 'dim grey counts as black');
});

function rig({ screens, snaps = [], machine = 'win10' }) {
  let t = 1_000_000;
  const got = { woke: 0, recovered: [] };
  const g = new BlackGuard({
    slot: () => ({ machine, guarded: true, busy: false }),
    grab: async () => screens(t),
    wake: async () => { got.woke++; },
    snapshots: () => snaps,
    recover: (vm, at) => got.recovered.push([vm, at]),
    now: () => t,
  });
  const run = async (ms) => { for (const end = t + ms; t < end; t += CHECK_MS) await g.check(1); };
  return { g, got, run, at: () => t };
}

test('black for a while: a Shift first, then back to the newest snapshot from before it went black', async () => {
  const t0 = 1_000_000;
  const blackFrom = t0 + 60_000;
  const { got, run } = rig({ screens: (t) => frame(t < blackFrom ? 99 : 0), snaps: [t0 - 120_000, t0 + 30_000, t0 + 50_000, t0 + 70_000] });
  await run(60_000 + WAKE_MS);
  assert.equal(got.woke, 0, 'not yet');
  await run(CHECK_MS);
  assert.equal(got.woke, 1);
  await run(BLACK_MS);
  assert.deepEqual(got.recovered, [[1, t0 + 30_000]], 'the newest from before it was last seen lit');
});

test('a screen that comes back after the Shift is left alone', async () => {
  let woken = false;
  const { g, got, run } = rig({ screens: () => frame(woken ? 99 : 0), snaps: [1] });
  g.wake = async () => { woken = true; };
  await run(BLACK_MS * 2);
  assert.deepEqual(got.recovered, []);
});

test('black again soon after: further back each time, then starting over', async () => {
  const snaps = [100, 200, 300];
  const { got, run } = rig({ screens: () => frame(0), snaps });
  await run(BLACK_MS + CHECK_MS * 2);
  await run(BLACK_MS + CHECK_MS * 2);
  await run(BLACK_MS + CHECK_MS * 2);
  assert.deepEqual(got.recovered.map(([, at]) => at), [300, 200, 100]);
  await run(BLACK_MS + CHECK_MS * 2);
  assert.equal(got.recovered.at(-1)[1], null, 'nothing older: a reset');
  const n = got.recovered.length;
  await run(BLACK_MS * 3);
  assert.equal(got.recovered.length, n, 'black even after starting over: it stops trying');
  await run(AGAIN_MS);
  assert.ok(got.recovered.length > n, 'and tries again later');
});

test('a switch or restore on the way is no black screen; a guest that opts out is never checked', async () => {
  let busy = true;
  let grabbed = 0;
  const g = new BlackGuard({
    slot: () => ({ machine: 'x', guarded: true, busy }),
    grab: async () => { grabbed++; return frame(0); },
    wake: async () => {}, snapshots: () => [1], recover: () => assert.fail('no recovery'), now: () => 0,
  });
  for (let i = 0; i < 20; i++) await g.check(1);
  assert.equal(grabbed, 0);
  busy = false;
  g.slot = () => ({ machine: 'minecraft', guarded: false, busy: false });
  for (let i = 0; i < 20; i++) await g.check(1);
  assert.equal(grabbed, 0);
});
