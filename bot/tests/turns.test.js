import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan, turnIsUp } from '../turns.js';
import { parse, turnMs } from '../parser.js';
import { FairQueue, Arbiter } from '../arbiter.js';
import { State } from '../lines.js';
import { loadConfig, FakeClock, FakeGuest, FakeStage } from './fakes.js';

const cfg = (await loadConfig()).current;
const limits = cfg.limits;
const one = (text) => parse(text, cfg)[0];
const planOf = (text) => plan(one(text), limits);

test('commands become units; a turn only pauses between units', () => {
  assert.equal(planOf('!repeat a 100').units.length, 100);
  assert.equal(planOf(`!t ${'x'.repeat(200)}`).units.length, 200);
  const send = planOf('!s hi').units;
  assert.deepEqual(send.at(-1).steps, [{ do: 'tap', keys: ['enter'] }]);
  const hold = planOf('!hold w 800').units;
  assert.deepEqual(hold, [{ steps: [{ do: 'hold', key: 'w', ms: 800 }], ms: 800, split: true }]);
  const seq = planOf('!combo c J2, ctrl s, t house').units;
  assert.equal(seq.length, 3, 'one unit per combo step');
  assert.equal(seq[2].steps.length, 5, 'typing inside a combo step is not split');
  assert.deepEqual(planOf('!t héllo').notes, ['skipped 1 characters with no key']);
  assert.deepEqual(planOf('!k ctrl s').units, [{ steps: [{ do: 'tap', keys: ['l_ctrl', 's'] }], ms: limits.timing.keyMs, split: false }], 'a chord is one tap');
  assert.deepEqual(planOf('!k down 5').units.map((u) => u.steps[0].keys.join('+')), ['down', 'down', 'down', 'down', 'down'], 'a count is five taps');
});

test('one command stays within about 10 s of VM time', () => {
  const big = planOf('!combo repeat a 100, repeat b 100, repeat c 100, repeat d 100, repeat e 100, repeat f 100');
  assert.equal(big.units.length, 2);
  assert.deepEqual(big.notes, ['cut to 10 s']);
  assert.equal(big.units.reduce((a, u) => a + u.ms, 0), 10_000);
  assert.equal(planOf('!hold w 10000').notes.length, 0, 'a full hold fits exactly');
});

test('a turn is up after the slice, and only when someone else waits', () => {
  assert.equal(turnIsUp(0, 2999, 3000, true), false);
  assert.equal(turnIsUp(0, 3000, 3000, true), true);
  assert.equal(turnIsUp(0, 60_000, 3000, false), false);
});

const item = (who, text, line = { id: text, state: State.WAITING }) => {
  const cmd = one(text);
  const p = plan(cmd, limits);
  return { who, name: who, cmd, units: p.units, notes: [...cmd.notes, ...p.notes], line };
};

test('the queue takes people in turn, least recently served first', () => {
  const q = new FairQueue(() => 2);
  q.push(item('a', '!k a'));
  q.push(item('a', '!k b'));
  q.push(item('b', '!k c'));
  q.push(item('c', '!k d'));
  assert.deepEqual(q.order().map((it) => it.cmd.raw), ['!k a', '!k c', '!k d', '!k b']);
  assert.equal(q.next().who, 'a');
  assert.deepEqual(q.order().map((it) => it.who), ['b', 'c', 'a']);
});

test('at most 2 waiting per person, a third replaces the older; identical ones are refused', () => {
  const q = new FairQueue(() => 2);
  q.push(item('a', '!k a'));
  assert.equal(q.push(item('a', '!K  A')).ok, false, 'identical');
  q.push(item('a', '!k b'));
  const r = q.push(item('a', '!k c'));
  assert.equal(r.replaced.cmd.raw, '!k a');
  assert.deepEqual(q.items().map((it) => it.cmd.raw), ['!k b', '!k c']);
});

test('one chat message never replaces its own waiting commands; a later message replaces the oldest', () => {
  const q = new FairQueue(() => 2);
  const msg = {};
  for (const k of ['a', 'b', 'c']) assert.equal(q.push({ ...item('a', `!k ${k}`), msg }).replaced, undefined);
  assert.deepEqual(q.items().map((it) => it.cmd.raw), ['!k a', '!k b', '!k c'], 'all three, in order');
  const r = q.push({ ...item('a', '!k d'), msg: {} });
  assert.equal(r.replaced.cmd.raw, '!k a');
  assert.deepEqual(q.items().map((it) => it.cmd.raw), ['!k b', '!k c', '!k d']);
});

function arbiter({ guestOpts } = {}) {
  const clock = new FakeClock();
  const guest = new FakeGuest(clock, guestOpts);
  const stage = new FakeStage();
  const a = new Arbiter({ vm: 1, guest, clock, stage, limits: () => limits, onError: (e) => { throw e; } });
  return { a, clock, guest, stage };
}

async function drain(a) {
  while (await a.runOne());
}

