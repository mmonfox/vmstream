import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StageState, applyOps } from '../state.js';

function setup() {
  const clock = { t: 1_000_000 };
  const s = new StageState({ now: () => clock.t, autoFlush: false });
  const patches = [];
  s.subscribe((p) => patches.push(p));
  return { s, clock, patches };
}

function replays(s, first, patches) {
  const tree = structuredClone(first.state);
  let rev = first.rev;
  for (const p of patches) {
    assert.equal(p.rev, rev + 1, 'revs follow on without gaps');
    rev = p.rev;
    applyOps(tree, p.ops);
  }
  const now = s.snapshot({ host: true });
  assert.equal(now.rev, rev);
  assert.deepEqual(tree, now.state);
}

test('snapshot plus patches equals the next snapshot, through every kind of change', () => {
  const { s, clock, patches } = setup();
  const first = s.snapshot({ host: true });
  const line = { id: 1, who: 'ann', vm: 1, raw: '!k a', state: 'waiting', detail: 'next up', command: { verb: 'key', raw: '!k a', notes: [], keys: ['a'] } };
  s.line(line);
  s.flush();
  clock.t += 50;
  s.line({ ...line, state: 'running', detail: '' });
  s.system('VM1 back 1 min');
  s.vote({ id: 145, vm: 1, question: 'VM1 back 1 min?', asker: 'ann', need: 2, slim: false, yes: ['ann'], no: [], state: 'open', closesAt: clock.t + 30_000 });
  s.hint('numlock', "read 'numlok' as numlock");
  s.cursor('ann', 1, { kind: 'square', col: 2, row: 6, sub: 5 });
  s.host(1, true);
  s.flush();
  s.slots({ 2: 'xp' });
  s.pointer(1, { x: 10, y: 20, down: true, who: 'ann' });
  s.key(1, 'l_ctrl', true, 'ann');
  s.key(1, 'l_ctrl', false);
  s.leds(2, { caps: true, num: false, scroll: false });
  s.busy(1, 'Loading 1 min back', 2500);
  s.snapshots(1, [{ at: clock.t - 60_000, image: Buffer.from('png1') }, { base: true, image: Buffer.from('base') }]);
  s.undo(1, { at: clock.t, os: 'vista', image: Buffer.from('undo') });
  s.bookmarks([{ name: 'house', os: 'vista', vm: 1, at: clock.t, image: Buffer.from('bm') }]);
  s.colour('ann', '#FF7AB6');
  s.active(12);
  s.view({ brb: true });
  s.console({ chatPaused: true, reports: [{ name: 'spamton', reports: 3, strikes: 1, timedOut: false }] });
  s.flush();
  clock.t += 10_000;
  s.cursor('ann', 1, null);
  s.cursor('nobody', 2, null);
  s.busy(1, null);
  s.layout(1);
  s.flush();
  replays(s, first, patches);
  const t = s.snapshot().state;
  assert.equal(t.layout, 1, 'layout(1) holds even with VM2 open');
  assert.deepEqual(t.keys[1], {}, 'down then up leaves nothing lit');
  assert.equal(t.colours.ann, '#ff7ab6');
  assert.equal(t.console, undefined, 'the stream never gets the console part');
});

test('a line keeps its place and first state; ran adds up over pauses', () => {
  const { s, clock } = setup();
  const l = { id: 7, who: 'bo', vm: 2, raw: '!t hi', state: 'running', detail: '', command: { verb: 'type', text: 'hi' } };
  s.line(l);
  s.system('something');
  clock.t += 300;
  s.line({ ...l, state: 'paused', detail: 'paused for others, next up' });
  clock.t += 1000;
  s.line({ ...l, state: 'running' });
  clock.t += 200;
  s.line({ ...l, state: 'ok' });
  const it = s.snapshot().state.feed.l7;
  assert.equal(it.seq, 1, 'still before the system line');
  assert.equal(it.born, 'running');
  assert.equal(it.ran, 500);
  assert.equal(it.stateAt, clock.t);
  assert.equal(s.snapshot().state.feed.s1.seq, 2);
  assert.equal(it.platform, null, 'no platform given: no mark');
  s.line({ ...l, id: 8, platform: 'twitch' });
  s.line({ ...l, id: 9, platform: 'myspace' });
  assert.equal(s.snapshot().state.feed.l8.platform, 'twitch');
  assert.equal(s.snapshot().state.feed.l9.platform, null, 'only youtube and twitch');
});

