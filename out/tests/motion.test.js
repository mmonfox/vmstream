import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judge, changes, MotionWatch } from '../motion.js';

const smooth = () => Array.from({ length: 450 }, (_, i) => i % 210 >= 100 && i % 210 < 121);
const choppy = () => Array.from({ length: 450 }, (_, i) => i % 15 === 0);
const still = () => Array.from({ length: 450 }, () => false);

test('a card sliding frame after frame is smooth; the same slide at 2 new frames a second is choppy', () => {
  assert.equal(judge(smooth()).verdict, 'smooth');
  const j = judge(choppy());
  assert.equal(j.verdict, 'choppy');
  assert.equal(j.longestRun, 1);
  assert.equal(judge(still()).verdict, 'unclear', 'nothing moved: nothing to judge');
  assert.equal(judge([true, true, false, false, true]).verdict, 'unclear', 'too few changes to call it');
});

test('a frame changes when its grey values move, not for a stray pixel', () => {
  const a = Buffer.alloc(64 * 36, 100), b = Buffer.from(a), c = Buffer.from(a);
  b[5] = 180;
  c.fill(160, 0, 64 * 4);
  assert.deepEqual(changes([a, b, c]), [false, true]);
});

function rig(samples) {
  let t = 0;
  const restarts = [], logs = [];
  const enc = { spec: {}, proc: { up: true, since: -1e9 }, restart: async () => { restarts.push(t); enc.proc.since = t; } };
  const scaled = { spec: { from: 'main' }, proc: { up: true, since: -1e9 }, restart: async () => assert.fail('scaled profiles are not captures') };
  const w = new MotionWatch({
    encoders: () => [['main', enc], ['main-720', scaled]],
    sample: async () => samples.shift()(),
    log: (m) => logs.push(m), now: () => t,
  });
  return { w, restarts, logs, step: async (ms = 300_000) => { t += ms; await w.tick(); } };
}

test('choppy twice in a row restarts the capture once, and a smooth sample in between resets the count', async () => {
  const r = rig([choppy, smooth, choppy, choppy, smooth]);
  await r.step(); await r.step(); await r.step();
  assert.equal(r.restarts.length, 0, 'choppy, smooth, choppy: no restart');
  await r.step();
  assert.equal(r.restarts.length, 1);
  assert.match(r.logs[0], /main: the capture is choppy .* restarting it/);
  await r.step();
  assert.equal(r.w.snapshot().main.verdict, 'smooth');
});

test('still choppy after a restart: not the recorder, so it is left alone for hours', async () => {
  const r = rig([choppy, choppy, choppy, choppy, choppy]);
  await r.step(); await r.step();
  assert.equal(r.restarts.length, 1);
  await r.step();
  assert.match(r.logs.at(-1), /still choppy after its restart/);
  await r.step(); await r.step();
  assert.equal(r.restarts.length, 1, 'no restart loop');
  assert.equal(r.w.snapshot().main.verdict, 'choppy', 'the samples after the restart were taken, the ones in the rest were not');
});

test('a capture that just started is not judged', async () => {
  const r = rig([choppy, choppy, choppy]);
  const [[, enc]] = r.w.encoders();
  await r.step();
  enc.proc.since = 900_000;
  await r.step(0);
  assert.equal(r.restarts.length, 0);
  assert.equal(Object.keys(r.w.snapshot()).length, 1);
});