test('alone, a command runs to the end', async () => {
  const { a, clock, guest } = arbiter();
  const it = item('a', '!repeat right 100');
  a.enqueue(it);
  await drain(a);
  assert.equal(guest.taps('right'), 100);
  assert.equal(clock.now(), 5000);
  assert.equal(it.line.state, State.OK);
});

test('once someone else waits, the turn gets 3 s, pauses, and carries on after them', async () => {
  const { a, clock, guest, stage } = arbiter();
  const long = item('a', '!repeat right 250');
  a.enqueue(long);
  clock.at(1000, () => a.enqueue(item('b', '!k enter')));
  const paused = [];
  const orig = stage.line.bind(stage);
  stage.line = (l) => { if (l.state === State.PAUSED) paused.push(l.detail); orig(l); };
  await a.runOne();
  assert.equal(guest.taps('right'), 60, '3 s of 50 ms presses');
  await drain(a);
  assert.deepEqual(paused, ['paused for others, 2nd in line', 'paused for others, next up'], 'behind the other person, then next up while they go');
  assert.equal(guest.taps('right'), 100, 'the remainder, never more');
  const order = guest.calls.map((c) => c[1]);
  assert.equal(order.indexOf('enter'), 60, 'the other person went in between');
  assert.equal(long.line.state, State.ADJUSTED);
  assert.equal(long.line.detail, 'capped at 100 presses');
});

test('a slow press (Android finds take seconds) holds only its own VM, and there only its own turn', async () => {
  const vmOf = (vm) => {
    const clock = new FakeClock();
    const guest = new FakeGuest(clock, { elements: ['Settings'] });
    const stage = new FakeStage();
    return { guest, a: new Arbiter({ vm, guest, clock, stage, limits: () => limits, onError: (e) => { throw e; } }) };
  };
  const v1 = vmOf(1), v2 = vmOf(2);
  let found;
  v2.guest.press = (label) => { v2.guest.calls.push(['press', label]); return new Promise((ok) => { found = () => ok(true); }); };
  const slow = item('a', '!p Settings');
  const after = item('b', '!k enter');
  v2.a.enqueue(slow);
  v2.a.enqueue(after);
  const turn = v2.a.runOne();
  await new Promise((ok) => setImmediate(ok));
  assert.equal(slow.line.state, State.RUNNING);

  const other = item('c', '!k enter');
  v1.a.enqueue(other);
  await drain(v1.a);
  assert.equal(other.line.state, State.OK);
  assert.equal(after.line.state, State.WAITING, 'next in line on the slow VM');

  found();
  await turn;
  await drain(v2.a);
  assert.equal(slow.line.state, State.OK);
  assert.equal(after.line.state, State.OK);
  assert.deepEqual(v2.guest.calls.map((c) => c.join(' ')), ['press Settings', 'tap enter']);
});

test('a long hold lets go for others and holds the rest later', async () => {
  const { a, clock, guest } = arbiter();
  a.enqueue(item('a', '!hold w 10000'));
  a.enqueue(item('b', '!k enter'));
  await drain(a);
  const calls = guest.calls.map((c) => c.join(' '));
  assert.deepEqual(calls, ['down w', 'up w', 'tap enter', 'down w', 'up w']);
  assert.equal(clock.now(), 10_000 + 50);
});

test('!hv moves the pointer to a square or point and presses nothing', async () => {
  assert.deepEqual(planOf('!hv C7').units, [{ steps: [{ do: 'hover', target: { kind: 'square', col: 2, row: 6, sub: 0 } }], ms: limits.timing.moveMs, split: false }]);
  const { a, guest } = arbiter({ guestOpts: { size: [960, 720] } });
  const items = [item('a', '!hv C7'), item('b', '!hover C7.1'), item('c', '!hv 2A.6'), item('d', '!hv 5000 10'), item('e', '!hv 300 200')];
  for (const it of items) a.enqueue(it);
  await drain(a);
  assert.deepEqual(guest.calls, [
    ['click', 100, 260, 'left', 0], ['click', 86, 246, 'left', 0], ['click', 33, 60, 'left', 0],
    ['click', 959, 10, 'left', 0], ['click', 300, 200, 'left', 0],
  ]);
  assert.deepEqual([items[3].line.state, items[3].line.detail], [State.ADJUSTED, 'stopped at the edge']);
  assert.ok([0, 1, 2, 4].every((i) => items[i].line.state === State.OK));
});

test("while the host holds a VM, only the console's and the owner's commands run", async () => {
  const { a, guest } = arbiter();
  const chat = item('a', '!k a');
  const owner = Object.assign(item('own', '!k b'), { privileged: true, host: false });
  const console1 = Object.assign(item('host', '!k c'), { privileged: true, host: true });
  const older = Object.assign(item('host', '!k d'), { host: true });
  for (const it of [chat, owner, console1, older]) a.enqueue(it);
  a.hold('host has VM1');
  await drain(a);
  assert.deepEqual(guest.calls.map((c) => c[1]), ['b', 'c', 'd']);
  assert.deepEqual([chat.line.state, chat.line.detail], [State.FAILED, 'host has VM1']);
});

