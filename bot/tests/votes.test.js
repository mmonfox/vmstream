import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Votes, needFor } from '../votes.js';
import { loadConfig } from './fakes.js';

const limits = (await loadConfig()).current.limits;
const sizes = limits.votes.size;
const person = (id) => ({ id, name: id });

test('vote sizes follow activity, clamped, never more than are active', () => {
  const need = (kind, active) => needFor(kind, active, sizes);
  assert.equal(need('revert', 1), 0, 'alone: no vote');
  assert.equal(need('reset', 2), 2, 'capped at the number active');
  assert.deepEqual([need('revert', 5), need('timeout', 5), need('reset', 5)], [2, 3, 3]);
  assert.deepEqual([need('revert', 40), need('timeout', 40), need('reset', 40)], [4, 4, 6]);
  assert.deepEqual([need('revert', 25), need('reset', 30)], [3, 5], 'rounded half up');
  assert.deepEqual([need('revert', 100), need('timeout', 100), need('os', 100)], [6, 8, 10]);
});

function opened(votes, now, extra = {}) {
  return votes.open({ key: 'revert:1:1', family: 'revert:1', kind: 'revert', vm: 1, need: 2, asker: 'a', question: 'q', passText: 'p', change: {}, ...extra }, now);
}

test('casting is quiet and only counts once, in time, from accounts that are not new', () => {
  const votes = new Votes(() => limits.votes);
  const v = opened(votes, 0);
  assert.equal(votes.cast(v.id, person('a'), true, 0, false).counted, true);
  assert.equal(votes.cast(v.id, person('a'), true, 1, false).counted, false, 'duplicate');
  assert.equal(votes.cast(v.id, person('a'), false, 1, false).counted, false, 'no changing sides');
  assert.equal(votes.cast(v.id, person('new'), true, 1, true).counted, false, 'new account');
  assert.equal(votes.cast(v.id, person('late'), true, 60_000, false).counted, false, 'late');
  assert.equal(v.state, 'open');
});

test('a vote passes with enough yes votes, and more yes than no', () => {
  const votes = new Votes(() => limits.votes);
  const v = opened(votes, 0);
  votes.cast(v.id, person('a'), true, 0, false);
  votes.cast(v.id, person('b'), false, 0, false);
  votes.cast(v.id, person('c'), false, 0, false);
  assert.equal(votes.cast(v.id, person('d'), true, 0, false).passed, false, '2 yes, 2 no');
  assert.equal(votes.cast(v.id, person('e'), true, 0, false).passed, true);
  assert.equal(v.state, 'passed');
  assert.equal(votes.openCount(), 0);
});

test('two votes at most, the second slim; one per change; a passed change waits a minute', () => {
  const votes = new Votes(() => limits.votes);
  const a = opened(votes, 0);
  assert.equal(votes.refuse('revert:1', 0), `vote #${a.id} is on it · !yes ${a.id}`);
  const b = opened(votes, 0, { key: 'reset:1', family: 'reset:1' });
  assert.equal(b.slim, true);
  assert.equal(votes.refuse('reboot:1', 0), 'two votes are running, try again when one ends');
  votes.cast(a.id, person('x'), true, 1000, false);
  votes.cast(a.id, person('y'), true, 1000, false);
  assert.equal(votes.refuse('revert:1', 60_000), 'just passed · try in a minute');
  assert.equal(votes.refuse('revert:1', 61_001), null);
});

test('votes run a minute, then fail', () => {
  const votes = new Votes(() => limits.votes);
  const v = opened(votes, 0);
  assert.deepEqual(votes.tick(59_999), []);
  assert.deepEqual(votes.tick(60_000).map((x) => x.id), [v.id]);
  assert.equal(v.state, 'failed');
});

test('ids wrap at 1000 and skip 0', () => {
  const votes = new Votes(() => limits.votes);
  const ids = [];
  for (let i = 0; i < 1001; i++) {
    ids.push(opened(votes, i * 40_000).id);
    votes.tick(i * 40_000 + 30_000);
  }
  assert.equal(ids[998], 999);
  assert.equal(ids[999], 1, 'vote 1000 would be #0, so it is #1');
  assert.ok(ids.every((id) => id >= 1 && id <= 999));
});