test('the chat log keeps the last 60 finished items, and unfinished ones longer', () => {
  const { s } = setup();
  s.line({ id: 1, who: 'w', vm: 1, raw: '!k a', state: 'waiting', detail: 'next up' });
  for (let i = 2; i <= 100; i++) s.line({ id: i, who: 'x', vm: 1, raw: '!k a', state: 'ok', detail: '' });
  const feed = s.snapshot().state.feed;
  assert.equal(Object.keys(feed).length, 60);
  assert.ok(feed.l1, 'the waiting line stays');
  assert.ok(feed.l100 && !feed.l40);
});

test('votes: closed ones linger 3 s for the page, then go; an id coming round again is a new card', () => {
  const { s, clock } = setup();
  const v = { id: 5, vm: 1, question: 'Reset VM1?', asker: 'a', need: 3, slim: false, yes: ['a'], no: [], state: 'open', closesAt: clock.t + 30_000, change: { kind: 'revert', vm: 1, at: 123 } };
  s.vote(v);
  assert.deepEqual(s.snapshot().state.votes[5].pick, { vm: 1, at: 123 }, 'the pick comes from the change');
  assert.equal(s.snapshot().state.votes[5].change, undefined, 'the change itself is not copied');
  clock.t += 1000;
  s.vote({ ...v, yes: ['a', 'b', 'c'], state: 'passed' });
  const closed = s.snapshot().state.votes[5];
  assert.equal(closed.closedAt, clock.t);
  clock.t += 2999;
  s.sweep();
  assert.ok(s.snapshot().state.votes[5]);
  clock.t += 1;
  s.sweep();
  assert.equal(s.snapshot().state.votes[5], undefined);
  s.vote({ ...v, change: { kind: 'load', name: 'house', os: 'xp' } });
  assert.deepEqual(s.snapshot().state.votes[5].pick, { bookmark: 'house', os: 'xp' });
  s.vote({ ...v, change: { kind: 'reset', vm: 2, os: 'xp' } });
  assert.deepEqual(s.snapshot().state.votes[5].pick, { vm: 2, at: null }, 'a reset (!revert base) rings the base card');
});

test('sweep: hints end, idle cursors go at 75 s, stuck keys clear at 15 s', () => {
  const { s, clock } = setup();
  s.hint('a', 'try a');
  s.cursor('ann', 1, { kind: 'point', x: 1, y: 2 });
  s.key(2, 'w', true, 'ann');
  clock.t += 6500;
  s.sweep();
  assert.equal(s.snapshot().state.hint, null);
  clock.t += 8500;
  s.sweep();
  assert.deepEqual(s.snapshot().state.keys[2], {});
  assert.ok(s.snapshot().state.cursors['1:ann']);
  clock.t += 60_000;
  s.sweep();
  assert.deepEqual(s.snapshot().state.cursors, {});
});

test('the pointer carries the person whose action runs, and their cursor rides along', () => {
  const { s } = setup();
  s.pointer(2, { x: 100.4, y: 50, down: false, who: 'kiwi' });
  const t = s.snapshot().state;
  assert.deepEqual([t.pointer[2].x, t.pointer[2].who], [100, 'kiwi']);
  assert.deepEqual(t.cursors['2:kiwi'].target, { kind: 'point', x: 100, y: 50 });
  assert.equal(t.cursors['2:kiwi'].follow, true);
  s.pointer(1, { x: 5, y: 5 });
  assert.equal(Object.keys(s.snapshot().state.cursors).length, 1);
});

test('slots decide the layout unless it is set; unknown systems are refused', () => {
  const { s } = setup();
  s.slots({ 2: 'android' });
  assert.equal(s.snapshot().state.layout, 2);
  s.slots({ 2: null });
  assert.equal(s.snapshot().state.layout, 1);
  s.slots({ 1: 'win11' });
  assert.equal(s.snapshot().state.slots[1], null);
  s.layout(2);
  assert.equal(s.snapshot().state.layout, 2);
  s.layout('auto');
  assert.equal(s.snapshot().state.layout, 1);
});