test('a press that went through says where it clicked: from core when it tells, else from the pointer the stage saw', async () => {
  const clock = new FakeClock();
  const guest = new FakeGuest(clock);
  const stage = new FakeStage();
  const pressed = [];
  const a = new Arbiter({ vm: 2, guest, clock, stage, limits: () => limits, onError: (e) => { throw e; }, onPressed: (it, at) => pressed.push([it.who, at]) });
  guest.press = async (label) => (label === 'Save' ? { x: 511.6, y: 20 } : true);
  a.enqueue(item('a', '!p Save'));
  stage.pointer(2, { x: 7, y: 8, who: 'b' });
  a.enqueue(item('b', '!p OK'));
  a.enqueue(item('c', '!p OK'));
  a.enqueue(item('b', '!combo p OK, k enter'));
  await drain(a);
  assert.deepEqual(pressed, [['a', { kind: 'point', x: 512, y: 20 }], ['b', { kind: 'point', x: 7, y: 8 }], ['b', { kind: 'point', x: 7, y: 8 }]]);
});

test('clicks resolve squares on the guest mode; off-screen stops at the edge; unknown buttons fail', async () => {
  const { a, guest } = arbiter({ guestOpts: { size: [960, 720], elements: ['Save'] } });
  const c1 = item('a', '!c C7');
  const c2 = item('b', '!c 5000 10');
  const c3 = item('c', '!p Open');
  const c4 = item('d', '!p Save');
  for (const it of [c1, c2, c3, c4]) a.enqueue(it);
  await drain(a);
  assert.deepEqual(guest.calls[0], ['click', 100, 260, 'left', 1]);
  assert.deepEqual(guest.calls[1], ['click', 959, 10, 'left', 1]);
  assert.deepEqual([c2.line.state, c2.line.detail], [State.ADJUSTED, 'stopped at the edge']);
  assert.deepEqual([c3.line.state, c3.line.detail], [State.FAILED, "no 'Open' on screen · !dc on it"]);
  assert.equal(c4.line.state, State.OK);
});

test("on Android a name that isn't on screen hints a tap, and notifications a swipe down", async () => {
  const { a, stage } = arbiter();
  stage.more = { slots: { 1: 'android', 2: null } };
  const [x, n] = [item('a', '!p Settings'), item('b', '!p notifications')];
  for (const it of [x, n]) a.enqueue(it);
  await drain(a);
  assert.deepEqual([x.line.detail, n.line.detail], ["no 'Settings' on screen · !c on it", 'swipe down from the top: !d M1 M12']);
});

const gestureItem = (who, fields) => {
  const cmd = { notes: [], via: 'stream', ...fields };
  cmd.raw ??= `${cmd.verb} ${cmd.target.x} ${cmd.target.y}`;
  const p = plan(cmd, limits);
  return { who, name: who, cmd, units: p.units, notes: p.notes, line: { id: `${who} ${cmd.raw}`, state: State.WAITING } };
};
const tap = (who, x) => gestureItem(who, { verb: 'click', target: { kind: 'point', x, y: 1 } });

test("while a person has the turn, their stream gestures run in order ahead of others; after 3 s with someone waiting it passes on", async () => {
  const { a, guest } = arbiter();
  for (const x of [1, 2, 3]) a.enqueue(tap('a', x));
  a.enqueue(item('b', '!k enter'));
  await drain(a);
  assert.deepEqual(guest.calls.map((c) => c[1]), [1, 2, 3, 'enter'], "a's turn: all three first");

  guest.calls.length = 0;
  for (let x = 1; x <= 9; x++) a.enqueue(tap('a', x));
  a.enqueue(item('b', '!k space'));
  await drain(a);
  assert.deepEqual(guest.calls.map((c) => c[1]), [1, 2, 3, 4, 5, 6, 'space', 7, 8, 9], '3 s, then b, then the rest');
});

test("a stream turn waits a moment for its holder's next gesture, not longer", async () => {
  const soon = arbiter();
  soon.a.enqueue(tap('a', 1));
  soon.a.enqueue(item('b', '!k enter'));
  soon.clock.at(700, () => soon.a.enqueue(tap('a', 2)));
  await drain(soon.a);
  assert.deepEqual(soon.guest.calls.map((c) => c[1]), [1, 2, 'enter']);

  const late = arbiter();
  late.a.enqueue(tap('a', 1));
  late.a.enqueue(item('b', '!repeat right 2'));
  late.clock.at(1400, () => late.a.enqueue(tap('a', 2)));
  await drain(late.a);
  assert.deepEqual(late.guest.calls.map((c) => c[1]), [1, 'right', 'right', 2]);
});

