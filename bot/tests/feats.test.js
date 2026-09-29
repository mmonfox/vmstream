import { test } from 'node:test';
import assert from 'node:assert/strict';
import { State } from '../lines.js';
import { makeBot } from './fakes.js';
import { Feats, featData, FEAT_COUNT } from '../feats.js';

const MIN = 60_000;
const NOON = Date.UTC(2026, 8, 26, 9);

async function drain(b, vm = 1) {
  while (await b.gate.arbiters.get(vm).runOne());
}

test('an achievement has one owner, whoever earned it first, and only earned ones reach the stage', async () => {
  const b = await makeBot();
  b.clock.t = NOON;
  b.say('111', '!k a', 'Ann');
  b.say('222', '!k b', 'Bob');
  b.say('111', '!k c', 'Ann');
  assert.deepEqual(b.stage.feats, [['ann', 'Press Start']], 'bob came second: taken');
  b.clock.t += MIN;
  b.say('111', '!t Hello, world!', 'Ann');
  b.clock.t += MIN;
  b.say('111', '!k alt f4', 'Ann');
  assert.deepEqual(b.stage.feats.slice(1), [['ann', 'Hello, World'], ['ann', 'Have You Tried Alt+F4']]);
  b.clock.t += MIN;
  b.say('222', '!k alt f4', 'Bob');
  assert.equal(b.stage.feats.length, 3, 'nobody gets one twice');
  const all = JSON.stringify(b.stage.snapshot());
  assert.ok(!all.includes('System32') && !all.includes('Diamonds'), 'the list itself never reaches the stage');
  assert.ok(FEAT_COUNT >= 50);
});

test('a try at System32 counts as done when the VM goes down within 10 minutes', async () => {
  const b = await makeBot();
  b.clock.t = NOON;
  b.say('111', '!t del /s /q C:\\Windows\\System32', 'Ann');
  assert.deepEqual(b.stage.feats.at(-1), ['ann', 'Tried to Delete System32']);
  b.clock.t += 2 * MIN;
  b.gate.recoverBlack(1, b.clock.now() - MIN);
  assert.deepEqual(b.stage.feats.slice(-2), [['ann', 'Too Many Windows'], ['ann', 'Deleted System32']]);
});

test('Minecraft: a log mined after turning to it, and a respawn', async () => {
  const b = await makeBot();
  b.clock.t = NOON;
  b.gate.machines.set(1, 'minecraft');
  const g = b.guests[1];
  g.turnList = { yaw: 0, pitch: 0, dist: 2, name: 'Oak Log' };
  g.mineTime = async () => ({ ms: 3000 });
  b.say('111', '!look log', 'Ann');
  await drain(b);
  b.clock.t += 5000;
  b.say('111', '!mine', 'Ann');
  await drain(b);
  assert.ok(b.stage.feats.some(([n, t]) => n === 'ann' && t === 'Getting Wood'), JSON.stringify(b.stage.feats));
  g.elements = ['Respawn'];
  b.clock.t += 5000;
  b.say('111', '!p Respawn', 'Ann');
  await drain(b);
  assert.deepEqual(b.stage.feats.at(-1), ['ann', 'Oops']);
});

test('counts carry on after the first: Skill Issue after five fails in a row, broken by a good one', () => {
  const got = [];
  const f = new Feats(featData(), (p, title) => got.push(title));
  const p = { id: 'a', name: 'Ann' };
  const fail = { cmd: { verb: 'x' }, state: 'failed' };
  for (let i = 0; i < 4; i++) f.event('cmd', p, fail, NOON);
  f.event('cmd', p, { cmd: { verb: 'key', keys: ['a'] }, state: State.OK }, NOON);
  for (let i = 0; i < 4; i++) f.event('cmd', p, fail, NOON);
  assert.ok(!got.includes('Skill Issue'));
  f.event('cmd', p, fail, NOON);
  assert.ok(got.includes('Skill Issue'));
});
