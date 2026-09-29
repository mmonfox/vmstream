import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GreenHeat, Gestures, eventsOf, DOUBLE_MS } from '../greenheat.js';
import { FakeSocket, fakeSleep } from './fakes.js';

const msg = (fields = {}) => JSON.stringify({ mobile: false, x: 0.25, y: 0.5, button: 'left', shift: false, ctrl: false, alt: false, time: 1790281353805, latency: 6.183, type: 'click', id: '3141592653', is_anonymous: false, latency_ms: 6183, ...fields });

function rig() {
  let t = 10_000;
  const out = [];
  const timers = [];
  const g = new Gestures({ emit: (x) => out.push(x), now: () => t, later: (fn, ms) => timers.push({ fn, at: t + ms }) });
  const feed = (fields) => { for (const e of eventsOf(msg(fields))) g.add(e); };
  const wait = (ms) => {
    t += ms;
    for (const tm of timers.splice(0)) if (tm.at <= t) tm.fn(); else timers.push(tm);
  };
  return { out, feed, wait };
}

test('events: only checked ones from viewers who share their Twitch id', () => {
  const [e] = eventsOf(msg());
  assert.deepEqual(e, { type: 'click', id: '3141592653', x: 0.25, y: 0.5, button: 'left', mods: { shift: false, ctrl: false, alt: false }, mobile: false, latencyMs: 6183, time: 1790281353805 });
  assert.equal(eventsOf(msg({ id: 987 }))[0].id, '987');
  assert.equal(eventsOf(`[${msg()},${msg({ type: 'hover' })}]`).length, 2);
  for (const text of [
    msg({ is_anonymous: true }), msg({ id: 'U1234abcd' }), msg({ id: 'A1234abcd' }), msg({ id: undefined }), msg({ id: 1.5 }),
    msg({ type: 'wheel' }), msg({ x: -0.1 }), msg({ y: 1.01 }), msg({ x: '0.5' }), msg({ x: null }), msg({ button: 'side' }),
    'not json', 'null', '"click"', `{"type":"click","id":"1","x":0.5,"y":0.5,"pad":"${'x'.repeat(5000)}"}`,
  ]) assert.deepEqual(eventsOf(text), [], text.slice(0, 80));
  assert.equal(eventsOf(msg({ latency_ms: -5 }))[0].latencyMs, null);
  assert.equal(eventsOf(msg({ shift: 'yes' }))[0].mods.shift, false);
});

test('press and release on the same spot is a click, once the double-click wait is over', () => {
  const r = rig();
  r.feed({ type: 'click' });
  r.feed({ type: 'release', x: 0.252 });
  assert.equal(r.out.length, 0);
  r.wait(DOUBLE_MS);
  assert.deepEqual(r.out.map((g) => [g.kind, g.x, g.y, g.channelId]), [['click', 0.25, 0.5, '3141592653']]);
});

test('two clicks on the same spot within the wait make one double-click', () => {
  const r = rig();
  r.feed({ type: 'click' }); r.feed({ type: 'release' });
  r.wait(150);
  r.feed({ type: 'click' }); r.feed({ type: 'release' });
  r.wait(DOUBLE_MS);
  assert.deepEqual(r.out.map((g) => g.kind), ['dclick']);
});

test('two clicks apart in time or place stay two clicks', () => {
  const r = rig();
  r.feed({ type: 'click' }); r.feed({ type: 'release' });
  r.wait(150);
  r.feed({ type: 'click', x: 0.4 }); r.feed({ type: 'release', x: 0.4 });
  r.wait(DOUBLE_MS);
  assert.deepEqual(r.out.map((g) => [g.kind, g.x]), [['click', 0.25], ['click', 0.4]]);
});

test('press, move and release is a drag from where it went down to where it came up', () => {
  const r = rig();
  r.feed({ type: 'click', x: 0.312, y: 0.1 });
  r.feed({ type: 'drag', x: 0.302, y: 0.1 });
  r.feed({ type: 'release', x: 0.271, y: 0.103 });
  assert.deepEqual(r.out.map((g) => [g.kind, g.x, g.y, g.x2, g.y2]), [['drag', 0.312, 0.1, 0.271, 0.103]]);
  assert.deepEqual(r.out[0].path, [[0.312, 0.1], [0.302, 0.1], [0.271, 0.103]]);
});