test('a hold or a path drag lets go when the turn is over, and the button always comes up', async () => {
  const { a, clock, guest } = arbiter();
  a.enqueue(gestureItem('a', { verb: 'mousehold', target: { kind: 'point', x: 5, y: 6 }, ms: 10_000 }));
  clock.at(1000, () => a.enqueue(item('b', '!k enter')));
  await drain(a);
  assert.deepEqual(guest.calls.map((c) => c.join(' ')), ['mdown 5 6 left', 'mup left', 'tap enter']);
  assert.equal(clock.now(), 3000 + 50, 'let go at 3 s, when b had waited');

  const path = [[0, 0], [100, 0], [100, 100]];
  const drag = gestureItem('c', { verb: 'drag', target: { kind: 'point', x: 0, y: 0 }, target2: { kind: 'point', x: 100, y: 100 }, path, ms: 1000 });
  guest.calls.length = 0;
  a.enqueue(drag);
  await drain(a);
  const moves = guest.calls.filter((c) => c[0] === 'mto');
  assert.equal(moves.length, 60, 'about 60 moves a second');
  assert.deepEqual([guest.calls[0], moves[29], moves.at(-1), guest.calls.at(-1)], [['mdown', 0, 0, 'left'], ['mto', 100, 0], ['mto', 100, 100], ['mup', 'left']]);
  assert.equal(drag.line.state, State.OK);

  const errors = [];
  const b = new Arbiter({ vm: 1, guest, clock, stage: new FakeStage(), limits: () => limits, onError: (e) => errors.push(e.message) });
  guest.calls.length = 0;
  guest.moveTo = async () => { throw new Error('VM gone'); };
  const broken = gestureItem('d', { verb: 'drag', target: { kind: 'point', x: 0, y: 0 }, target2: { kind: 'point', x: 9, y: 9 }, path: [[0, 0], [9, 9]], ms: 500 });
  b.enqueue(broken);
  await drain(b);
  assert.deepEqual([guest.calls.at(-1), broken.line.state, errors], [['mup', 'left'], State.FAILED, ['VM gone']], 'up, even when a move fails');
});

test("on a core without down, moveTo and up: one hold or path drag, cut to the turn's rest; older ones click and drag straight", async () => {
  const { a, clock, guest } = arbiter();
  for (const k of ['down', 'moveTo', 'up']) guest[k] = undefined;
  a.enqueue(item('b', '!k enter'));
  a.enqueue(gestureItem('a', { verb: 'mousehold', target: { kind: 'point', x: 5, y: 6 }, ms: 8000 }));
  a.enqueue(item('b', '!k space'));
  clock.at(10, () => a.enqueue(item('c', '!k tab')));
  await drain(a);
  assert.deepEqual(guest.calls.slice(0, 2).map((c) => c.join(' ')), ['tap enter', 'hold 5 6 left 3000'], 'someone waits: 3 s at most');
  guest.calls.length = 0;
  a.enqueue(gestureItem('a', { verb: 'drag', target: { kind: 'point', x: 0, y: 0 }, target2: { kind: 'point', x: 9, y: 9 }, path: [[0, 0], [4, 5], [9, 9]], ms: 700 }));
  await drain(a);
  assert.deepEqual(guest.calls.map((c) => c.join(' ')), ['dragPath 0,0 4,5 9,9 700'], 'alone: as long as it took');

  guest.calls.length = 0;
  guest.hold = undefined;
  guest.dragPath = undefined;
  a.enqueue(gestureItem('a', { verb: 'mousehold', target: { kind: 'point', x: 5, y: 6 }, ms: 800 }));
  await drain(a);
  a.enqueue(gestureItem('a', { verb: 'drag', target: { kind: 'point', x: 0, y: 0 }, target2: { kind: 'point', x: 9, y: 9 }, path: [[0, 0], [4, 5], [9, 9]], ms: 700 }));
  await drain(a);
  assert.deepEqual(guest.calls.map((c) => c.join(' ')), ['click 5 6 left 1', 'drag 0 0 9 9']);
});

test("a mine is one piece, so a busy queue can't let go of the button halfway through a block", async () => {
  const { plan } = await import('../turns.js');
  const { parse } = await import('../parser.js');
  const { loadConfig } = await import('./fakes.js');
  const cfg = (await loadConfig()).current;
  const units = (t) => plan(parse(t, cfg)[0], cfg.limits).units ?? plan(parse(t, cfg)[0], cfg.limits);
  const first = (t) => [units(t)].flat()[0];
  assert.equal(first('!mine 8').split, false);
  assert.equal(first('!walk 5').split, true, 'a walk may pause and go on');
  assert.equal(first('!mine 8').ms, 8000);
});

