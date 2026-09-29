import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StageState, applyOps } from '../state.js';

test('top keeps at most three, names cut to 40, whole minutes of the hour, and patches like the rest', () => {
  const s = new StageState({ now: () => 0, autoFlush: false });
  const first = s.snapshot();
  assert.deepEqual(first.state.top, [], 'nobody at first');
  const patches = [];
  s.subscribe((p) => patches.push(p));
  s.top([
    { name: 'kiwi_bytes', minutes: 14.7 },
    { name: 'x'.repeat(60), minutes: 99 },
    { name: '', minutes: 5 },
    { name: 'noodle', minutes: 3 },
    { name: 'fourth', minutes: 2 },
  ]);
  s.flush();
  assert.deepEqual(s.snapshot().state.top, [{ name: 'kiwi_bytes', minutes: 14 }, { name: 'x'.repeat(40), minutes: 60 }]);
  const tree = structuredClone(first.state);
  for (const p of patches) applyOps(tree, p.ops);
  assert.deepEqual(tree, s.snapshot().state);
  s.top(null);
  assert.deepEqual(s.snapshot().state.top, []);
});

test('the real bot fills it: active minutes over the last hour, a flood counting once a minute', async () => {
  const { Gate } = await import('../../bot/gate.js');
  const { FakeClock, FakeGuest, FakeActions, FakeModeration, loadConfig } = await import('../../bot/tests/fakes.js');
  const clock = new FakeClock();
  const s = new StageState({ now: () => clock.now(), autoFlush: false });
  const gate = new Gate({
    config: await loadConfig(), stage: s, actions: new FakeActions(), moderation: new FakeModeration(), clock,
    guests: { 1: new FakeGuest(clock), 2: new FakeGuest(clock) }, onError: (e) => { throw e; },
  });
  const say = (id, text) => gate.handle({ platform: 'twitch', channelId: id, rawName: id, text, ts: clock.now() });
  for (let m = 0; m < 4; m++) {
    say('steady', '!keys');
    if (m === 0) for (let i = 0; i < 3; i++) say('flood', '!keys !keys !keys');
    clock.t += 60_000;
  }
  gate.tick();
  assert.deepEqual(s.snapshot().state.top, [{ name: 'steady', minutes: 4 }], 'one busy minute is not enough');
});