test('images: served by id, kept when an update leaves them out, dropped when nothing uses them', () => {
  const { s, clock } = setup();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  s.snapshots(1, [{ at: 1000, image: png }, { base: true, image: '/tmp/base.jpg' }]);
  let list = s.snapshot().state.snapshots[1];
  assert.equal(list[0].at, 1000);
  assert.ok(list[1].base, 'the base goes last');
  const id = list[0].img.slice(5, list[0].img.indexOf('?'));
  assert.deepEqual(s.image(id), { data: png, type: 'image/png', v: 1 });
  assert.equal(s.image(list[1].img.slice(5, list[1].img.indexOf('?'))).type, 'image/jpeg');
  clock.t += 60_000;
  s.snapshots(1, [{ at: 2000, image: Buffer.from([0xff, 0xd8]) }, { at: 1000 }, { base: true }]);
  list = s.snapshot().state.snapshots[1];
  assert.deepEqual(list.map((x) => x.at ?? 'base'), [2000, 1000, 'base']);
  assert.equal(list[1].img, `/img/${id}?v=1`, 'the same image, not sent again');
  s.snapshots(1, [{ at: 2000 }]);
  assert.equal(s.image(id), null, 'nothing shows the 1000 one any more');
});

test('bookmarks: per system, newest first, from either shape the bot sends', () => {
  const { s } = setup();
  s.bookmarks([{ name: 'old', os: 'xp', at: 1, png: '/tmp/a.png' }, { name: 'new', os: 'xp', at: 5 }, { name: 'house', os: 'vista', at: 3 }, { name: 'x', os: 'win11', at: 1 }]);
  let b = s.snapshot().state.bookmarks;
  assert.deepEqual(Object.keys(b).sort(), ['vista', 'xp']);
  assert.deepEqual(b.xp.map((x) => x.name), ['new', 'old']);
  assert.match(b.xp[1].img, /^\/img\/kxp-old-1\?v=\d+$/);
  s.bookmarks({ android: [{ name: 'cat', at: 9, thumb: Buffer.from([0xff, 0xd8]) }] });
  b = s.snapshot().state.bookmarks;
  assert.deepEqual(Object.keys(b), ['android']);
  assert.equal(s.image(b.android[0].img.slice(5, b.android[0].img.indexOf('?'))).type, 'image/jpeg');
});

test('reports gather per person for the host console, and a time-out marks them', () => {
  const { s } = setup();
  s.report({ reporter: 'ann', target: 'spamton' });
  s.report({ reporter: 'bob', target: 'spamton' });
  s.report({ reporter: 'bob', target: 'spamton' });
  s.report({ reporter: 'cy', target: 'other' });
  let r = s.snapshot({ host: true }).state.console.reports;
  assert.deepEqual(r.map((x) => [x.name, x.reports]), [['other', 1], ['spamton', 2]]);
  s.system('spamton timed out · 10 min');
  r = s.snapshot({ host: true }).state.console.reports;
  assert.equal(r.find((x) => x.name === 'spamton').timedOut, true);
  assert.equal(s.snapshot().state.console, undefined);
});

test('input is copied in: changing the caller\'s object afterwards changes nothing', () => {
  const { s } = setup();
  const line = { id: 1, who: 'a', vm: 1, raw: '!k a', state: 'ok', detail: '', command: { verb: 'key', keys: ['a'] } };
  s.line(line);
  line.command.keys.push('b');
  line.state = 'failed';
  assert.deepEqual(s.snapshot().state.feed.l1.command.keys, ['a']);
  assert.equal(s.snapshot().state.feed.l1.state, 'ok');
});

test('patches go out once per tick by themselves', async () => {
  const s = new StageState();
  const got = [];
  s.subscribe((p) => got.push(p));
  s.active(3);
  s.host(2, true);
  assert.equal(got.length, 0);
  await Promise.resolve();
  assert.equal(got.length, 1);
  assert.equal(got[0].ops.length, 2);
});