test('!hit waits for the swing to recharge; a shift-click carries its modifier', () => {
  const lim = { timing: { keyMs: 50, clickMs: 500 }, ceilings: { commandMs: 10000 } };
  const { units } = plan({ verb: 'repeat', keys: ['mouse_left'], count: 3, game: 'hit' }, lim);
  assert.deepEqual(units.map((u) => u.steps.map((s) => s.do)), [['tap'], ['wait', 'tap'], ['wait', 'tap']]);
  const fly = plan({ verb: 'key', keys: ['space'], game: 'fly' }, lim).units;
  assert.equal(fly.length, 1);
  assert.deepEqual(fly[0].steps.map((s) => s.do + (s.keys ? ' ' + s.keys : '') + (s.ms ? ' ' + s.ms : '')), ['tap space', 'wait 120', 'tap space']);
  const down = plan({ verb: 'key', keys: ['l_shift'], game: 'fly', way: 'down', ms: 2000 }, lim).units[0].steps;
  assert.deepEqual(down.map((s) => s.do + (s.keys ? ' ' + s.keys : '') + (s.ms ? ' ' + s.ms : '')), ['tap l_shift', 'wait 2000', 'tap l_shift']);
  const c = plan({ verb: 'click', target: null, mods: ['l_shift'] }, lim).units[0].steps[0];
  assert.deepEqual(c.mods, ['l_shift']);
});

test('!look C7 turns what is at C7 under the crosshair; a walk with jump holds Space too', async () => {
  const { a, guest } = arbiter({ guestOpts: { size: [1024, 768] } });
  for (const it of [item('a', '!look M10'), item('b', '!look A1'), item('c', '!walk 1 jump'), item('d', '!sneak')]) a.enqueue(it);
  await drain(a);
  const moves = guest.calls.filter((c) => c[0] === 'move');
  assert.deepEqual(moves[0], ['move', 5, 5], 'just past the middle: a small turn right and down');
  const [, dx, dy] = moves[1];
  assert.ok(Math.abs(dx / (100 / 45) + 41.8) < 1 && Math.abs(dy / (100 / 45) + 26.3) < 1, `${dx} ${dy}`);
  const keys = guest.calls.filter((c) => c[0] === 'down' || c[0] === 'up').map((c) => c.join(' '));
  assert.deepEqual(keys.slice(0, 4), ['down w', 'down space', 'up space', 'up w'], 'W first, then Space, and back up the other way');
  assert.ok(guest.calls.some((c) => c[0] === 'tap' && c[1] === 'l_shift'), '!sneak: one Shift, the game has it as a switch');
});

const inv = (over = {}) => [
  { n: 0, x: 0, y: 0, size: 0, count: 0, item: '' },
  { n: 3, x: 100, y: 500, size: 36, count: 3, item: 'torch' },
  { n: 12, x: 100, y: 300, size: 36, count: 64, item: 'oak_log' },
  { n: 20, x: 400, y: 300, size: 36, count: 0, item: '' },
].map((s) => ({ ...s, ...over[s.n] }));

test('!c 12 clicks slot 12 in the middle; !mv 20 on an empty slot, or with no screen up, fails plainly', async () => {
  const { a, guest } = arbiter({ guestOpts: { slots: inv() } });
  const ok = item('a', '!c 12');
  const empty = item('b', '!mv 20 3');
  for (const it of [ok, empty]) a.enqueue(it);
  await drain(a);
  assert.deepEqual(guest.calls.slice(0, 3), [['click', 118, 318, 'left', 0], ['move', 0, 0], ['click', 118, 318, 'left', 1]], 'there first, a push for any rest of the move, then the button');
  assert.deepEqual([empty.line.state, empty.line.detail], [State.FAILED, 'slot 20 is empty']);
  const off = arbiter({ guestOpts: { slots: [] } });
  const none = item('a', '!c 12');
  off.a.enqueue(none);
  await drain(off.a);
  assert.equal(none.line.detail, 'no slots on screen · !inv opens them');
  const pc = arbiter();
  const win = item('a', '!mv 12 3');
  pc.a.enqueue(win);
  await drain(pc.a);
  assert.equal(win.line.detail, "slot numbers are Minecraft's");
});

test('!mv 12 20 picks the stack up and puts it down; !mv 12 3 16 right-clicks 16 in and puts the rest back', async () => {
  const whole = arbiter({ guestOpts: { slots: inv() } });
  whole.a.enqueue(item('a', '!mv 12 20'));
  await drain(whole.a);
  assert.deepEqual(whole.guest.calls.filter((c) => c[0] === 'click' && c[4]).map((c) => c.slice(1, 4).join(' ')), ['118 318 left', '418 318 left']);
  const some = arbiter({ guestOpts: { slots: (i) => (i ? inv({ 0: { count: 48, item: 'oak_log' } }) : inv({ 3: { count: 0, item: '' } })) } });
  const it = item('a', '!mv 12 3 16');
  some.a.enqueue(it);
  await drain(some.a);
  const clicks = some.guest.calls.filter((c) => c[0] === 'click' && c[4]).map((c) => `${c[1]} ${c[2]} ${c[3]}`);
  assert.deepEqual(clicks, ['118 318 left', ...Array(16).fill('118 518 right'), '118 318 left']);
  assert.equal(it.line.state, State.OK);
  const other = arbiter({ guestOpts: { slots: inv() } });
  const bad = item('a', '!mv 12 3 16');
  other.a.enqueue(bad);
  await drain(other.a);
  assert.equal(bad.line.detail, 'slot 3 has something else', 'a part of a stack only goes onto the same thing');
});

