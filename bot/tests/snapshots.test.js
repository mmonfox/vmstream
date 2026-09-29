import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keepRolling, ageLabel, pickRevert, Rolling, Bookmarks } from '../snapshots.js';
import { loadConfig } from './fakes.js';

const limits = (await loadConfig()).current.limits;
const MIN = 60_000;

test('a day of minute snapshots thins out to the three tiers', () => {
  const rolling = new Rolling(() => limits.snapshots.tiers);
  let removed = 0;
  for (let m = 0; m <= 26 * 60; m++) {
    rolling.taken('vista', m * MIN);
    removed += rolling.prune('vista', m * MIN).length;
  }
  const now = 26 * 60 * MIN;
  const ages = rolling.times('vista').map((t) => (now - t) / MIN).sort((a, b) => a - b);
  assert.ok(ages.length >= 50 && ages.length <= 57, `kept ${ages.length}`);
  assert.equal(ages[0], 0, 'the newest is kept');
  assert.deepEqual(ages.slice(0, 16), Array.from({ length: 16 }, (_, i) => i), 'every minute for 15 minutes');
  assert.ok(ages.at(-1) <= 24 * 60 && ages.at(-1) >= 23 * 60, 'the oldest is about a day old');
  assert.ok(removed > 1400);
});

test('kept snapshots stay kept as they age', () => {
  const times = Array.from({ length: 200 }, (_, m) => m * MIN);
  const early = keepRolling(times, 200 * MIN, limits.snapshots.tiers);
  const later = keepRolling([...early], 230 * MIN, limits.snapshots.tiers);
  for (const t of later) assert.ok(early.has(t));
});

test('labels and picking what a revert means', () => {
  assert.equal(ageLabel(0, 3 * MIN), '3m');
  assert.equal(ageLabel(0, 20 * 1000), '1m');
  assert.equal(ageLabel(0, 180 * MIN), '3h');
  const times = Array.from({ length: 30 }, (_, m) => m * MIN);
  const now = 29 * MIN + 10_000;
  assert.equal(pickRevert(times, now, 3), 26 * MIN);
  assert.equal(pickRevert(times, now, 29), 0);
  assert.equal(pickRevert(times, now, 90), null, 'nothing that old');
  assert.equal(pickRevert([], now, 1), null);
});

test("bookmarks: five per system, that system's oldest replaced when full, the same name replaced in place", () => {
  const marks = new Bookmarks(() => limits.bookmarks.perSystem);
  ['a', 'b', 'c', 'd', 'e'].forEach((name, i) => marks.save({ name, os: 'vista', vm: 1, at: i }));
  assert.equal(marks.replacedBy('f', 'vista').name, 'a');
  assert.equal(marks.replacedBy('f', 'xp'), null, "another system's list has room");
  assert.equal(marks.save({ name: 'f', os: 'xp', vm: 2, at: 10 }), null);
  assert.equal(marks.save({ name: 'g', os: 'vista', vm: 1, at: 11 }).name, 'a');
  assert.equal(marks.replacedBy('c', 'vista').name, 'c');
  marks.save({ name: 'c', os: 'xp', vm: 2, at: 12 });
  assert.deepEqual(marks.list('vista').map((b) => b.name), ['b', 'c', 'd', 'e', 'g']);
  assert.deepEqual(marks.list('xp').map((b) => b.name), ['f', 'c']);
  assert.equal(marks.find('c', 'vista').os, 'vista', 'your own system first');
  assert.equal(marks.find('c', 'android').os, 'xp', 'else the newest on another');
  assert.equal(marks.find('zz', 'vista'), null);
});
