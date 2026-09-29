import { test } from 'node:test';
import assert from 'node:assert/strict';
import { People } from '../people.js';
import { makeBot } from './fakes.js';

const MIN = 60_000;

function people() {
  const names = { nameFor: (id, raw) => raw, claim: (id, raw) => ({ name: raw }) };
  const limits = () => ({ people: { activeMinutes: 10, newMinutes: 5 } });
  return new People(names, limits);
}

test('spam in one minute counts as one active minute; the window is the last 60 minutes', () => {
  const ps = people();
  const a = ps.see({ platform: 'youtube', channelId: 'a', rawName: 'alice' }, 0);
  for (let t = 0; t < MIN; t += 250) ps.accept(a, t);
  assert.equal(ps.activeMinutes(a, MIN - 1), 1);
  ps.accept(a, MIN);
  assert.equal(ps.activeMinutes(a, MIN), 2);
  assert.deepEqual(ps.top(MIN), [{ name: 'alice', minutes: 2 }]);
  assert.equal(a.minutes.length, 2, 'one mark a minute, however many commands');
  assert.equal(ps.activeMinutes(a, 60 * MIN - 1), 2);
  assert.equal(ps.activeMinutes(a, 60 * MIN), 1);
  assert.deepEqual(ps.top(60 * MIN), [], 'under two minutes: not shown');
  assert.equal(ps.activeMinutes(a, 61 * MIN), 0);
  for (let m = 100; m < 200; m++) ps.accept(a, m * MIN);
  assert.equal(a.minutes.length, 60, 'keeps an hour of marks, no more');
  assert.equal(ps.activeMinutes(a, 199 * MIN), 60);
});

test('top: at most three, at least two minutes each, most first, then by name', () => {
  const ps = people();
  const at = (name, minutes) => {
    const p = ps.see({ platform: 'twitch', channelId: name, rawName: name }, 0);
    for (let m = 0; m < minutes; m++) ps.accept(p, (10 + m) * MIN + 5000);
    return p;
  };
  at('dave', 1);
  at('carol', 7);
  at('bob', 7);
  at('erin', 3);
  const ann = at('ann', 12);
  const now = 30 * MIN;
  assert.deepEqual(ps.top(now), [{ name: 'ann', minutes: 12 }, { name: 'bob', minutes: 7 }, { name: 'carol', minutes: 7 }]);
  assert.deepEqual(ps.top(now, { skip: (p) => p === ann }).map((t) => t.name), ['bob', 'carol', 'erin']);
});

test('the leaderboard leaves out the owner, anyone timed out and anyone the abuse gate holds back', async () => {
  const b = await makeBot();
  const tops = [];
  b.stage.top = (list) => tops.push(list);
  const who = ['UCa', 'UCb', 'UCc', 'UCd', 'UCo'];
  for (let m = 0; m < 5; m++) {
    for (const id of who) b.say(id, '!keys', id, id === 'UCo' ? { isOwner: true } : {});
    b.clock.t += MIN;
  }
  b.gate.tick();
  assert.deepEqual(tops.at(-1).map((t) => t.name), ['uca', 'ucb', 'ucc'], 'the owner is never on it');
  assert.deepEqual(tops.at(-1)[0], { name: 'uca', minutes: 5 });

  const ua = b.gate.people.get('youtube:UCa');
  b.gate.people.timeOut(ua, b.clock.now(), 10 * MIN);
  assert.ok(!b.gate.abuse.isGated(ua, b.clock.now()));
  b.gate.abuse.add(b.gate.people.get('youtube:UCb'), 'vetoed', b.clock.now(), 3);
  assert.ok(b.gate.abuse.isGated(b.gate.people.get('youtube:UCb'), b.clock.now()));
  b.gate.tick();
  assert.deepEqual(tops.at(-1).map((t) => t.name), ['ucc', 'ucd'], 'UCd moves up');
  b.clock.t += 10 * MIN;
  b.gate.tick();
  assert.deepEqual(tops.at(-1).map((t) => t.name), ['uca', 'ucc', 'ucd']);
});

test('the leaderboard goes to the stage when who is on it changes, new minutes at most once a minute', async () => {
  const b = await makeBot();
  const tops = [];
  b.stage.top = (list) => tops.push([b.clock.now(), list]);
  b.gate.tick();
  assert.deepEqual(tops, [[0, []]], 'empty once, at the start');
  b.say('UCa', '!keys');
  b.say('UCb', '!keys');
  b.clock.t = MIN;
  b.say('UCa', '!keys');
  b.gate.tick();
  assert.deepEqual(tops.at(-1), [MIN, [{ name: 'uca', minutes: 2 }]], 'on it: sent at once');
  b.clock.t = 110_000;
  b.say('UCb', '!keys');
  for (; b.clock.t <= 180_000; b.clock.t += 1000) {
    if (b.clock.t === 125_000) b.say('UCa', '!keys');
    b.gate.tick();
  }
  assert.deepEqual(tops.slice(2), [
    [110_000, [{ name: 'uca', minutes: 2 }, { name: 'ucb', minutes: 2 }]],
    [170_000, [{ name: 'uca', minutes: 3 }, { name: 'ucb', minutes: 2 }]],
  ], 'the new count waits for a minute since the last send, not every tick');
});