test('!mv 12 alone is a shift-click', async () => {
  const { a, guest } = arbiter({ guestOpts: { slots: inv() } });
  a.enqueue(item('a', '!mv 12'));
  await drain(a);
  assert.deepEqual(guest.calls.filter((c) => c[0] !== 'turn').map((c) => c.slice(0, 2).join(' ')), ['click 118', 'move 0', 'down l_shift', 'click 118', 'up l_shift']);
});

test('!look cow turns by what the helper says and corrects; !mine log fails when the log is out of reach', async () => {
  const { a, guest } = arbiter({ guestOpts: { turns: [{ yaw: 45, pitch: -9, dist: 6, name: 'cow' }, { yaw: 2, pitch: 0, dist: 6, name: 'cow' }, { yaw: 0.2, pitch: 0.1, dist: 6, name: 'cow' }] } });
  const it = item('a', '!look cow');
  a.enqueue(it);
  await drain(a);
  assert.deepEqual(guest.calls.filter((c) => c[0] === 'move'), [['move', 100, -20], ['move', 4, 0]]);
  assert.deepEqual(guest.glides, [turnMs(100, -20), turnMs(4, 0)], 'the turn glides, and its correction too');
  assert.ok(guest.glides[0] > 150 && guest.glides[0] < 200 && guest.glides[1] < 100, 'quick: 46° in under 0.2 s');
  assert.equal(it.line.state, State.OK);
  assert.equal(it.line.detail, 'cow · 6 m · !walk cow goes there', 'out of reach: how to get there');
  const far = arbiter({ guestOpts: { turns: { yaw: 0, pitch: 0, dist: 11.6, name: 'Oak Log' } } });
  const mine = item('a', '!mine log');
  far.a.enqueue(mine);
  await drain(far.a);
  assert.deepEqual([mine.line.state, mine.line.detail], [State.FAILED, 'the nearest oak log is 12 m away · walk closer']);
  assert.ok(!far.guest.calls.some((c) => c[0] === 'down' && c[1] === 'mouse_left'), 'no mining when still out of reach');
  assert.ok(far.guest.calls.some((c) => c[0] === 'down' && c[1] === 'w'), 'it walked towards it first');
  const walk = arbiter({ guestOpts: { turns: [{ yaw: 20, pitch: 5, dist: 7, name: 'Birch Log' }, { yaw: 0, pitch: 0, dist: 7, name: 'Birch Log' }, { yaw: 0, pitch: 0, dist: 2.2, name: 'Birch Log' }] } });
  const log = item('a', '!mine log');
  walk.a.enqueue(log);
  await drain(walk.a);
  const keys = walk.guest.calls.filter((c) => c[0] === 'down' || c[0] === 'up').map((c) => c.join(' '));
  assert.deepEqual(keys, ['down w', 'up w', 'down mouse_left', 'up mouse_left']);
  assert.equal(log.line.state, State.OK);
  assert.equal(log.line.detail, 'birch log · 2 m', 'the words of the turn from close');
  const none = arbiter({ guestOpts: { turns: { none: true } } });
  const cow = item('a', '!look cow');
  none.a.enqueue(cow);
  await drain(none.a);
  assert.equal(cow.line.detail, 'no cow in sight · turn with !look left 90, or !walk to find one');
});

test('!walk tree turns to the nearest log and walks as far as it is, less two blocks', async () => {
  const { a, guest, clock } = arbiter({ guestOpts: { turns: [{ yaw: 10, pitch: 0, dist: 10.6, name: 'Oak Log' }, { yaw: 0, pitch: 0, dist: 10.6, name: 'Oak Log' }] } });
  const it = item('a', '!walk tree');
  a.enqueue(it);
  const t0 = clock.now();
  await drain(a);
  assert.deepEqual(guest.calls.filter((c) => c[0] === 'turn').map((c) => c[1]), ['log', 'log'].map(() => 'tree'));
  const keys = guest.calls.filter((c) => c[0] === 'down' || c[0] === 'up').map((c) => c.join(' '));
  assert.deepEqual(keys, ['down w', 'up w']);
  assert.ok(Math.abs(clock.now() - t0 - 450 - 1992) < 50, `walked ${clock.now() - t0} ms`);
  assert.equal(it.line.detail, 'oak log · 11 m');
});

test('!d 12 20 drags from slot to slot, over those between', async () => {
  const { a, guest } = arbiter({ guestOpts: { slots: inv() } });
  a.enqueue(item('a', '!d 12 20'));
  await drain(a);
  assert.deepEqual(guest.calls.find((c) => c[0] === 'drag'), ['drag', 118, 318, 418, 318]);
  const pc = arbiter();
  const bad = item('a', '!d 12 20');
  pc.a.enqueue(bad);
  await drain(pc.a);
  assert.equal(bad.line.detail, "slot numbers are Minecraft's");
});

