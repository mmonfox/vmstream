import { test } from 'node:test';
import assert from 'node:assert/strict';
import { State } from '../lines.js';
import { parse } from '../parser.js';
import { harmOf } from '../abuse.js';
import { makeBot, loadConfig } from './fakes.js';

const MIN = 60_000;

async function bot() {
  const b = await makeBot();
  const person = (id) => b.gate.people.get(`youtube:${id}`);
  const score = (id) => b.gate.abuse.score(person(id), b.clock.t);
  const gated = (id) => b.gate.abuse.isGated(person(id), b.clock.t);
  const say = (id, text, extra) => b.say(id, text, id, extra)[0];
  const pass = async (ms, each = 1000) => {
    for (let t = 0; t < ms; t += each) {
      b.clock.t += each;
      b.gate.tick();
      for (const vm of [1, 2]) while (await b.gate.arbiters.get(vm).runOne());
    }
  };
  return { b, person, score, gated, say, pass };
}

function regulars(b, ids) {
  for (const id of ids) b.say(id, '!keys');
  b.clock.t += 6 * MIN;
  for (const id of ids) b.say(id, '!keys');
}

test('destructive keys and typed commands are recognised; everyday ones are not', async () => {
  const cfg = (await loadConfig()).current;
  const harm = (t) => [...harmOf(parse(t, cfg)[0])].join(' ');
  for (const t of ['!k alt+f4', '!k ctrl alt del', '!combo ctrl alt delete', '!k win l']) assert.equal(harm(t), 'keys', t);
  for (const t of [
    "!t Format('C',true);", '!s Del("C:/Home/*");', '!t DelTree("/Home")', '!s format c: /q', '!s del /f /s /q c:\\*',
    '!s rd /s /q c:\\windows', '!s rmdir docs', '!s shutdown /s /t 0', '!s diskpart', '!s cipher /w:c', '!s sudo rm -rf /',
    '!s rm -r ~', '!s mkfs.ext4 /dev/sda1', '!s dd if=/dev/zero of=/dev/sda', '!s poweroff', '!combo win r, t shutdown -s, enter', '!t taskkill /f /im csrss.exe', '!s taskkill /im winlogon.exe /f',
  ]) assert.equal(harm(t), 'text', t);
  for (const t of ['!k win r', '!k alt tab', '!k ctrl s', '!t hello world', '!t format your essay', '!t Delete this',
    '!s dir /s', '!s ls -la', '!t the model (new)', '!s del notes.txt', '!s cd ..', '!s taskkill /im notepad.exe']) assert.equal(harm(t), '', t);
});

test('one person alone playing hard for 15 minutes never trips it: nobody else to hurt', async () => {
  const { b, score, gated, say, pass } = await bot();
  say('ann', '!keys');
  const plays = ['!c A1', '!k enter', '!t hello', '!d A1 C3', '!k alt+f4', '!p OK', '!scroll C7 down 3', '!k ctrl s'];
  for (let m = 0; m < 15; m++) {
    if (m % 3 === 0) assert.equal(say('ann', ['!os xp', '!os 98', '!os 10', '!os vista', '!reboot'][(m / 3) % 5]).detail, 'no vote needed');
    if (m === 7) assert.equal(say('ann', '!s shutdown /s /t 0').state, State.WAITING);
    if (m === 9) say('ann', '!reset');
    for (let i = 0; i < 10; i++) {
      say('ann', plays[(m + i) % plays.length]);
      if (i % 3 === 0) for (let j = 0; j < 3; j++) say('ann', '!k a');
      await pass(2000);
    }
    await pass(40_000, 5000);
  }
  assert.ok(score('ann') > 0 && score('ann') < 2, `score ${score('ann')}`);
  assert.equal(gated('ann'), false);
  const line = say('ann', '!os xp');
  assert.deepEqual([line.state, line.detail], [State.OK, 'no vote needed'], 'still at once');
});

test('two people busy on one VM: honest heavy use stays under the gate, and alone later it is at once as ever', async () => {
  const { b, score, gated, say, pass } = await bot();
  regulars(b, ['ann', 'bob']);
  for (let m = 0; m < 12; m++) {
    for (let i = 0; i < 6; i++) {
      say('bob', ['!c B2', '!t notes', '!k enter'][i % 3]);
      say('ann', ['!c D4', '!k tab', '!t hi bob'][i % 3]);
      await pass(5000);
    }
    if (m % 4 === 1) for (let j = 0; j < 4; j++) say('ann', '!k down');
    if (m === 2) {
      const vote = say('ann', '!os xp');
      assert.equal(vote.state, State.VOTE);
      say('bob', '!os xp');
    }
    if (m === 5) say('ann', '!k alt+f4');
    if (m === 6) say('ann', '!reboot');
    await pass(30_000, 5000);
    assert.equal(gated('ann'), false, `minute ${m}: ${score('ann')}`);
  }
  assert.ok(score('ann') < 10 && score('ann') > 1, `ann ${score('ann')}`);
  assert.ok(score('bob') < 1, `bob ${score('bob')}`);
  await pass(11 * MIN, 30_000);
  const line = say('ann', '!os 98');
  assert.deepEqual([line.state, line.detail], [State.OK, 'no vote needed']);
});