test('the real bot drives the Stage port: lines, votes, cursors, hints and system lines land in the state', async () => {
  const { Gate } = await import('../../bot/gate.js');
  const { FakeClock, FakeGuest, FakeActions, FakeModeration, loadConfig } = await import('../../bot/tests/fakes.js');
  const clock = new FakeClock();
  clock.t = 5_000_000;
  const s = new StageState({ now: () => clock.now(), autoFlush: false });
  const gate = new Gate({
    config: await loadConfig(), stage: s, actions: new FakeActions(), moderation: new FakeModeration(), clock,
    guests: { 1: new FakeGuest(clock), 2: new FakeGuest(clock) }, onError: (e) => { throw e; },
  });
  const first = s.snapshot({ host: true });
  const patches = [];
  s.subscribe((p) => patches.push(p));
  const say = (id, text) => gate.handle({ platform: 'youtube', channelId: id, rawName: id, text, ts: clock.now() });
  for (const id of ['ann', 'bob', 'cy']) say(id, '!keys');
  clock.t += 6 * 60_000;
  for (const id of ['ann', 'bob', 'cy']) say(id, '!keys');
  say('ann', '!aim C7.5');
  say('bob', '!k numlok');
  say('cy', '!reboot');
  say('ann', '!reboot');
  gate.hostTake(2);
  while (await gate.arbiters.get(1).runOne());
  s.flush();
  replays(s, first, patches);
  const t = s.snapshot().state;
  const lines = Object.values(t.feed).filter((i) => i.kind === 'line');
  const numlok = lines.find((l) => l.raw === '!k numlok');
  assert.deepEqual([numlok.state, numlok.detail, numlok.command.keys], ['adjusted', "read 'numlok' as numlock", ['numlock']]);
  assert.deepEqual(t.cursors['1:ann'].target, { kind: 'square', col: 2, row: 6, sub: 5 });
  assert.equal(t.hint.key, 'numlock');
  const vote = Object.values(t.votes)[0];
  assert.deepEqual([vote.question, vote.yes], ['Restart VM1?', ['cy', 'ann']]);
  assert.equal(t.host[2], true);
  assert.ok(Object.values(t.feed).some((i) => i.kind === 'system' && i.text === 'Host has VM2'));
});

test('systems chat may pick and the platforms that are live: kept as core says, unknown systems dropped', () => {
  const { s } = setup();
  assert.equal(s.snapshot().state.systems, null, 'not said yet');
  s.systems(['win98', 'vista', 'amiga', 'vista']);
  assert.deepEqual(s.snapshot().state.systems, ['win98', 'vista']);
  assert.deepEqual(s.snapshot().state.live, { youtube: false, twitch: false });
  s.live({ youtube: true });
  const rev = s.snapshot().rev;
  s.live({ youtube: true });
  assert.equal(s.snapshot().rev, rev, 'no change, no patch');
  assert.deepEqual(s.snapshot().state.live, { youtube: true, twitch: false });
});

test('pressable: the systems with the guest helper, as core says', () => {
  const { s } = setup();
  assert.equal(s.snapshot().state.pressable, null, 'not said yet');
  s.pressable(['xp', 'vista', 'amiga']);
  assert.deepEqual(s.snapshot().state.pressable, ['xp', 'vista']);
});

test('lan: the systems on the private LAN, as core says', () => {
  const { s } = setup();
  assert.equal(s.snapshot().state.lan, null, 'not said yet');
  s.lan(['vista', 'xp', 'android', 'amiga']);
  assert.deepEqual(s.snapshot().state.lan, ['vista', 'xp', 'android']);
});

test('the finished chat log survives a core restart, under keys a new bot cannot reuse', () => {
  const { s } = setup();
  s.line({ id: 1, who: 'ann', vm: 1, raw: '!c C7', state: 'ok', detail: '', command: { verb: 'click' } });
  s.line({ id: 2, who: 'bob', vm: 1, raw: '!t hi', state: 'running', detail: '', command: null });
  s.system('VM2 · Win10');
  const kept = JSON.parse(JSON.stringify(s.keep()));
  assert.deepEqual(kept.feed.map((it) => it.raw ?? it.text), ['!c C7', 'VM2 · Win10'], 'unfinished lines are left out');

  const { s: next } = setup();
  next.restore(kept);
  next.line({ id: 1, who: 'cat', vm: 1, raw: '!k enter', state: 'ok', detail: '', command: null });
  const feed = Object.values(next.snapshot().state.feed).sort((a, b) => a.seq - b.seq);
  assert.deepEqual(feed.map((it) => it.raw ?? it.text), ['!c C7', 'VM2 · Win10', '!k enter'], 'old lines first, the new one after');
  assert.equal(new Set(feed.map((it) => it.key)).size, 3);
  next.restore(null);
});