test('!clear empties the line: Home, Shift+End, Backspace', async () => {
  const { a, guest } = arbiter();
  const it = item('a', '!clear');
  a.enqueue(it);
  await drain(a);
  assert.deepEqual(guest.calls.filter((c) => c[0] === 'tap').map((c) => c.slice(1).join('+')), ['home', 'l_shift+end', 'backspace']);
  assert.equal(it.line.state, State.OK);
  assert.equal(one('!clear now').error, 'it takes nothing: !clear');
});

test("!look left 90 in the game glides the view over a quarter second", async () => {
  const { a, guest } = arbiter({ guestOpts: { size: [1024, 768] } });
  a.enqueue(item('a', '!look left 90'));
  await drain(a);
  assert.deepEqual(guest.calls.filter((c) => c[0] === 'move'), [['move', -200, 0]]);
  assert.deepEqual(guest.glides, [252]);
  assert.equal(turnMs(0, 0), 0);
  assert.equal(turnMs(400, 0), 400, '180° is the longest');
});

test('a jump and a turn waiting run beside a walk, not after it; a second walk waits', async () => {
  const { a, guest } = arbiter({ guestOpts: { size: [1024, 768] } });
  const walk = item('a', '!walk 3'), jump = item('b', '!jump'), look = item('a', '!look right 45'), walk2 = item('c', '!back 1');
  for (const it of [walk, jump, look, walk2]) a.enqueue(it);
  await a.runOne();
  const seq = guest.calls.map((c) => c.slice(0, 2).join(' '));
  const wDown = seq.indexOf('down w'), wUp = seq.indexOf('up w');
  assert.ok(wDown >= 0 && wUp > wDown, seq.join(', '));
  const inside = seq.slice(wDown, wUp);
  assert.ok(inside.includes('tap space'), `the jump went while W was down: ${seq.join(', ')}`);
  assert.ok(inside.includes('move 100'), 'and the turn');
  assert.ok(!seq.includes('down s'), 'the other walk waits its turn');
  assert.equal(jump.line.state, State.OK);
  assert.equal(look.line.state, State.OK);
  await drain(a);
  assert.ok(guest.calls.some((c) => c[0] === 'down' && c[1] === 's'));
});

test('!eat holds the right button in one piece; !use 2 holds it 2 s', () => {
  const eat = planOf('!eat').units;
  assert.equal(eat.length, 1);
  assert.equal(eat[0].split, false);
  assert.deepEqual(eat[0].steps[0].key, 'mouse_right');
  assert.ok(eat[0].steps[0].ms >= 1600);
  assert.equal(planOf('!use 2').units[0].steps[0].ms, 2000);
});

test('a bare !use asks the game how long (arbiter.js \'use\'), in one piece', () => {
  const u = planOf('!use').units;
  assert.equal(u.length, 1);
  assert.deepEqual(u[0].steps, [{ do: 'use', maxMs: 3000 }]);
  assert.equal(u[0].split, false);
});

const screenOf = (held = null) => ({
  kind: 'inventory',
  held,
  slots: [
    { n: 3, x: 100, y: 500, size: 36, count: 3, role: 'hotbar', item: 'torch' },
    { n: 12, x: 100, y: 300, size: 36, count: 64, role: 'inv', item: 'oak_log' },
    { n: 20, x: 400, y: 300, size: 36, count: 0, role: 'inv', item: '' },
    { n: 47, x: 20, y: 40, size: 50, count: 0, role: 'button', item: '4 Oak Planks' },
  ],
});

test('slots as the helper tells them now: !mv reads what the pointer carries from held; a button is clicked, not moved', async () => {
  const whole = arbiter({ guestOpts: { slots: screenOf() } });
  whole.a.enqueue(item('a', '!mv 12 20'));
  await drain(whole.a);
  assert.deepEqual(whole.guest.calls.filter((c) => c[0] === 'click' && c[4]).map((c) => c.slice(1, 4).join(' ')), ['118 318 left', '418 318 left']);
  const carrying = arbiter({ guestOpts: { slots: screenOf({ count: 5, item: 'torch' }) } });
  const busy = item('a', '!mv 12 20');
  carrying.a.enqueue(busy);
  await drain(carrying.a);
  assert.equal(busy.line.detail, 'the pointer carries something · !c a slot for it first');
  const b = arbiter({ guestOpts: { slots: screenOf() } });
  const click = item('a', '!c 47');
  const mv = item('b', '!mv 47 20');
  for (const it of [click, mv]) b.a.enqueue(it);
  await drain(b.a);
  assert.deepEqual(b.guest.calls.find((c) => c[0] === 'click' && c[4]), ['click', 45, 65, 'left', 1], 'the button, where its number is');
  assert.equal(mv.line.detail, '47 is a button · !c 47 picks it');
});