test('abuse over others\' work trips it: alone later, their big changes go to a vote that nobody is there to pass', async () => {
  const { b, score, gated, say, pass } = await bot();
  regulars(b, ['bob', 'mal', 'cy']);
  b.gate.snapshotTaken(1, b.clock.t - 5 * MIN);
  let page = 0;
  const bobWorks = async (s) => {
    for (let t = 0; t < s; t += 10) {
      say('bob', `!t page ${(page += 1)}`);
      await pass(10_000, 5000);
    }
  };
  await bobWorks(30);
  const revert = say('mal', '!revert 5');
  assert.equal(revert.state, State.VOTE);
  b.say('bob', `!no ${revert.detail.match(/#(\d+)/)[1]}`);
  await bobWorks(40);
  say('mal', '!os 98');
  await bobWorks(40);
  say('mal', '!k alt+f4');
  say('mal', "!s Format('C',TRUE);");
  b.clock.t += 7000;
  say('bob', '!report mal');
  say('cy', '!report mal');
  await bobWorks(30);
  assert.ok(score('mal') >= 10, `mal ${score('mal')}`);
  assert.equal(gated('mal'), true);
  assert.ok(score('bob') < 1 && score('cy') < 1);

  const shown = b.stage.consoles.at(-1).people;
  assert.deepEqual(shown.map((r) => [r.name, r.gated]), [['mal', true]]);
  assert.match(shown[0].why, /over others' work|destructive|votes voted down|reported/);
  const onStream = JSON.stringify([...b.stage.lines.values(), b.stage.notices, [...b.stage.votes.values()], b.stage.hints]);
  assert.doesNotMatch(onStream, /score|abuse|gated/i);

  await pass(12 * MIN, 30_000);
  assert.equal(gated('mal'), true, `still ${score('mal')}`);
  const os = say('mal', '!os xp');
  assert.deepEqual([os.state, os.detail.replace(/#\d+/, '#n')], [State.VOTE, 'vote #n · needs 3']);
  await pass(31_000);
  assert.equal(b.gate.machines.osOf(1), 'vista', 'nobody passed it');
  const before = b.actions.changes.length;
  await pass(25 * MIN, 60_000);
  assert.equal(gated('mal'), false, `${score('mal')}`);
  const again = say('mal', '!os xp');
  assert.deepEqual([again.state, again.detail], [State.OK, 'no vote needed']);
  assert.equal(b.actions.changes.length, before + 1);
});

test('floods count while others are around: the rate limit, repeated text, gestures over a turn\'s 20', async () => {
  const { b, score, gated, say, pass } = await bot();
  regulars(b, ['bob', 'sam']);
  for (let s = 0; s < 60; s++) {
    for (let j = 0; j < 4; j++) say('sam', '!t buy my stuff');
    await pass(1000);
    if (s % 20 === 0) say('bob', '!c A1');
  }
  assert.equal(gated('sam'), true, `sam ${score('sam')}`);
  assert.ok(score('bob') < 1);

  const c = await bot();
  regulars(c.b, ['bob', 'gil']);
  c.say('bob', '!t a long essay about nothing much');
  for (let s = 0; s < 360; s++) {
    c.b.gate.streamGesture({ platform: 'youtube', channelId: 'gil', kind: 'click', x: (300 + (s % 7)) / 2560, y: 660 / 1440 });
    c.b.clock.t += 500;
    c.b.gate.tick();
    if (s === 150) assert.equal(c.gated('gil'), false, `gil after 75 s: ${c.score('gil')}`);
  }
  assert.equal(c.gated('gil'), true, `gil ${c.score('gil')}`);

  const d = await bot();
  regulars(d.b, ['bob', 'art']);
  const draw = (x) => d.b.gate.streamGesture({ platform: 'youtube', channelId: 'art', kind: 'click', x: x / 2560, y: 660 / 1440 });
  draw(100);
  while (await d.b.gate.arbiters.get(1).runOne());
  for (let i = 0; i < 30; i++) draw(200 + i);
  assert.equal(d.score('art'), 0, 'nobody waits: nobody hurt');
  d.say('bob', '!k a');
  for (let i = 0; i < 30; i++) draw(300 + i);
  assert.ok(d.score('art') >= 10, `art ${d.score('art')}`);
});

test('mods, the owner and the host never get a score', async () => {
  const { b, person, say, pass } = await bot();
  regulars(b, ['bob', 'mo']);
  const mod = { isMod: true };
  for (let i = 0; i < 3; i++) {
    say('bob', '!t work');
    say('mo', '!revert 1', mod);
    say('mo', '!k alt+f4', mod);
    say('mo', '!s shutdown /s', mod);
    for (let j = 0; j < 5; j++) say('mo', '!k a', mod);
    await pass(40_000, 5000);
  }
  say('bob', '!report mo');
  assert.equal(b.gate.abuse.score(person('mo'), b.clock.t), 0);
  b.say('own', '!s rm -rf /', 'own', { isOwner: true });
  b.gate.hostRun(1, '!s diskpart');
  assert.equal(b.gate.abuse.score(person('own'), b.clock.t), 0);
  assert.deepEqual(b.gate.abuse.list(b.clock.t), []);
});