test('moving: VM2\'s guest moving over to VM1, then done', () => {
  const { s, clock } = setup();
  s.moving(2, 1);
  assert.deepEqual(s.snapshot().state.moving, { from: 2, to: 1, at: clock.t });
  s.moving(null);
  assert.equal(s.snapshot().state.moving, null);
  s.moving(2, 2);
  assert.equal(s.snapshot().state.moving, null, 'not onto itself');
});

test('one cursor rides the real pointer: the next person to use it takes it over, and a hover stays', async () => {
  const { StageState } = await import('../state.js');
  const st = new StageState();
  st.pointer(1, { x: 10, y: 10, who: 'moss_byte' });
  st.cursor('ann', 1, { kind: 'point', x: 5, y: 5 });
  st.pointer(1, { x: 20, y: 20, who: 'moss_byte2' });
  const keys = Object.keys(st.snapshot().state.cursors ?? {}).sort();
  assert.deepEqual(keys, ['1:ann', '1:moss_byte2']);
});

test("a system's picture as it switches away is its last, and a new one gets a new address", () => {
  const s = new StageState({ now: () => 1_000_000, autoFlush: false });
  const png = (x) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(x)]);
  s.shot('vista', png('one'));
  const first = s.snapshot().state.shots.vista;
  assert.match(first, /^\/img\/x-vista\?v=\d+$/);
  s.shot('vista', png('one'));
  assert.equal(s.snapshot().state.shots.vista, first, 'the same picture: the same address');
  s.shot('vista', png('two'));
  assert.notEqual(s.snapshot().state.shots.vista, first, 'a new picture: a new address, so no browser keeps the old one');
  s.shot('nope', png('x'));
  assert.equal(s.snapshot().state.shots.nope, undefined);
});

test("Minecraft's fov on each VM: a number of degrees, or null", () => {
  const s = new StageState({ now: () => 1_000_000, autoFlush: false });
  assert.deepEqual(s.snapshot().state.fov, { 1: null, 2: null, 3: null, 4: null });
  s.fov(1, 90);
  s.fov(2, 'wide');
  s.fov(4, 70);
  s.fov(5, 70);
  assert.deepEqual(s.snapshot().state.fov, { 1: 90, 2: null, 3: null, 4: 70 });
  s.fov(1, null);
  assert.equal(s.snapshot().state.fov[1], null);
});

test('the view: blur, asleep and cinema are flags, and anything else is left out', () => {
  const { s } = setup();
  s.view({ blur: 1, asleep: true, sneaky: 'x' });
  s.flush?.();
  const v = s.snapshot({ host: false }).state.view;
  assert.equal(v.blur, true);
  assert.equal(v.asleep, true);
  assert.equal('sneaky' in v, false);
  s.view({ blur: false });
  assert.equal(s.snapshot({ host: false }).state.view.blur, false);
});

test('three or four VMs open lay out two by two; the units may come in any order, and the free tiles follow the limit', () => {
  const s = new StageState({ now: () => 1_000_000, autoFlush: false });
  const st = () => s.snapshot().state;
  s.slots({ 2: 'xp' });
  assert.equal(st().layout, 2);
  s.slots({ 3: 'win10' });
  assert.equal(st().layout, 4, 'three: two by two');
  s.slots({ 4: 'android' });
  assert.equal(st().layout, 4);
  s.slots({ 3: null, 4: null });
  assert.equal(st().layout, 2);
  s.layout(4);
  assert.equal(st().layout, 4, 'the host may choose it');
  s.layout('auto');
  s.units({ 1: 3, 2: 2, 3: 1, 4: 4 });
  assert.deepEqual(st().units, { 1: 3, 2: 2, 3: 1, 4: 4 });
  s.units({ 1: 2, 2: 2 });
  assert.deepEqual(st().units, { 1: 1, 2: 2, 3: 3, 4: 4 }, 'not one of each: as they were made');
  s.units({ 1: 2, 2: 1 });
  assert.deepEqual(st().units, { 1: 2, 2: 1, 3: 3, 4: 4 });
  assert.equal(st().vmsMax, 1);
  s.vmsMax(3);
  s.vmsMax(9);
  assert.equal(st().vmsMax, 4);
  s.bookmarks({ 'xp@vm3': [{ name: 'a', at: 1 }], 'xp@vm9': [{ name: 'b', at: 1 }] });
  assert.deepEqual(Object.keys(st().bookmarks), ['xp@vm3'], "unit 3's machine is one, a ninth isn't");
});