test('!craft asks the game to craft by name, and says what it made or what is missing', async () => {
  const answers = { 'oak planks': { made: 4, item: 'Oak Planks' }, stick: { made: 8, item: 'Stick' }, 'wooden pickaxe': { need: '2 stick' }, chest: { table: true }, dirt: { none: true } };
  const { a, guest } = arbiter();
  const asked = [];
  guest.craft = async (what, count) => { asked.push([what, count]); return answers[what] ?? null; };
  const lines = ['!craft oak planks', '!craft stick 8', '!craft wooden pickaxe', '!craft chest', '!craft dirt', '!craft torch'].map((t, i) => item(String.fromCharCode(97 + i), t));
  for (const it of lines) a.enqueue(it);
  await drain(a);
  assert.deepEqual(asked, [['oak planks', null], ['stick', 8], ['wooden pickaxe', null], ['chest', null], ['dirt', null], ['torch', null]]);
  assert.deepEqual(lines.map((it) => [it.line.state, it.line.detail]), [
    [State.OK, '4 oak planks'],
    [State.OK, '8 stick'],
    [State.FAILED, 'missing: 2 stick'],
    [State.FAILED, 'needs a crafting table · !look crafting table then !use'],
    [State.FAILED, 'no recipe for dirt'],
    [State.FAILED, "the game's helper didn't craft it · a !reset updates it"],
  ]);
  const pc = arbiter();
  const win = item('a', '!craft stick');
  pc.a.enqueue(win);
  await drain(pc.a);
  assert.equal(win.line.detail, "crafting by name is Minecraft's");
});

test('!craft is one piece; its count is optional, at most 64', () => {
  assert.deepEqual(planOf('!craft oak planks').units.map((u) => u.steps), [[{ do: 'craft', what: 'oak planks', count: null }]]);
  assert.deepEqual(planOf('!craft stick 4').units[0].steps, [{ do: 'craft', what: 'stick', count: 4 }]);
  assert.equal(one('!craft torch 200').count, 64);
  assert.deepEqual(one('!craft torch 200').notes, ['at most 64']);
  assert.ok(one('!craft').error);
  assert.ok(one('!craft 4').error);
  assert.equal(one('!craft Oak_Planks').what, 'oak planks');
});

test('a switch stops the walk that runs, letting go of W, and drops what waits', async () => {
  const { a, guest, clock } = arbiter();
  const walk = item('a', '!walk 8'), next = item('b', '!c C7');
  a.enqueue(walk);
  a.enqueue(next);
  const run = a.runOne();
  await clock.sleep(1000);
  a.interrupt('the system changed');
  await run;
  const seq = guest.calls.map((c) => c.slice(0, 2).join(' '));
  assert.ok(seq.includes('down w') && seq.includes('up w'), seq.join(', '));
  assert.equal(walk.line.state, State.FAILED);
  assert.equal(walk.line.detail, 'the system changed');
  assert.equal(next.line.state, State.FAILED, 'what waited went');
  assert.equal(a.queue.size, 0, 'nothing of the walk is put back');
  assert.ok(!seq.some((s) => s.startsWith('click')), 'the click never ran');
});

test("in a game's menu a click waits for its pointer to land; in play clicks, hovers and drags are refused", async () => {
  const { a, guest, stage } = arbiter();
  stage.more = { play: { 1: false } };
  const c = item('a', '!c C7');
  a.enqueue(c);
  await drain(a);
  assert.deepEqual(guest.calls.slice(0, 3).map((x) => x[0]), ['click', 'move', 'click'], 'there first, a push for any rest, then the button');
  assert.deepEqual([guest.calls[0][4], guest.calls[2][4]], [0, 1]);
  stage.more = { play: { 1: true } };
  guest.calls.length = 0;
  const refused = ['!c C7', '!hv C7', '!d C7 D8', '!rc C7'].map((t, i) => item('abcd'[i], t));
  for (const it of refused) a.enqueue(it);
  await drain(a);
  assert.deepEqual(refused.map((it) => [it.line.state, it.line.detail]), refused.map(() => [State.FAILED, 'the game has the mouse · !inv first, or !look C7']));
  assert.deepEqual(guest.calls, [], 'nothing reached the game');
  const bare = item('a', '!c');
  a.enqueue(bare);
  await drain(a);
  assert.equal(bare.line.state, State.OK);
  const late = item('a', '!c C7');
  a.enqueue(late);
  let reads = 0;
  stage.snapshot = () => ({ state: { play: { 1: reads++ < 3 } } });
  await drain(a);
  assert.equal(late.line.state, State.OK, 'ran once the menu showed');
  const pc = arbiter();
  const w = item('a', '!c C7');
  pc.a.enqueue(w);
  await drain(pc.a);
  assert.deepEqual(pc.guest.calls.map((x) => x[0]), ['click']);
});
