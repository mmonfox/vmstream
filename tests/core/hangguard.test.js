import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HangGuard } from '../../core/hangguard.js';

test('silent for the whole time: back to the newest snapshot from before it went silent; answering or busy starts over', () => {
  let now = 0;
  const done = [];
  const g = new HangGuard({ hangMs: 90_000, now: () => now, snapshots: () => [5_000, 20_000, 70_000], recover: (vm, at) => done.push([vm, at]) });
  now = 60_000; g.seen(1, false);
  now = 140_000; g.seen(1, false);
  assert.deepEqual(done, [], 'not yet 90 s');
  now = 145_000; g.seen(1, true);
  now = 150_000; g.seen(1, false);
  now = 239_000; g.seen(1, null);
  now = 240_000; g.seen(1, false);
  now = 329_000; g.seen(1, false);
  assert.deepEqual(done, []);
  now = 330_000; g.seen(1, false);
  assert.deepEqual(done, [[1, 70_000]], 'the newest from before 240 s');
  const g2 = new HangGuard({ hangMs: 10, now: () => now, snapshots: () => [now + 1], recover: (vm, at) => done.push([vm, at]) });
  g2.seen(2, false);
  now += 10;
  g2.seen(2, false);
  assert.deepEqual(done.at(-1), [2, null]);
});