test('a drag keeps its whole way, thinned to 24 points with both ends, and how long it took', () => {
  const r = rig();
  r.feed({ type: 'click', x: 0.1, y: 0.1, time: 1000 });
  for (let i = 1; i < 100; i++) r.feed({ type: 'drag', x: 0.1 + i * 0.005, y: 0.1 + (i % 2) * 0.02, time: 1000 + i * 16 });
  r.feed({ type: 'release', x: 0.6, y: 0.1, time: 2700 });
  const [g] = r.out;
  assert.equal(g.kind, 'drag');
  assert.equal(g.path.length, 24);
  assert.deepEqual([g.path[0], g.path.at(-1)], [[0.1, 0.1], [0.6, 0.1]]);
  assert.equal(g.ms, 1700);
});

test('pressing on one spot for half a second or more is a hold, with how long', () => {
  const r = rig();
  r.feed({ type: 'click', time: 1000 }); r.feed({ type: 'release', time: 1800 });
  r.wait(1000);
  r.feed({ type: 'click', time: 5000 }); r.feed({ type: 'release', time: 60_000 });
  r.wait(1000);
  r.feed({ type: 'click', time: 9000 }); r.feed({ type: 'release', time: 9100 });
  r.wait(DOUBLE_MS);
  assert.deepEqual(r.out.map((g) => [g.kind, g.ms]), [['hold', 800], ['hold', 10_000], ['click', undefined]]);
});

test('a right press is a right-click where it went down; a middle click alone does nothing', () => {
  const r = rig();
  r.feed({ type: 'click', button: 'right' }); r.feed({ type: 'release', button: 'right', x: 0.3 });
  r.feed({ type: 'click', button: 'middle' }); r.feed({ type: 'release', button: 'middle' });
  assert.deepEqual(r.out.map((g) => [g.kind, g.x]), [['rclick', 0.25]]);
});

test('a middle-button drag scrolls where it started: down scrolls down, one notch per 3% of the height', () => {
  const r = rig();
  r.feed({ type: 'click', button: 'middle', x: 0.4, y: 0.2 });
  r.feed({ type: 'drag', button: 'middle', x: 0.4, y: 0.3 });
  r.feed({ type: 'release', button: 'middle', x: 0.41, y: 0.35 });
  r.wait(1000);
  r.feed({ type: 'click', button: 'middle', x: 0.4, y: 0.5 });
  r.feed({ type: 'release', button: 'middle', x: 0.4, y: 0.43 });
  assert.deepEqual(r.out.map((g) => [g.kind, g.x, g.y, g.n]), [['scroll', 0.4, 0.2, 5], ['scroll', 0.4, 0.5, -2]]);
});

test('hovers pass at most every 200 ms and never while a button is down', () => {
  const r = rig();
  for (let i = 0; i < 12; i++) { r.feed({ type: 'hover', x: i / 100 }); r.wait(16); }
  assert.equal(r.out.filter((g) => g.kind === 'hover').length, 1);
  r.wait(200);
  r.feed({ type: 'hover', x: 0.5 });
  r.feed({ type: 'click' });
  r.feed({ type: 'hover', x: 0.6 });
  r.wait(300);
  r.feed({ type: 'hover', x: 0.7 });
  assert.deepEqual(r.out.filter((g) => g.kind === 'hover').map((g) => g.x), [0, 0.5]);
});

test('a stray release or drag does nothing, and a viewer gets two gestures a second', () => {
  const r = rig();
  r.feed({ type: 'release' }); r.feed({ type: 'drag' });
  for (let i = 0; i < 4; i++) { r.feed({ type: 'click', button: 'right' }); r.feed({ type: 'release', button: 'right' }); }
  r.feed({ type: 'click', button: 'right', id: '777' }); r.feed({ type: 'release', button: 'right', id: '777' });
  assert.deepEqual(r.out.map((g) => g.channelId), ['3141592653', '3141592653', '777']);
});

test('listens on the channel, only listens, and reconnects', async () => {
  const ac = new AbortController();
  const sockets = [];
  const got = [];
  const states = [];
  const gh = new GreenHeat({
    channel: 'Moss_Byte',
    onGesture: (g) => got.push(g),
    onStatus: (s) => states.push(s.state),
    connect: (url) => { const s = new FakeSocket(); s.url = url; sockets.push(s); return s; },
    sleep: fakeSleep(ac, 1).sleep,
    later: (fn) => fn(),
  });
  const run = gh.run(ac.signal);
  assert.equal(sockets[0].url, 'wss://heat.prod.kr/moss_byte');
  sockets[0].open();
  sockets[0].receive(msg({ type: 'click' }));
  sockets[0].receive(msg({ type: 'release' }));
  assert.deepEqual(got.map((g) => g.kind), ['click']);
  assert.equal(sockets[0].sent.length, 0);
  sockets[0].drop();
  await run;
  assert.deepEqual(states, ['live', 'reconnecting']);
});

test('a channel login is required', () => {
  assert.throws(() => new GreenHeat({ channel: 'no spaces', onGesture() {} }), /channel login/);
});
