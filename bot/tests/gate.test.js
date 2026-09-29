import { test } from 'node:test';
import assert from 'node:assert/strict';
import { State } from '../lines.js';
import { makeBot } from './fakes.js';

const MIN = 60_000;

function regulars(b, ids) {
  for (const id of ids) b.say(id, '!keys');
  b.clock.t += 6 * MIN;
  for (const id of ids) b.say(id, '!keys');
}

async function drain(b, vm = 1) {
  while (await b.gate.arbiters.get(vm).runOne());
}

test('mods and the owner put up the "be right back" card and hide the rail, quietly; anyone else is told', async () => {
  const b = await makeBot();
  const mod = { isMod: true, platform: 'twitch' };
  const owner = { isOwner: true };
  assert.equal(b.say('a', '!brb')[0].detail, 'mods only');
  assert.equal(b.say('a', '!cinema on')[0].detail, 'mods only');
  assert.deepEqual(b.stage.views, []);
  assert.deepEqual(b.say('m', '!brb', 'Mod', mod), [], 'no chat line: the stage shows it');
  assert.deepEqual(b.stage.shown, { cinema: false, brb: true });
  b.say('m', '!brb', 'Mod', mod);
  assert.equal(b.stage.shown.brb, false, 'again: off');
  b.say('own', '!cinema on', 'Owner', owner);
  b.say('own', '!cinema on', 'Owner', owner);
  assert.equal(b.stage.shown.cinema, true, 'on stays on');
  b.stage.view({ brb: true });
  b.say('m', '!brb', 'Mod', mod);
  assert.equal(b.stage.shown.brb, false, 'toggles from what the stage shows');
  assert.deepEqual(b.gate.hostRun(1, '!cinema'), []);
  assert.equal(b.stage.shown.cinema, false);
  assert.equal(b.say('m', '!brb maybe', 'Mod', mod)[0].detail, '!brb on its own, or !brb on or off');
  const spam = b.say('b', '!brb !brb !brb !brb !brb');
  assert.ok(spam.length < 5);
  b.stage.view = undefined;
  assert.equal(b.say('m', '!brb on', 'Mod', mod)[0].detail, 'the stage has no such view');
});

test("the owner's chat commands have the host's privileges but carry their own name; the console's none", async () => {
  const b = await makeBot();
  const owner = { isOwner: true };
  b.gate.hostTake(1);
  assert.equal(b.say('a', '!c C7')[0].detail, 'host has VM1');
  b.say('own', '!hv C7', 'Owner', owner);
  b.gate.hostRun(1, '!k a');
  const [mine, consoles] = b.gate.arbiters.get(1).queue.order();
  assert.deepEqual([mine.name, mine.host, mine.privileged], ['owner', false, true], 'core names the owner: their cursor shows');
  assert.deepEqual([consoles.host, consoles.privileged], [true, true], 'the console: no cursor');
  await drain(b);
  assert.deepEqual(b.guests[1].calls.map((c) => c[0]), ['click', 'tap'], 'both ran while the host holds VM1');
  assert.equal(b.guests[1].calls[0][4], 0, '!hv presses nothing');
});

test('everyday input: 3 per 6 s, "slow down" said once, one message keeps its own, a later third replaces the older, identical refused', async () => {
  const b = await makeBot();
  const lines = b.say('UCa', '!k a !k b !k c !k d !k e', 'Ann');
  assert.equal(lines.length, 4, 'the fifth is dropped quietly');
  assert.equal(lines[3].detail, 'slow down · 3 per 6 s');
  assert.deepEqual(lines.slice(0, 3).map((l) => l.detail), ['next up', 'waiting, 2nd in line', 'waiting, 3rd in line'], 'a message never replaces its own first steps');
  b.clock.t += 7000;
  assert.notEqual(b.say('UCa', '!k f')[0].state, State.FAILED);
  assert.deepEqual([lines[0].state, lines[0].detail], [State.FAILED, 'replaced by a newer one'], 'a later message replaces the oldest waiting');
  b.clock.t += 7000;
  assert.equal(b.say('UCa', '!k c')[0].detail, 'already waiting');
  await drain(b);
  assert.deepEqual(b.guests[1].calls.map((c) => c.join(' ')), ['tap b', 'tap c', 'tap f']);
});

test('lines carry stream names; a bare click needs a cursor', async () => {
  const b = await makeBot();
  const [miss] = b.say('UCp', '!c', 'Pixel Goose 🦆');
  assert.deepEqual([miss.who, miss.detail], ['pixelgoose', 'point first with !aim']);
  b.say('UCp', '!aim C7');
  assert.deepEqual(b.stage.cursors.at(-1), ['pixelgoose', 1, { kind: 'square', col: 2, row: 6, sub: 0 }]);
  b.clock.t += 7000;
  const [click] = b.say('UCp', '!c');
  assert.deepEqual(click.command.cursor, { kind: 'square', col: 2, row: 6, sub: 0 }, "the line says where: the bot's cursor, for the stage's preview");
  assert.equal(b.say('UCp', '!c D7')[0].command.cursor, undefined, 'a click with a target needs none');
  await drain(b);
  assert.deepEqual(b.guests[1].calls[0], ['click', 106, 277, 'left', 1]);
  assert.equal(click.state, State.OK);
});

function pressesAt(b, vm, where) {
  const g = b.guests[vm];
  g.press = async (label) => {
    g.calls.push(['press', label]);
    const at = where[label];
    if (!at) return false;
    const cur = b.gate.arbiters.get(vm).current;
    b.stage.pointer(vm, { x: at[0], y: at[1], down: false, who: cur && !cur.host ? cur.name : null });
    return true;
  };
  return g;
}

test('a bare click goes where your last !p pressed', async () => {
  const b = await makeBot();
  const g = pressesAt(b, 1, { Save: [300, 200], Open: [40, 700] });
  b.say('ann', '!aim C7');
  b.say('ann', '!p Save');
  await drain(b);
  assert.deepEqual(b.stage.cursors.at(-1), ['ann', 1, { kind: 'point', x: 300, y: 200 }], 'the stage cursor sits on the press');
  b.clock.t += 7000;
  b.say('ann', '!c !rc');
  await drain(b);
  b.say('ann', '!dc');
  await drain(b);
  assert.deepEqual(g.calls.slice(-3), [['click', 300, 200, 'left', 1], ['click', 300, 200, 'right', 1], ['click', 300, 200, 'left', 2]]);

  b.clock.t += 7000;
  b.say('ann', '!p Cancel');
  b.say('bob', '!p Open');
  await drain(b);
  b.clock.t += 7000;
  b.say('ann', '!c');
  await drain(b);
  assert.deepEqual(g.calls.at(-1), ['click', 300, 200, 'left', 1]);
  assert.equal(b.gate.cursors.get('1:youtube:bob').x, 40);

  b.clock.t += 7000;
  b.say('ann', '!aim C7');
  b.say('ann', '!c');
  await drain(b);
  assert.deepEqual(g.calls.at(-1), ['click', 106, 277, 'left', 1]);

  b.clock.t += 7000;
  b.say('ann', '!join 2');
  assert.equal(b.say('ann', '!c')[0].detail, 'point first with !aim', 'a press on VM1 is no cursor on VM2');
});

test("a press whose pointer isn't known, or isn't that person's, leaves the cursor alone; the console's draws none", async () => {
  const b = await makeBot();
  const g = b.guests[1];
  g.press = async () => { b.stage.pointer(1, { x: 5, y: 5, who: 'someoneelse' }); return true; };
  b.say('ann', '!p Save');
  await drain(b);
  assert.equal(b.gate.cursors.has('1:youtube:ann'), false);
  b.stage.snapshot = () => { throw new Error('no stage'); };
  b.say('ann', '!p Save !c');
  await drain(b);
  assert.equal(b.gate.cursors.has('1:youtube:ann'), false);

  delete b.stage.snapshot;
  pressesAt(b, 1, { Start: [12, 750] });
  const drawn = b.stage.cursors.length;
  b.gate.hostRun(1, '!p Start');
  await drain(b);
  b.gate.hostRun(1, '!c');
  await drain(b);
  assert.deepEqual(g.calls.at(-1), ['click', 12, 750, 'left', 1]);
  assert.equal(b.stage.cursors.length, drawn, 'the console has no name on stream');
});

test('!keys points at the keyboard; there is no !help (the How to play card shows every command)', async () => {
  const b = await makeBot();
  assert.notEqual(b.say('a', '!help')[0].state, State.OK);
  b.say('a', '!keys');
  assert.deepEqual(b.stage.hints.at(-1), [null, 'key names are on the keyboard']);
});

test('blocked words are not typed or shown, across keys and messages; the third strike is a time-out', async () => {
  const b = await makeBot();
  const [first] = b.say('UCs', '!t 1d.i0t', 'spamton');
  assert.deepEqual([first.raw, first.detail], ['!t ····', 'blocked word, not typed (1 of 3)']);
  assert.equal(JSON.stringify(first).includes('1d'), false, 'the text never reaches the stage');

  b.clock.t += 7000;
  b.say('UCs', '!k i !k d');
  await drain(b);
  b.clock.t += 7000;
  b.say('UCs', '!k i !k o');
  await drain(b);
  b.clock.t += 7000;
  assert.equal(b.say('UCs', '!k t')[0].detail, 'blocked word, not typed (2 of 3)');

  b.clock.t += 7000;
  assert.equal(b.say('UCs', '!s stuuupid')[0].detail, 'blocked word · timed out 10 min');
  assert.deepEqual(b.moderation.timeouts, [['UCs', 600]]);
  assert.ok(b.stage.notices.includes('spamton timed out · 10 min'));
  assert.deepEqual(b.say('UCs', '!k a'), [], 'timed out: ignored');
  assert.deepEqual(b.guests[1].calls.map((c) => c[1]), ['i', 'd', 'i', 'o'], 'the t never went out');
});

test('alone in chat, a big change needs no vote', () => {
  return makeBot().then((b) => {
    const [line] = b.say('UCa', '!reset');
    assert.deepEqual([line.state, line.detail], [State.OK, 'no vote needed']);
    assert.deepEqual(b.actions.changes, [{ kind: 'reset', vm: 1, os: 'vista' }]);
    assert.ok(b.stage.notices.includes('VM1 reset'));
  });
});

test('with others active a vote opens; repeating the command agrees quietly', async () => {
  const b = await makeBot();
  regulars(b, ['a', 'b', 'c', 'd', 'e']);
  b.gate.snapshotTaken(1, b.clock.t - MIN);
  const [line] = b.say('a', '!revert');
  assert.deepEqual([line.state, line.detail], [State.VOTE, 'vote #1 · needs 2']);
  assert.deepEqual(b.say('b', '!revert'), [], 'no chat line for agreeing');
  assert.equal(b.stage.votes.get(1).state, 'passed');
  assert.deepEqual(b.stage.votes.get(1).yes, ['a', 'b']);
  assert.equal(b.actions.changes[0].kind, 'revert');
  assert.ok(b.stage.notices.includes('VM1 back 1 min'));
  assert.equal(b.say('c', '!revert')[0].detail, 'just passed · try in a minute');
});

test('new accounts can neither start votes nor count in them', async () => {
  const b = await makeBot();
  regulars(b, ['a', 'b', 'c']);
  assert.equal(b.say('new', '!reset')[0].detail, 'new here · you can start votes in 5 min', 'and when');
  b.say('a', '!reset');
  b.say('new', '!yes 1');
  assert.deepEqual(b.stage.votes.get(1).yes, ['a']);
  b.say('b', '!yes 1');
  b.say('c', '!reset');
  assert.equal(b.stage.votes.get(1).state, 'passed');
});

test("the owner's !yes counts like anyone's (a viewer's vote needing 2 passes with it)", async () => {
  const b = await makeBot();
  const tw = { platform: 'twitch' };
  b.say('arex', '!keys', 'arex786', tw);
  b.clock.t += 20 * MIN;
  b.say('own', '!keys', 'moss_byte', { ...tw, isOwner: true });
  b.say('arex', '!keys', 'arex786', tw);
  b.clock.t += 7000;
  assert.equal(b.say('arex', '!reboot', 'arex786', tw)[0].detail, 'vote #1 · needs 2');
  assert.deepEqual(b.say('own', '!yes 1', 'moss_byte', { ...tw, isOwner: true }), [], 'quiet, as for anyone');
  assert.equal(b.stage.votes.get(1).state, 'passed');
  assert.deepEqual(b.actions.changes.map((c) => c.kind), ['reboot']);
});

test("reverting someone else's big change within the undo time costs them abuse points; their own, or later, doesn't", async () => {
  const b = await makeBot();
  const tw = { platform: 'twitch' };
  for (const [id, name] of [['arex', 'arex786'], ['ann', 'ann']]) b.say(id, '!keys', name, tw);
  b.clock.t += 20 * MIN;
  const arex = () => b.gate.people.get('twitch:arex');
  const points = () => b.gate.abuse.score(arex(), b.clock.now());
  b.gate.snapshotTaken(1, b.clock.t - MIN);
  b.say('ann', '!keys', 'ann', tw);
  b.say('arex', '!reboot', 'arex786', tw);
  b.say('ann', '!reboot', 'ann', tw);
  assert.deepEqual(b.actions.changes.map((c) => c.kind), ['reboot']);
  const afterReboot = points();
  b.clock.t += 2 * MIN;
  b.say('ann', '!revert', 'ann', tw);
  b.say('arex', '!revert', 'arex786', tw);
  assert.deepEqual(b.actions.changes.map((c) => c.kind), ['reboot', 'revert']);
  assert.ok(points() >= afterReboot + 2.5, `others undid arex's reboot: ${afterReboot} -> ${points()}`);

  const before = points();
  b.clock.t += 2 * MIN;
  b.gate.snapshotTaken(1, b.clock.t - MIN);
  b.say('arex', '!revert', 'arex786', tw);
  b.say('ann', '!revert', 'ann', tw);
  assert.equal(b.actions.changes.at(-1).kind, 'revert');
  assert.ok(points() <= before + 1.5, 'no undone-by-others points for arex');
});

test('two votes at most; a third is told to wait', async () => {
  const b = await makeBot();
  regulars(b, ['a', 'b', 'c', 'd', 'e']);
  assert.equal(b.say('a', '!reset')[0].state, State.VOTE);
  assert.equal(b.say('b', '!reboot')[0].state, State.VOTE);
  assert.equal(b.stage.votes.get(2).slim, true);
  assert.equal(b.say('c', '!os xp')[0].detail, 'two votes are running, try again when one ends');
  b.clock.t += 60_000;
  b.gate.tick();
  assert.equal(b.stage.votes.get(1).state, 'failed');
});

test('reports match stream names however they are typed; alone, the mods are told', async () => {
  const b = await makeBot();
  b.say('UCs', '!keys', 'Spämtön 🙂');
  b.clock.t += 11 * MIN;
  const [solo] = b.say('r', '!report @SPAMTON🙂');
  assert.deepEqual([solo.state, solo.detail], [State.OK, 'mods told']);
  assert.deepEqual(b.moderation.reports, [{ reporter: 'r', target: 'spamton' }]);

  regulars(b, ['r', 'a', 'b', 'c', 'UCs']);
  assert.equal(b.say('UCs', '!report spamton')[0].detail, "can't report yourself");
  assert.equal(b.say('a', '!report nobody')[0].detail, 'no one called nobody');
  const [vote] = b.say('a', '!report spam');
  assert.match(vote.detail, /^vote #\d+ · needs 3$/);
  b.say('b', '!report Ѕpamton');
  b.say('c', '!report spamton');
  assert.deepEqual(b.moderation.timeouts, [['UCs', 600]]);
  assert.ok(b.stage.notices.includes('spamton timed out · 10 min'));
});

test('!close 2 closes VM2: alone at once, else by vote; its queue goes and everyone on it is back on VM1', async () => {
  const b = await makeBot();
  const say = (id, text, extra) => b.say(id, text, id, extra)[0];
  assert.equal(say('ann', '!close').detail, 'it names the VM, like !close 2');
  assert.equal(say('ann', '!close 1').detail, 'VM1 closes only while VM2 is open');
  assert.equal(say('ann', '!close 2').detail, "VM2 isn't open");
  b.clock.t += 7000;
  say('ann', '!join 2');
  say('ann', '!k a');
  const waiting = say('ann', '!k b');
  assert.equal(say('ann', '!close').detail, 'it names the VM, like !close 2', 'on VM2 too: a bare !close does nothing');
  assert.equal(b.gate.machines.isOpen(2), true);
  const line = say('ann', '!close 2');
  assert.deepEqual([line.state, line.detail, line.vm], [State.OK, 'no vote needed', 2]);
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'close', vm: 2 });
  assert.ok(b.stage.notices.includes('VM2 closed'));
  assert.equal(b.gate.machines.isOpen(2), false);
  assert.equal(b.gate.people.get('youtube:ann').vm, 1, 'back on VM1');
  assert.deepEqual([waiting.state, waiting.detail], [State.FAILED, 'VM2 closed']);
  assert.equal(b.gate.arbiters.get(2).queue.size, 0);

  b.gate.seed({ slots: { 1: 'vista', 2: 'xp' } });
  assert.equal(b.gate.machines.osOf(2), 'xp');

  b.clock.t += 7000;
  regulars(b, ['ann', 'bob', 'cy']);
  for (const id of ['bob', 'cy']) say(id, '!join 2');
  const vote = say('bob', '!close 2');
  assert.deepEqual([vote.state, vote.detail], [State.VOTE, 'vote #1 · needs 3']);
  assert.equal(b.stage.votes.get(1).question, 'Close VM2?');
  assert.deepEqual(b.say('ann', '!close 2'), [], 'from VM1 too: it agrees');
  b.say('cy', '!yes 1');
  assert.equal(b.stage.votes.get(1).state, 'passed');
  assert.equal(b.gate.machines.isOpen(2), false);
  assert.deepEqual(['bob', 'cy'].map((id) => b.gate.people.get(`youtube:${id}`).vm), [1, 1]);
  b.clock.t += 7000;
  say('bob', '!join 2');
  assert.equal(say('bob', '!close 2').detail, 'just passed · try in a minute');

  b.gate.hostTake(2);
  assert.equal(say('cy', '!close 2').detail, 'host has VM2');
  assert.equal(b.gate.hostRun(1, '!close 2')[0].state, State.OK);
  assert.equal(b.gate.machines.isOpen(2), false);
  b.gate.hostRelease(2);
  say('own', '!join 2', { isOwner: true });
  assert.equal(say('own', '!close 2', { isOwner: true }).state, State.OK);
  assert.deepEqual(b.actions.changes.filter((c) => c.kind === 'close').length, 4);
});

test('!join 2 opens a closed VM2 and joins it, with the system VM2 ran last, else the first VM1 isn\'t running; !spawn is gone', async () => {
  const b = await makeBot();
  const say = (text) => b.say('solo', text)[0];
  assert.equal(say('!os vista').detail, 'already Vista');
  const spawn = say('!spawn xp');
  assert.deepEqual([spawn.state, spawn.detail], [State.FAILED, 'now !join 2'], 'it only points at !join 2');
  assert.equal(b.gate.machines.isOpen(2), false);
  const join = say('!join 2');
  assert.deepEqual([join.state, join.detail, join.vm], [State.OK, 'now on VM2', 2]);
  assert.deepEqual(b.actions.changes, [{ kind: 'spawn', vm: 2, os: 'xp' }], 'no vote, as !spawn had none');
  assert.ok(b.stage.notices.includes('VM2 → XP'));
  assert.equal(b.gate.people.get('youtube:solo').vm, 2);
  b.clock.t += 7000;
  assert.equal(say('!os vista').detail, 'Vista is on VM1');
  assert.equal(say('!os android').detail, 'no vote needed');
  assert.equal(b.gate.machines.osOf(2), 'android');
  assert.ok(b.stage.notices.includes('VM2 → Android'));
  b.clock.t += 7000;
  say('!join 1');
  assert.equal(say('!join 2').detail, 'now on VM2', 'open: it only joins');
  assert.equal(b.actions.changes.filter((c) => c.kind === 'spawn').length, 1);

  say('!close 2');
  b.clock.t += 7000;
  assert.equal(b.say('bob', '!join 2')[0].detail, 'now on VM2');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'spawn', vm: 2, os: 'android' });
  say('!close 2');
  b.clock.t += 2 * MIN;
  b.gate.seed({ slots: { 1: 'android', 2: null } });
  b.clock.t += 7000;
  say('!join 2');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'spawn', vm: 2, os: 'vista' });
});

test('a core restart says every snapshot it has: a machine it has none of has none in the bot either', async () => {
  const b = await makeBot();
  b.gate.seed({ machinesPerVm: true, rolling: [{ os: 'minecraft', at: 5 }, { os: 'vista', at: 7 }] });
  b.gate.seed({ rolling: [{ os: 'vista', at: 9 }] });
  assert.deepEqual(b.gate.rolling.newest(), [{ os: 'vista', at: 9 }]);
});

test("!join 2 after a core restart: VM2's newest snapshot says what it ran; with no images the hint says so", async () => {
  const b = await makeBot();
  const say = (text) => b.say('solo', text)[0];
  b.gate.seed({ machinesPerVm: true, slots: { 1: 'vista', 2: null }, rolling: [{ os: 'android@vm2', at: 5 }, { os: 'win10@vm2', at: 9 }, { os: 'xp', at: 20 }] });
  say('!join 2');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'spawn', vm: 2, os: 'win10' }, 'newest on VM2, not on VM1');

  const c = await makeBot();
  c.gate.seed({ systems: ['android'], slots: { 1: 'android', 2: null } });
  const line = c.say('solo', '!join 2')[0];
  assert.deepEqual([line.state, line.detail], [State.FAILED, 'Android is on VM1']);
  assert.equal(c.gate.machines.isOpen(2), false);
  assert.equal(c.gate.people.get('youtube:solo').vm, 1);
  c.gate.seed({ systems: ['android'], slots: { 1: 'android', 2: null }, machinesPerVm: true });
  assert.equal(c.say('solo', '!join 2')[0].detail, 'now on VM2', 'its own Android');
  assert.deepEqual(c.actions.changes.at(-1), { kind: 'spawn', vm: 2, os: 'android' });
});

test('bookmarks, and unrevert after a load', async () => {
  const b = await makeBot();
  const say = (text) => b.say('solo', text, 'solo', { isMod: true })[0];
  for (const name of ['castle', 'b', 'c', 'd', 'e']) say(`!save ${name}`);
  assert.equal(b.gate.bookmarks.get('castle', 'vista').os, 'vista');
  say('!bookmark f');
  assert.ok(b.stage.notices.includes('VM1 bookmarked · f · replaces castle'));
  assert.equal(say('!load castle').detail, 'no bookmark castle');
  assert.equal(say('!unrevert').detail, 'nothing to undo');

  say('!os 98');
  assert.equal(say('!load b').detail, 'no vote needed');
  assert.equal(b.gate.machines.osOf(1), 'vista');
  assert.equal(say('!unrevert').detail, 'no vote needed');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'unrevert', vm: 1, os: 'win98', at: 0, point: 'vm' });
  assert.equal(b.gate.machines.osOf(1), 'win98');
  assert.ok(b.stage.notices.includes('VM1 undone'));
  b.clock.t += 11 * MIN;
  assert.equal(say('!unrevert').detail, 'nothing to undo', 'undo points last 10 minutes');
});

test('a reset can be undone until the next reset of that system', async () => {
  const b = await makeBot();
  const say = (text) => b.say('solo', text)[0];
  b.clock.t = 100 * MIN;
  say('!reset');
  const resetAt = b.clock.t;
  b.clock.t += 60 * MIN;
  assert.equal(say('!unrevert').detail, 'no vote needed', 'no 10-minute limit after a reset');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'unrevert', vm: 1, os: 'vista', at: resetAt, point: 'system' });
  b.clock.t += 11 * MIN;
  say('!unrevert');
  assert.equal(b.actions.changes.at(-1).point, 'system', "the undo's own undo point has expired: the reset's is still there");
  b.gate.snapshotTaken(1, b.clock.t, 'vista');
  b.clock.t += 1 * MIN;
  say('!revert 1');
  say('!unrevert');
  assert.equal(b.actions.changes.at(-1).point, 'vm', 'a fresh undo point comes first');
  b.clock.t += 1 * MIN;
  say('!reset');
  const second = b.clock.t;
  b.clock.t += 30 * MIN;
  say('!unrevert');
  assert.equal(b.actions.changes.at(-1).at, second, 'the next reset replaces it');
});

test('only systems core has an image for are offered', async () => {
  const b = await makeBot();
  const say = (text) => b.say('solo', text)[0];
  b.gate.seed({ systems: ['templeos', 'android'], slots: { 1: 'templeos', 2: null } });
  assert.equal(say('!os 10').detail, "Windows 10 isn't here yet");
  assert.equal(say('!join 2').detail, 'now on VM2', 'with the one VM1 isn\'t running');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'spawn', vm: 2, os: 'android' });
  b.clock.t += 7000;
  assert.equal(say('!os linux').detail, 'pick temple or android', 'the hint names only those');
  b.gate.seed({ systems: ['templeos', 'android', 'win10'] });
  assert.equal(say('!os 10').detail, 'no vote needed', 'a new image is offered at once');
  assert.equal(b.gate.hostRun(1, '!os linux')[0].detail, 'pick 10, temple or android');
});

test('!revert base is a reset: the same vote, and the same undo point', async () => {
  const b = await makeBot();
  regulars(b, ['a', 'b', 'c']);
  assert.equal(b.say('a', '!reset')[0].state, 'vote');
  assert.deepEqual(b.say('b', '!revert base'), [], 'it agrees with the reset vote, quietly');
  assert.deepEqual(b.stage.votes.get(1).yes, ['a', 'b']);
  b.say('c', '!revert base');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'reset', vm: 1, os: 'vista' });
  assert.ok(b.stage.notices.includes('VM1 reset'));
  assert.equal(b.gate.undo.get(1).point, 'system', 'kept until the next reset');
});

test('bookmarks are kept per system, and a load looks on your system first', async () => {
  const b = await makeBot();
  const say = (text) => b.say('solo', text, 'solo', { isMod: true })[0];
  for (const n of ['home', 'a', 'b', 'c', 'd']) say(`!save ${n}`);
  say('!os xp');
  say('!save home');
  assert.deepEqual(b.gate.bookmarks.list('vista').map((m) => m.name), ['home', 'a', 'b', 'c', 'd']);
  assert.deepEqual(b.gate.bookmarks.list('xp').map((m) => m.name), ['home']);
  say('!load home');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'load', vm: 1, name: 'home', os: 'xp', machine: 'xp' });
  say('!load a');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'load', vm: 1, name: 'a', os: 'vista', machine: 'vista' }, "another system's: a switch and a load");
  assert.equal(b.gate.machines.osOf(1), 'vista');
  say('!save e');
  assert.ok(b.stage.notices.includes('VM1 bookmarked · e · replaces home'), "a sixth replaces that system's oldest");
  assert.ok(b.gate.bookmarks.get('home', 'xp'), "xp's home stays");
  assert.equal(say('!save a_very_long_name').detail, 'name too long · 12 at most');
});

test('bookmark spam: one save each per 10 min, and replacing one takes a real vote of 2, even alone; mods and the owner are exempt', async () => {
  const b = await makeBot();
  b.say('bob', '!keys');
  b.clock.t += 20 * MIN;
  const save = (text) => b.say('ann', text)[0];
  assert.equal(save('!save home').detail, 'no vote needed', 'a new bookmark, alone');
  assert.equal(save('!save attic').detail, 'one save per 10 min · try in 10 min');
  b.clock.t += 9.5 * MIN;
  assert.equal(save('!bookmark attic').detail, 'one save per 10 min · try in 1 min');
  b.clock.t += 0.5 * MIN;

  const [vote] = b.say('ann', '!save home');
  assert.deepEqual([vote.state, vote.detail], [State.VOTE, 'vote #1 · needs 2'], 'same name: it replaces, so a vote even alone');
  b.clock.t += 61_000;
  b.gate.tick();
  assert.equal(b.stage.votes.get(1).state, 'failed', 'nobody else agreed');
  assert.equal(b.actions.changes.length, 1);
  assert.match(save('!save home').detail, /^one save per 10 min/, 'the failed vote counted as her save');

  b.clock.t += 10 * MIN;
  assert.equal(b.say('new', '!save x')[0].detail, 'no vote needed', 'a free slot: new accounts may fill it, once');
  assert.equal(b.say('new', '!save y')[0].detail, 'one save per 10 min · try in 10 min');
  b.clock.t += 1 * MIN;
  assert.equal(save('!save home').detail, 'vote #2 · needs 2');
  assert.deepEqual(b.say('bob', '!save home'), [], 'repeating it agrees, quietly, and is no save of his own');
  assert.equal(b.stage.votes.get(2).state, 'passed');
  assert.ok(b.stage.notices.includes('VM1 bookmarked · home'));

  b.clock.t += 11 * MIN;
  const mod = (text) => b.say('m', text, 'Mod', { isMod: true, platform: 'twitch' })[0];
  for (const n of ['c', 'd', 'e']) assert.equal(mod(`!save ${n}`).detail, 'no vote needed', 'mods: no limit on saves');
  assert.equal(mod('!save f').detail, 'no vote needed', 'and alone they replace one with no vote');
  assert.ok(b.stage.notices.includes('VM1 bookmarked · f · replaces x'));
  for (const n of ['g', 'h']) assert.equal(b.say('own', `!save ${n}`, 'Owner', { isOwner: true })[0].state, State.OK, 'the owner: no vote, no limit');
  assert.equal(b.gate.bookmarks.list('vista').map((m) => m.name).join(' '), 'd e f g h');
});

test('an older core: one machine per system, so the same system never runs on both VMs', async () => {
  const b = await makeBot();
  const say = (text) => b.say('solo', text, 'solo', { isMod: true })[0];
  assert.equal(say('!join 2').detail, 'now on VM2');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'spawn', vm: 2, os: 'xp' }, 'not Vista: VM1 runs it');
  assert.equal(say('!os vista').detail, 'Vista is on VM1');
  say('!save attic');
  assert.deepEqual(b.gate.bookmarks.list().map((m) => [m.name, m.os]), [['attic', 'xp']], 'kept by system: its key');
  b.gate.snapshotTaken(2, b.clock.t, 'xp');
  assert.deepEqual(b.gate.rolling.times('xp'), [b.clock.t]);
  assert.equal(b.gate.machines.perVm, false);
});

test('each VM has its own machine of every system, once core says so: snapshots, bookmarks and undo points by machine', async () => {
  const b = await makeBot();
  const say = (text) => b.say('solo', text, 'solo', { isMod: true })[0];
  b.gate.seed({ machinesPerVm: true, slots: { 1: 'vista', 2: null } });
  say('!join 2');
  assert.equal(say('!os vista').detail, 'no vote needed', 'Vista on VM2 too, its own');
  say('!join 1');
  b.clock.t = 100 * MIN;
  b.gate.snapshotTaken(1, b.clock.t - 2 * MIN, 'vista');
  b.gate.snapshotTaken(2, b.clock.t - 5 * MIN, 'vista@vm2');
  assert.deepEqual([b.gate.rolling.times('vista'), b.gate.rolling.times('vista@vm2')], [[98 * MIN], [95 * MIN]]);
  say('!save home');
  say('!join 2');
  assert.equal(say('!revert 5').detail, 'no vote needed', "VM2's own snapshot");
  assert.equal(b.actions.changes.at(-1).at, 95 * MIN);
  assert.deepEqual(b.gate.undo.get(2), { at: 100 * MIN, os: 'vista@vm2', point: 'vm' });
  assert.equal(say('!load home').detail, 'no bookmark home', "VM1's bookmarks are VM1's");
  say('!save home');
  assert.deepEqual(b.gate.bookmarks.list().map((m) => [m.name, m.os]), [['home', 'vista'], ['home', 'vista@vm2']]);
  for (const n of ['a', 'b', 'c', 'd']) say(`!save ${n}`);
  say('!save e');
  assert.ok(b.stage.notices.includes('VM2 bookmarked · e · replaces home'), '5 per machine');
  assert.ok(b.gate.bookmarks.get('home', 'vista'), "VM1's home stays");

  say('!os 10');
  say('!save desk');
  assert.equal(say('!load a').detail, 'no vote needed', "another system's bookmark on this VM's own machine: a switch and a load");
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'load', vm: 2, name: 'a', os: 'vista', machine: 'vista@vm2' });
  assert.equal(b.gate.machines.osOf(2), 'vista');
  assert.equal(say('!unrevert').detail, 'no vote needed');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'unrevert', vm: 2, os: 'win10', at: b.clock.t, point: 'vm' }, 'the real system, to switch back');
  assert.equal(b.gate.machines.osOf(2), 'win10');

  say('!reset');
  assert.deepEqual(b.gate.undo.get(2), { at: b.clock.t, os: 'win10@vm2', point: 'system' });
  assert.equal(b.gate.systemUndo.get('win10@vm2').reset, b.clock.t);
  b.gate.systemPointKept('vista@vm2', 7);
  assert.equal(b.gate.systemUndo.get('vista@vm2').hib, 7);
  assert.equal(say('!os vista').detail, 'no vote needed', 'VM1 runs Vista: VM2 switches to its own');
});

test("a core's machine keys tell the bot each VM has its own, when core doesn't say so", async () => {
  const b = await makeBot();
  b.gate.seed({ rolling: [{ os: 'vista', at: 1 }] });
  assert.equal(b.gate.machines.perVm, false);
  b.gate.snapshotTaken(2, 5, 'templeos@vm2');
  assert.equal(b.gate.machines.perVm, true);
  const c = await makeBot();
  c.gate.seed({ bookmarks: [{ name: 'x', os: 'templeos@vm2', vm: 2, at: 1 }] });
  assert.equal(c.gate.machines.perVm, true);
});

test("a hibernation kept before a load is that system's undo point for 10 minutes, and never replaces a reset's", async () => {
  const b = await makeBot();
  const say = (text) => b.say('solo', text)[0];
  b.clock.t = 100 * MIN;
  say('!os 98');
  say('!reset');
  const resetAt = b.clock.t;
  b.clock.t += 9 * MIN;
  b.gate.snapshotTaken(1, b.clock.t, 'win98');
  b.clock.t += 1 * MIN;
  say('!revert 1');
  b.clock.t += 11 * MIN;
  b.gate.systemPointKept('win98', b.clock.t);
  const hibAt = b.clock.t;
  b.clock.t += 1 * MIN;
  say('!unrevert');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'unrevert', vm: 1, os: 'win98', at: hibAt, point: 'system' }, 'the newest of the two');
  b.clock.t += 11 * MIN;
  say('!unrevert');
  assert.equal(b.actions.changes.at(-1).at, resetAt, "the hibernation's has expired; the reset's is still there");
  b.gate.systemPointForgotten('win98', resetAt);
  b.clock.t += 11 * MIN;
  assert.equal(say('!unrevert').detail, 'nothing to undo');
});

test("an older state's single system point is read as a reset's", async () => {
  const { upgradeState } = await import('../state.js');
  const s = upgradeState({ systemPoints: new Map([['xp', { at: 5 }]]) });
  assert.deepEqual([...s.systemUndo], [['xp', { reset: 5, hib: null }]]);
  assert.equal(s.systemPoints, undefined);
});

test("a hibernation kept before a load is that system's undo point", async () => {
  const b = await makeBot();
  const say = (text) => b.say('solo', text)[0];
  b.gate.systemPointKept('win98', 123);
  say('!os 98');
  assert.deepEqual(say('!unrevert').detail, 'no vote needed');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'unrevert', vm: 1, os: 'win98', at: 123, point: 'system' });
  b.gate.seed({ systemPoints: [], undo: [] });
  b.clock.t += 11 * MIN;
  assert.equal(say('!unrevert').detail, 'nothing to undo');
});

test('the host can take a VM; their commands skip votes and limits', async () => {
  const b = await makeBot();
  regulars(b, ['a', 'b', 'c']);
  b.say('a', '!k a');
  b.gate.hostTake(1);
  assert.deepEqual(b.stage.badges, [[1, true]]);
  assert.ok(b.stage.notices.includes('Host has VM1'));
  assert.equal(b.say('b', '!k b')[0].detail, 'host has VM1');
  assert.equal(b.say('b', '!reset')[0].detail, 'host has VM1');

  const hostLines = b.gate.hostRun(1, '!k 1 !k 2 !k 3 !k 4 !reset');
  assert.equal(hostLines.length, 5);
  assert.deepEqual(b.actions.changes, [{ kind: 'reset', vm: 1, os: 'vista' }], 'no vote');
  await drain(b);
  assert.deepEqual(b.guests[1].calls.map((c) => c[1]), ['1', '2', '3', '4'], "chat's waiting input was dropped");

  b.gate.hostRelease(1);
  assert.ok(b.stage.notices.includes('VM1 back to chat'));
  assert.equal(b.say('b', '!k b')[0].state, State.WAITING);

  b.gate.hostPauseChat(true);
  assert.deepEqual(b.say('c', '!k c'), []);
  b.gate.hostPauseChat(false);
  assert.equal(b.gate.hostTimeOut('c'), true);
  assert.deepEqual(b.moderation.timeouts, [['c', 600]]);
});

const gesture = (b, id, kind, sx, sy, ex, ey) => b.gate.streamGesture({
  platform: 'twitch', channelId: id, kind, x: sx / 2560, y: sy / 1440, ...(ex === undefined ? {} : { x2: ex / 2560, y2: ey / 1440 }),
  mods: { shift: false, ctrl: false, alt: false }, mobile: false, latencyMs: 6000, ts: b.clock.now(),
});

test("a click on the stream video is a plain viewer's click on the VM under it, under their name", async () => {
  const b = await makeBot();
  const tw = { platform: 'twitch' };
  const click = (id, sx, sy, kind = 'click') => gesture(b, id, kind, sx, sy);
  assert.equal(click('404', 960, 720), null, 'never seen in chat: dropped');
  b.say('111', '!keys', 'Ann', tw);
  const line = click('111', 960, 720);
  assert.deepEqual([line.who, line.vm, line.raw, line.state, line.command.verb, line.command.via], ['ann', 1, '!c 512 384', State.WAITING, 'click', 'stream']);
  await drain(b);
  assert.deepEqual(b.guests[1].calls.at(-1), ['click', 512, 384, 'left', 1]);
  assert.equal(line.state, State.OK);
  assert.equal(click('111', 0, 0, 'rclick').raw, '!rc 0 0');
  await drain(b);
  assert.equal(click('111', 960, 720, 'dclick').raw, '!dc 512 384');
  await drain(b);
  assert.deepEqual(b.guests[1].calls.slice(-2), [['click', 0, 0, 'right', 1], ['click', 512, 384, 'left', 2]]);
  b.clock.t += 7000;
  assert.equal(click('111', 960, 720, 'release'), null, 'not a gesture');
  assert.equal(click('111', 2000, 300), null, 'the rail');
  assert.equal(click('111', 1930, 1400), null, 'the column, bottom');

  b.say('999', '!keys', 'Owner', { ...tw, isOwner: true });
  const own = click('999', 100, 100);
  const item = b.gate.arbiters.get(1).queue.items().find((it) => it.line === own);
  assert.deepEqual([item.privileged, item.host], [false, false], "the owner's id carries no privileges");
  b.gate.hostTake(1);
  assert.deepEqual([own.state, own.detail], [State.FAILED, 'host has VM1'], 'so it goes when the host takes the VM');
  b.clock.t += 7000;
  assert.equal(click('999', 100, 100), null, 'and is dropped while the host has it');
  b.gate.hostRelease(1);
  b.gate.hostPauseChat(true);
  assert.equal(click('999', 100, 100), null, 'chat paused: dropped, owner or not');
  b.gate.hostPauseChat(false);
  b.gate.hostTimeOut('ann');
  assert.equal(click('111', 100, 100), null, 'timed out: dropped');
});

test("the host console's plain click is the owner's, like theirs on the video; before they chatted, one for the console", async () => {
  const b = await makeBot();
  const g = (kind) => b.gate.hostGesture({ kind, x: 960 / 2560, y: 720 / 1440, name: 'moss_byte' });
  const first = g('click');
  assert.deepEqual([first.vm, first.state === State.FAILED], [1, false], 'a click on VM1, queued like anyone\'s');
  const console_ = b.gate.people.get('host:owner');
  assert.deepEqual([console_.name, console_.isOwner], ['moss_byte', true], 'under the channel name');
  b.clock.t += 7000;
  b.say('own', '!keys', 'moss_byte', { platform: 'twitch', isOwner: true });
  b.clock.t += 7000;
  assert.equal(g('click').vm, 1);
  assert.ok(b.gate.people.get('twitch:own').lastAccepted >= b.clock.now() - 1, "the owner's own chat person now");
  b.stage.view?.({ brb: true });
  b.clock.t += 7000;
  assert.equal(gesture(b, 'own', 'click', 960, 720), null, 'on the video: nothing under the card');
  assert.equal(g('click').vm, 1, 'from the console: it goes through');
});

test('a click on the stream video joins the VM under it, so a bare !t next goes there; a hover does not', async () => {
  const b = await makeBot();
  const tw = { platform: 'twitch' };
  b.say('111', '!join 2', 'Ann', tw);
  b.clock.t += 7000;
  b.say('111', '!join 1', 'Ann', tw);
  const ann = b.gate.people.get('twitch:111');
  assert.equal(ann.vm, 1);
  b.clock.t += 7000;
  gesture(b, '111', 'hover', 1920, 480);
  assert.equal(ann.vm, 1, 'a hover over VM2 leaves them where they were');
  const click = gesture(b, '111', 'click', 1920, 480);
  assert.equal(click.vm, 2);
  assert.equal(ann.vm, 2, 'the click joined them to VM2');
  b.clock.t += 7000;
  assert.equal(b.say('111', '!t hi', 'Ann', tw)[0].vm, 2, 'and their next !t types there');
  b.clock.t += 7000;
  gesture(b, '111', 'click', 640, 480);
  assert.equal(ann.vm, 1, 'a click back on VM1 joins VM1');
  gesture(b, '111', 'click', 2000, 1300);
  assert.equal(ann.vm, 1, 'off the pictures: no change');
});

test('a drag on the stream video needs both ends on one VM; a hover moves the named cursor', async () => {
  const b = await makeBot();
  b.say('111', '!keys', 'Ann', { platform: 'twitch' });
  const drag = gesture(b, '111', 'drag', 960, 720, 1200, 960);
  assert.deepEqual([drag.who, drag.raw, drag.command.via], ['ann', '!d 512 384 640 512', 'stream']);
  await drain(b);
  assert.deepEqual(b.guests[1].calls.at(-1), ['drag', 512, 384, 640, 512]);
  assert.equal(gesture(b, '111', 'drag', 960, 720, 2000, 660), null, 'it ends on the rail');
  assert.equal(gesture(b, '111', 'drag', 960, 720), null, 'no end');

  const lines = b.stage.lines.size;
  const stamps = b.gate.people.get('twitch:111').stamps.length;
  for (let i = 0; i < 10; i++) assert.equal(gesture(b, '111', 'hover', 960 + i, 720), null);
  assert.deepEqual(shownCursors(b), { '1:ann': { kind: 'point', x: 516, y: 384, hover: true } }, 'their cursor, with their name');
  assert.deepEqual([b.stage.lines.size, b.gate.people.get('twitch:111').stamps.length], [lines, stamps], 'no line, no rate limit');
  await b.gate.hoverSettled(1);
  assert.deepEqual(b.guests[1].calls.at(-1), ['mto', 516, 384], 'alone on VM1: the real pointer follows (see the test on that)');
  gesture(b, '111', 'hover', 2000, 300);
  assert.deepEqual(shownCursors(b), {}, 'off the pictures: gone, not left at the edge');
  assert.equal(gesture(b, '404', 'hover', 960, 720), null);
  assert.deepEqual(shownCursors(b), {}, 'never seen in chat: no cursor');
});

test('a hold on the stream video presses as long as the viewer did; a drag with its path follows the stroke', async () => {
  const b = await makeBot();
  b.say('111', '!keys', 'Ann', { platform: 'twitch' });
  const at = (sx, sy) => [sx / 2560, sy / 1440];
  const held = b.gate.streamGesture({ platform: 'twitch', channelId: '111', kind: 'hold', x: 960 / 2560, y: 720 / 1440, ms: 1234 });
  assert.deepEqual([held.who, held.raw, held.command.verb, held.command.ms, held.command.via], ['ann', 'held 512 384', 'mousehold', 1234, 'stream']);
  await drain(b);
  assert.deepEqual(b.guests[1].calls.slice(0, 2), [['mdown', 512, 384, 'left'], ['mup', 'left']]);
  assert.equal(held.state, State.OK);
  b.clock.t += 7000;
  assert.equal(b.gate.streamGesture({ platform: 'twitch', channelId: '111', kind: 'hold', x: 0.1, y: 0.1, ms: 60_000 }).command.ms, 10_000, "capped like !hold's");
  await drain(b);

  b.clock.t += 7000;
  const path = [at(960, 720), at(1090, 764), at(1700, 5), at(3000, 3000), at(1200, 960)];
  const drag = b.gate.streamGesture({ platform: 'twitch', channelId: '111', kind: 'drag', x: path[0][0], y: path[0][1], x2: path[4][0], y2: path[4][1], path, ms: 90_000 });
  assert.deepEqual([drag.raw, drag.command.ms], ['!d 512 384 640 512', 3000]);
  assert.deepEqual(drag.command.path, [[512, 384], [581, 407], [906, 2], [1023, 767], [640, 512]], 'the middle kept on the picture');
  const long = Array.from({ length: 60 }, (_, i) => at(960 + i, 720));
  b.clock.t += 7000;
  await drain(b);
  const many = b.gate.streamGesture({ platform: 'twitch', channelId: '111', kind: 'drag', x: long[0][0], y: long[0][1], x2: long[59][0], y2: long[59][1], path: long, ms: 10 });
  assert.deepEqual([many.command.path.length, many.command.ms], [24, 200]);
  assert.equal(b.gate.streamGesture({ platform: 'twitch', channelId: '111', kind: 'drag', x: 0.3, y: 0.4, x2: 0.99, y2: 0.4, path: [[0.3, 0.4], [0.99, 0.4]] }), null, 'it ends off the picture');
});

test("while it is their turn a person's stream gestures queue up in order, up to 20; outside it the newest replaces", async () => {
  const b = await makeBot();
  const tw = { platform: 'twitch' };
  b.say('111', '!keys', 'Ann', tw);
  b.say('222', '!keys', 'Bob', tw);
  const tapAt = (id, x) => gesture(b, id, 'click', x, 720);
  tapAt('111', 100);
  await drain(b);
  const lines = [];
  for (let i = 0; i < 3; i++) {
    b.clock.t += 7000;
    lines.push(tapAt('111', 200 + 100 * i));
  }
  assert.deepEqual(b.gate.arbiters.get(1).queue.items().map((it) => it.cmd.raw), lines.map((l) => l.raw), 'all three wait, in order');
  const first = tapAt('222', 500);
  const second = tapAt('222', 600);
  assert.deepEqual([first.state, first.detail], [State.FAILED, 'replaced by a newer one'], "bob's turn it isn't");
  await drain(b);
  const xOf = (l) => Number(l.raw.split(' ')[1]);
  assert.deepEqual(b.guests[1].calls.slice(1).map((c) => c[1]), [xOf(second), ...lines.map(xOf)], "ann's turn began 21 s ago: bob first, then hers in order");

  b.clock.t += 7000;
  tapAt('222', 650);
  await drain(b);
  for (let i = 0; i < 20; i++) {
    b.clock.t += 7000;
    assert.ok(tapAt('222', 700 + i), `gesture ${i + 1}`);
  }
  b.clock.t += 7000;
  assert.equal(tapAt('222', 800), null, 'the 21st waits for nothing: dropped');
  assert.equal(b.gate.arbiters.get(1).queue.size, 20);
});

test("a person's stream gestures in their own turn skip the chat rate limit, so drawing works; outside it they count", async () => {
  const b = await makeBot();
  const tw = { platform: 'twitch' };
  b.say('111', '!keys', 'Ann', tw);
  b.say('222', '!keys', 'Bob', tw);
  const tapAt = (id, x) => gesture(b, id, 'click', x, 720);
  tapAt('111', 100);
  await drain(b);
  const start = b.clock.t;
  for (let i = 0; i < 12; i++) assert.equal(tapAt('111', 200 + 10 * i).state, State.WAITING, `stroke ${i + 1}, all at once`);
  assert.equal(b.clock.t, start);
  assert.equal(b.gate.arbiters.get(1).queue.size, 12);
  assert.equal(b.say('111', '!k a', 'Ann', tw)[0].state, State.WAITING, 'her gestures used none of her 3 per 6 s');
  assert.equal(b.say('111', '!k b', 'Ann', tw)[0].state, State.WAITING);
  assert.equal(b.say('111', '!k c', 'Ann', tw)[0].detail, 'slow down · 3 per 6 s', 'her chat commands count as ever');
  assert.equal(tapAt('111', 400).state, State.WAITING, 'while her gestures still go');

  for (const x of [500, 510, 520]) assert.equal(tapAt('222', x).state, State.WAITING);
  assert.equal(tapAt('222', 530).detail, 'slow down · 3 per 6 s');
  b.clock.t = start + 10000;
  assert.equal(b.gate.arbiters.get(1).hasTurn('twitch:111', b.clock.t), false);
  for (const x of [600, 610, 620]) assert.ok(tapAt('111', x));
  assert.equal(tapAt('111', 630).detail, 'slow down · 3 per 6 s');
});

test("a hover moves the VM's real pointer only when no one else did anything there for 20 s; the click cursor stays", async () => {
  const b = await makeBot();
  const tw = { platform: 'twitch' };
  const moves = () => b.guests[1].calls.filter((c) => c[0] === 'mto');
  const hover = async (id, sx) => {
    gesture(b, id, 'hover', sx, 720);
    await b.gate.hoverSettled(1);
  };
  b.say('111', '!aim C7', 'Ann', tw);
  b.say('222', '!keys', 'Bob', tw);
  await hover('222', 960);
  assert.deepEqual(shownCursors(b)['1:bob'], { kind: 'point', x: 512, y: 384, hover: true }, 'the stage cursor as ever');
  assert.deepEqual(moves(), [], "ann's !aim a moment ago: the real pointer stays");

  b.clock.t += 21_000;
  await hover('222', 960);
  assert.deepEqual(moves(), [['mto', 512, 384]], 'nobody else for 20 s: it follows');
  await hover('222', 1144);
  const x = shownCursors(b)['1:bob'].x;
  assert.deepEqual(moves().slice(1), [1, 2, 3].map((i) => ['mto', Math.round(512 + ((x - 512) * i) / 3), 384]), 'smoothly: a step per 40 px');
  assert.deepEqual([b.gate.cursors.get('1:twitch:111'), b.gate.cursors.get('1:twitch:222')], [{ kind: 'square', col: 2, row: 6, sub: 0 }, undefined],
    "a bare !c still clicks where they aimed or pressed");

  await hover('111', 900);
  await hover('222', 1100);
  assert.equal(moves().length, 4);
  b.clock.t += 21_000;
  await hover('222', 1100);
  assert.equal(moves().length, 5, 'ann quiet for 20 s: bob again');

  gesture(b, '222', 'hover', 1400, 660);
  b.say('111', '!k a', 'Ann', tw);
  await b.gate.hoverSettled(1);
  assert.equal(moves().length, 6, 'one step, then ann typed');
  await drain(b);
  b.clock.t += 19_000;
  await hover('222', 1100);
  assert.equal(moves().length, 6, "ann's key ran under 20 s ago");
  b.clock.t += 2000;
  await hover('222', 1100);
  assert.ok(moves().length > 6);

  const n = moves().length;
  b.gate.hostRun(1, '!aim A1');
  b.clock.t += 5000;
  await hover('222', 900);
  assert.equal(moves().length, n, 'the host aimed 5 s ago');
  b.clock.t += 21_000;
  b.gate.hostTake(1);
  await hover('222', 900);
  b.gate.hostRelease(1);
  b.guests[1].moveTo = undefined;
  await hover('222', 950);
  assert.equal(moves().length, n);
});

function shownCursors(b) {
  const shown = {};
  for (const [who, vm, target] of b.stage.cursors) {
    if (target) shown[`${vm}:${who}`] = target;
    else delete shown[`${vm}:${who}`];
  }
  return shown;
}

test("a person's stream hover shows on one VM only; the bot's own cursor stays", async () => {
  const b = await makeBot();
  b.gate.seed({ slots: { 1: 'vista', 2: 'xp' } });
  b.say('111', '!aim C7', 'Ann', { platform: 'twitch' });
  gesture(b, '111', 'hover', 640, 480);
  assert.deepEqual(shownCursors(b), { '1:ann': { kind: 'point', x: 512, y: 384, hover: true } });
  gesture(b, '111', 'hover', 1920, 480);
  assert.deepEqual(shownCursors(b), { '2:ann': { kind: 'point', x: 512, y: 384, hover: true } }, 'moved to VM2: gone from VM1');
  gesture(b, '111', 'hover', 1920, 1200);
  assert.deepEqual(shownCursors(b), {}, 'under the tiles: gone from both');
  assert.deepEqual(b.gate.cursors.get('1:twitch:111'), { kind: 'square', col: 2, row: 6, sub: 0 }, 'a bare !c still clicks where they aimed');
  b.say('222', '!keys', 'Bob', { platform: 'twitch' });
  gesture(b, '111', 'hover', 640, 480);
  gesture(b, '222', 'hover', 1920, 480);
  assert.deepEqual(Object.keys(shownCursors(b)).sort(), ['1:ann', '2:bob'], "one person's hover never moves another's");
});

test('one stream command waits per person, on the VM under it, which it joins; it follows the stage', async () => {
  const b = await makeBot();
  const tw = { platform: 'twitch' };
  const click = (id, sx, sy) => gesture(b, id, 'click', sx, sy);
  b.gate.seed({ slots: { 1: 'vista', 2: 'xp' } });
  b.guests[2].size = [1280, 720];
  b.clock.t += 7000;
  b.say('111', '!k a', 'Ann', tw);
  const first = gesture(b, '111', 'drag', 1920, 480, 1950, 500);
  assert.deepEqual([first.vm, first.raw], [2, '!d 640 360 670 380']);
  assert.equal(b.gate.people.get('twitch:111').vm, 2, 'now on VM2, where they dragged');
  const second = click('111', 640, 480);
  assert.deepEqual([second.vm, second.raw], [1, '!c 512 384']);
  assert.deepEqual([first.state, first.detail], [State.FAILED, 'replaced by a newer one']);
  assert.deepEqual(b.gate.arbiters.get(1).queue.items().map((it) => it.cmd.raw), ['!k a', '!c 512 384'], 'the chat command still waits');
  assert.equal(b.gate.arbiters.get(2).queue.size, 0);
  b.clock.t += 7000;
  assert.equal(click('111', 1920, 60), null, "the bar over VM2's 16:9 picture");
  assert.equal(gesture(b, '111', 'drag', 640, 480, 1920, 480), null, 'a drag from VM1 to VM2');

  b.stage.more = { layout: 2, layoutMode: 'auto', slots: { 1: 'vista', 2: 'xp' }, busy: { 1: null, 2: { label: 'Loading 1 min back' } } };
  b.clock.t += 7000;
  assert.equal(click('111', 1920, 480), null, 'VM2 is busy');
  b.stage.more = { layout: 2, slots: { 1: 'vista', 2: 'xp' }, busy: {} };
  b.stage.view({ cinema: true });
  b.clock.t += 7000;
  assert.equal(click('111', 1920, 240 + 480).raw, '!c 640 360', 'cinema: both tiles lower');
  b.stage.more = { layout: 1, layoutMode: 1, slots: { 1: 'vista', 2: 'xp' }, busy: {} };
  b.clock.t += 7000;
  assert.equal(click('111', 1280, 720).raw, '!c 512 384', 'cinema, one VM: 1920 x 1440 from x 320');
  assert.equal(click('111', 2400, 720), null, 'VM2 is not on the stage');
  b.stage.view({ brb: true });
  b.clock.t += 7000;
  assert.equal(click('111', 1280, 720), null, 'behind the "be right back" card');
  assert.equal(gesture(b, '111', 'hover', 1280, 720), null);
});

test('names stay unique across platforms, and reports and time-outs reach the right one', async () => {
  const b = await makeBot();
  const [yt] = b.say('UC1', '!keys', 'PixelGoose');
  const [tw] = b.say('12345', '!keys', 'pixelgoose', { platform: 'twitch' });
  assert.deepEqual([yt.who, tw.who], ['pixelgoose', 'pixelgoose2']);
  b.say('UC1', '!keys', 'renamed');
  assert.equal(b.gate.people.get('youtube:UC1').name, 'pixelgoose', 'stable for the whole stream');
  b.clock.t += 11 * MIN;
  b.say('r', '!report pixelgoose2');
  assert.deepEqual(b.moderation.who, [], 'alone: the mods are told, nobody is timed out');
  assert.equal(b.gate.hostTimeOut('pixelgoose2'), true);
  assert.deepEqual(b.moderation.who, [{ platform: 'twitch', channelId: '12345', name: 'pixelgoose2' }]);
});

test('a channel owner is the host; a moderator can pass or veto, and is never new', async () => {
  const b = await makeBot();
  regulars(b, ['a', 'b', 'c', 'd']);
  const owner = { isOwner: true };
  const mod = { isMod: true, platform: 'twitch' };

  const lines = b.say('own', '!k 1 !k 2 !k 3 !k 4 !reset', 'Owner', owner);
  assert.equal(lines.length, 5, 'no rate limit');
  assert.deepEqual(b.actions.changes, [{ kind: 'reset', vm: 1, os: 'vista' }], 'no vote');
  assert.equal(b.say('a', '!report owner')[0].detail, "can't report the host");

  b.gate.hostPauseChat(true);
  assert.equal(b.say('own', '!keys', 'Owner', owner).length, 1, 'the owner still gets through');
  assert.deepEqual(b.say('a', '!keys'), []);
  b.gate.hostPauseChat(false);

  b.say('a', '!reboot');
  assert.equal(b.say('b', '!pass 1')[0].detail, 'mods only');
  assert.equal(b.say('m', '!veto 1', 'Mod', mod)[0].state, State.OK, 'a mod seen for the first time is not new');
  assert.equal(b.stage.votes.get(1).state, 'vetoed');
  assert.equal(b.actions.changes.length, 1);
  b.say('b', '!os xp');
  assert.equal(b.say('m', '!pass 2', 'Mod', mod)[0].state, State.OK);
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'os', vm: 1, os: 'xp' });
  assert.equal(b.say('m', '!pass 9', 'Mod', mod)[0].detail, 'no vote #9');
});

test("a mod can't be reported, by chat or the owner; only the host console times one out", async () => {
  const b = await makeBot();
  regulars(b, ['a', 'b', 'c']);
  b.say('m', '!keys', 'Mod', { isMod: true, platform: 'twitch' });
  assert.equal(b.say('a', '!report mod')[0].detail, "can't report a mod");
  assert.equal(b.say('own', '!report mod', 'Owner', { isOwner: true })[0].detail, "can't report a mod");
  assert.equal(b.gate.hostRun(1, '!report mod')[0].detail, "can't report a mod");
  assert.deepEqual([b.stage.votes.size, b.moderation.reports, b.moderation.timeouts], [0, [], []], 'no vote, no report to the mods, no time-out');
  assert.equal(b.gate.hostTimeOut('mod'), true);
  assert.deepEqual(b.moderation.timeouts, [['m', 600]]);
});

test('!close 1 while VM2 is open: VM1 and VM2 swap places, its people come along, !join 2 opens what VM1 ran', async () => {
  const b = await makeBot();
  b.gate.seed({ machinesPerVm: true });
  const say = (id, text, extra) => b.say(id, text, id, extra)[0];
  b.clock.t += 7000;
  say('bob', '!join 2');
  say('bob', '!os win10');
  b.clock.t += 61_000;
  const os2 = b.gate.machines.osOf(2);
  assert.equal(b.gate.machines.key(2), `${os2}@vm2`);
  const line = say('own', '!close 1', { isOwner: true });
  assert.deepEqual([line.state, line.vm], [State.OK, 1]);
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'close', vm: 1, os: os2 });
  assert.ok(b.stage.notices.includes('VM1 closed · VM2 moved over'));
  assert.equal(b.gate.machines.osOf(1), os2);
  assert.equal(b.gate.machines.key(1), `${os2}@vm2`, "VM1 is VM2's guest, still its own machine: nothing was copied");
  assert.equal(b.gate.machines.isOpen(2), false);
  assert.equal(b.gate.people.get('youtube:bob').vm, 1, 'VM2 people are on VM1 now');
  assert.equal(b.gate.undo.get(1), undefined, 'no undo point: what VM1 ran is kept, for !join 2');
  say('bob', '!join 2');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'spawn', vm: 2, os: 'vista' });
  assert.equal(b.gate.machines.key(2), 'vista');
  b.gate.hostTake(2);
  b.clock.t += 61_000;
  assert.equal(say('ann', '!close 1').detail, 'host has VM2');
});

test('a middle-button drag on the stream video scrolls there, capped like !scroll', async () => {
  const b = await makeBot();
  b.say('111', '!keys', 'Ann', { platform: 'twitch' });
  const line = b.gate.streamGesture({ platform: 'twitch', channelId: '111', kind: 'scroll', x: 960 / 2560, y: 720 / 1440, n: -4 });
  assert.deepEqual([line.raw, line.command.verb, line.command.count, line.command.target.kind], ['!scroll 512 384 -4', 'scroll', -4, 'point']);
  await drain(b);
  assert.equal(line.state, State.OK);
  assert.deepEqual(b.guests[1].calls.filter((c) => c[0] === 'scroll'), [['scroll', -4]]);
  b.clock.t += 7000;
  assert.equal(b.gate.streamGesture({ platform: 'twitch', channelId: '111', kind: 'scroll', x: 0.3, y: 0.3, n: 99 }).command.count, 20);
  assert.equal(b.gate.streamGesture({ platform: 'twitch', channelId: '111', kind: 'scroll', x: 0.3, y: 0.3, n: 0 }), null);
});

test("the host's live use from the console: no turn starts meanwhile, and with someone waiting it ends after 3 s", async () => {
  const b = await makeBot();
  const a = b.gate.arbiters.get(1);
  assert.equal(b.gate.hostLiveStart(1, undefined, 'moss_byte'), null, 'a press on VM1 starts it');
  assert.ok(a.live && b.gate.hostLiveOn(1));
  assert.equal(await a.runOne(), false, 'no turn starts while the host uses it');
  b.clock.t += 10_000;
  assert.equal(b.gate.hostLiveOver(1), false, 'no one waiting: it goes on');
  b.say('111', '!c 10 10', 'Ann');
  assert.equal(a.queue.size, 1, 'chat still queues, and keeps its place');
  assert.equal(b.gate.hostLiveOver(1), false, 'someone waits: 3 s from now');
  b.clock.t += 2900;
  assert.equal(b.gate.hostLiveOver(1), false);
  b.clock.t += 100;
  assert.equal(b.gate.hostLiveOver(1), true, 'someone waited 3 s: it ends');
  b.gate.hostLiveEnd(1, b.clock.now(), { cut: true });
  assert.ok(!a.live && !b.gate.hostLiveOn(1));
  assert.equal(b.gate.hostLiveStart(1), 'chat has its turn', 'cut, with Ann still waiting: not again straight away');
  assert.equal(await a.runOne(), true, "Ann's click runs");
  assert.equal(b.gate.hostLiveStart(1), null, 'no one waiting: the host may go again');
  b.gate.hostLiveEnd(1);
  b.say('222', '!t hello there', 'Bo');
  const run = a.runOne();
  assert.equal(b.gate.hostLiveStart(1), 'a chat command is running');
  await run;
});

test('on Minecraft, the video only shows cursors: clicks do nothing and hovers never move the real pointer', async () => {
  const b = await makeBot();
  b.say('111', 'hi', 'Ann', { platform: 'twitch' });
  b.gate.machines.set(1, 'minecraft');
  b.clock.t += 7000;
  const calls = b.guests[1].calls.length;
  for (const kind of ['click', 'dclick', 'rclick', 'hold']) assert.equal(gesture(b, '111', kind, 960, 720), null, kind);
  assert.equal(gesture(b, '111', 'drag', 960, 720, 1000, 760), null);
  assert.equal(b.gate.arbiters.get(1).queue.size, 0, 'nothing queued');
  gesture(b, '111', 'hover', 960, 720);
  assert.deepEqual(Object.keys(shownCursors(b)), ['1:ann'], 'the cursor still shows');
  await b.gate.hoverSettled(1);
  assert.equal(b.guests[1].calls.length, calls, 'the real pointer never moved');
  b.say('111', '!walk 1', 'Ann', { platform: 'twitch' });
  assert.equal(b.gate.arbiters.get(1).queue.size + (b.gate.arbiters.get(1).current ? 1 : 0), 1, 'chat commands still go');
});

test("in Minecraft's menus (inventory, crafting, pause, title) the video clicks as anywhere; in play it doesn't", async () => {
  const b = await makeBot();
  b.say('111', 'hi', 'Ann', { platform: 'twitch' });
  b.gate.machines.set(1, 'minecraft');
  let play = true;
  b.stage.snapshot = () => ({ state: { play: { 1: play, 2: null } } });
  b.clock.t += 7000;
  assert.equal(gesture(b, '111', 'click', 960, 720), null, 'in play: nothing');
  play = false;
  b.clock.t += 7000;
  const line = gesture(b, '111', 'click', 960, 720);
  assert.equal(line?.vm, 1, 'in a menu: a click, like anywhere');
  play = null;
  b.clock.t += 7000;
  assert.equal(gesture(b, '111', 'click', 960, 720), null, 'not known: commands only');
});

test("a click on a game's on-screen controls (pad.js) is that button's command, typed by whoever clicked", async () => {
  const b = await makeBot();
  b.say('111', 'hi', 'Ann', { platform: 'twitch' });
  b.gate.machines.set(1, 'minecraft');
  let play = true;
  b.stage.snapshot = () => ({ state: { play: { 1: play, 2: null } } });
  b.clock.t += 7000;
  const esc = gesture(b, '111', 'click', 0.065 * 1920, 0.735 * 1440);
  assert.deepEqual([esc.who, esc.vm, esc.raw, esc.command.verb], ['ann', 1, '!k esc', 'key']);
  await drain(b);
  assert.ok(b.guests[1].calls.some((c) => c[0] === 'tap' && c[1] === 'esc'));
  b.clock.t += 7000;
  assert.equal(gesture(b, '111', 'click', 0.861 * 1920, 0.735 * 1440).raw, '!jump');
  b.clock.t += 7000;
  assert.equal(gesture(b, '111', 'click', 960, 720), null, 'between the pads: nothing, as before');
  assert.equal(gesture(b, '111', 'rclick', 0.065 * 1920, 0.735 * 1440), null, 'only a click presses one');
  play = false;
  b.clock.t += 7000;
  assert.equal(gesture(b, '111', 'click', 0.065 * 1920, 0.735 * 1440).command.verb, 'click', 'in a menu: no pad, a click');
});

test('a game move typed without its "!" by someone playing just now says so, once a minute; plain chat stays chat', async () => {
  const b = await makeBot();
  b.gate.machines.set(1, 'minecraft');
  assert.deepEqual(b.say('111', 'mine', 'Ann'), [], 'no command yet: plain chat');
  b.say('111', '!mine', 'Ann');
  const [slip] = b.say('111', 'mine', 'Ann');
  assert.deepEqual([slip.state, slip.detail], [State.FAILED, 'commands start with ! · !mine']);
  assert.deepEqual(b.say('111', 'walk 2', 'Ann'), [], 'once a minute');
  b.clock.t += 61_000;
  b.say('111', '!jump', 'Ann');
  assert.equal(b.say('111', 'walk 2', 'Ann')[0].detail, 'commands start with ! · !walk 2');
  b.clock.t += 61_000;
  b.say('111', '!jump', 'Ann');
  for (const t of ['lol', 'mine is better', 'yes', 'up']) assert.deepEqual(b.say('111', t, 'Ann'), [], t);
  b.clock.t += 3 * 60_000;
  assert.deepEqual(b.say('111', 'jump', 'Ann'), [], 'not playing lately');
});

test('a bare !use holds the right button as long as the game says eating takes; a tap for the rest and an older helper', async () => {
  const b = await makeBot();
  b.gate.machines.set(1, 'minecraft');
  const line = () => [...b.stage.lines.values()].at(-1);
  const buttons = () => b.guests[1].calls.filter((c) => c[0] === 'down' || c[0] === 'up' || (c[0] === 'tap' && c[1] === 'mouse_right'));
  b.guests[1].useTime = async () => 1750;
  b.say('111', '!use', 'Ann');
  const t0 = b.clock.now();
  await drain(b);
  assert.deepEqual(buttons(), [['down', 'mouse_right'], ['up', 'mouse_right']]);
  assert.equal(b.clock.now() - t0, 1750, 'as long as the game said');
  assert.equal(line().state, State.OK);
  assert.ok(!line().detail, 'nothing more to say: the words stay "used the item"');
  assert.equal(line().command.ms, undefined);
  for (const answer of [0, null]) {
    b.clock.t += 7000;
    b.guests[1].calls.length = 0;
    b.guests[1].useTime = async () => answer;
    b.say('111', '!use', 'Ann');
    await drain(b);
    assert.deepEqual(buttons(), [['tap', 'mouse_right']], `a tap for ${answer}`);
  }
  b.clock.t += 7000;
  b.guests[1].calls.length = 0;
  b.guests[1].useTime = async () => 60_000;
  b.say('111', '!use', 'Ann');
  const t1 = b.clock.now();
  await drain(b);
  assert.equal(b.clock.now() - t1, 3000);
});

test('!use looking straight down jumps and places under the feet; food is still eaten', async () => {
  const b = await makeBot();
  b.gate.machines.set(1, 'minecraft');
  const g = b.guests[1];
  const line = () => [...b.stage.lines.values()].at(-1);
  const buttons = () => g.calls.filter((c) => c[0] === 'down' || c[0] === 'up' || (c[0] === 'tap' && c[1] === 'mouse_right'));
  g.turnList = { yaw: 0, pitch: 4, dist: 0, name: 'down' };
  b.say('111', '!use', 'Ann');
  const t0 = b.clock.now();
  await drain(b);
  assert.deepEqual(g.calls.find((c) => c[0] === 'turn'), ['turn', 'down']);
  assert.deepEqual(buttons(), [['down', 'space'], ['down', 'mouse_right'], ['up', 'space'], ['up', 'mouse_right']], 'Space up before the landing');
  assert.equal(b.clock.now() - t0, 700);
  assert.equal(line().state, State.OK);
  for (const [turn, food] of [[{ yaw: 0, pitch: 40, dist: 0, name: 'down' }, 0], [{ none: true }, 0], [null, 0], [{ yaw: 0, pitch: 0, dist: 0, name: 'down' }, 1750]]) {
    b.clock.t += 7000;
    g.calls.length = 0;
    g.turnList = turn;
    g.useTime = async () => food;
    b.say('111', '!use', 'Ann');
    await drain(b);
    const want = food ? [['down', 'mouse_right'], ['up', 'mouse_right']] : [['tap', 'mouse_right']];
    assert.deepEqual(buttons(), want, `no jump for ${JSON.stringify(turn)}, food ${food}`);
  }
  for (const [turn, want] of [[{ yaw: 0, pitch: 2, dist: 0, name: 'down' }, [['down', 'space'], ['down', 'mouse_right'], ['up', 'mouse_right'], ['up', 'space']]], [false, [['down', 'mouse_right'], ['up', 'mouse_right']]]]) {
    b.clock.t += 7000;
    g.calls.length = 0;
    g.turnList = turn;
    b.say('111', '!use 3', 'Ann');
    const t1 = b.clock.now();
    await drain(b);
    assert.deepEqual(buttons(), want, `!use 3 for ${JSON.stringify(turn)}`);
    assert.equal(b.clock.now() - t1, 3000);
  }
});

test("!mine holds the button just as long as the game says the block takes, and refuses what can't break", async () => {
  const b = await makeBot();
  b.gate.machines.set(1, 'minecraft');
  const line = () => [...b.stage.lines.values()].at(-1);
  let t0 = b.clock.now();
  let breaksAt = 1300;
  b.guests[1].mineTime = async () => (b.clock.now() - t0 < breaksAt ? { ms: 1200 } : { none: true });
  b.say('111', '!mine', 'Ann');
  t0 = b.clock.now();
  await drain(b);
  assert.deepEqual(b.guests[1].calls.filter((c) => c[0] === 'down' || c[0] === 'up'), [['down', 'mouse_left'], ['up', 'mouse_left']]);
  assert.equal(b.clock.now() - t0, 1300, 'the break time and a tick more');
  assert.equal(line().detail, '1.2 s');
  b.clock.t += 7000;
  breaksAt = 1550;
  b.say('111', '!mine', 'Ann');
  t0 = b.clock.now();
  await drain(b);
  assert.equal(b.clock.now() - t0, 1600, 'held on in 100 ms steps until the game no longer sees it');
  b.clock.t += 7000;
  breaksAt = Infinity;
  b.say('111', '!mine', 'Ann');
  t0 = b.clock.now();
  await drain(b);
  assert.equal(b.clock.now() - t0, 1900);
  b.clock.t += 7000;
  b.guests[1].mineTime = async () => ({ ms: 250_000 });
  b.say('111', '!mine', 'Ann');
  await drain(b);
  assert.match(line().detail, /takes 250 s/);
  b.clock.t += 7000;
  b.guests[1].mineTime = async () => ({ none: true });
  b.say('111', '!mine', 'Ann');
  await drain(b);
  assert.equal(line().detail, 'nothing in reach · !mine log walks to one');
  b.clock.t += 7000;
  b.guests[1].mineTime = async () => null;
  const calls = b.guests[1].calls.length;
  b.say('111', '!mine', 'Ann');
  const t1 = b.clock.now();
  await drain(b);
  assert.equal(b.clock.now() - t1, 3000);
  assert.ok(b.guests[1].calls.length > calls);
});

test('black soon after chat loaded a state: the way out is undoing that, then older snapshots; a black reset\'s undo point expires', async () => {
  const b = await makeBot();
  const say = (text) => b.say('solo', text)[0];
  b.clock.t = 100 * MIN;
  b.gate.snapshotTaken(1, b.clock.t - 30 * MIN, 'vista');
  b.gate.snapshotTaken(1, b.clock.t - MIN, 'vista');
  b.clock.t += 5 * MIN;
  say('!revert 6');
  const loadedAt = b.clock.t;
  assert.equal(b.actions.changes.at(-1).kind, 'revert');
  b.clock.t += 3 * MIN;
  b.gate.recoverBlack(1, b.clock.t - 40 * MIN);
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'unrevert', vm: 1, os: 'vista', at: loadedAt, point: 'vm' });
  assert.ok(b.stage.notices.includes('VM1 undone · it went black'));
  b.clock.t += 2 * MIN;
  const older = b.clock.t - 40 * MIN;
  b.gate.recoverBlack(1, older);
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'revert', vm: 1, os: 'vista', back: 40, at: older }, 'black again: the snapshot core picked');
  b.clock.t += 20 * MIN;
  b.gate.recoverBlack(1, null);
  assert.equal(b.actions.changes.at(-1).kind, 'reset');
  b.clock.t += 11 * MIN;
  assert.equal(say('!unrevert').detail, 'nothing to undo', "a black reset's undo point is gone after 10 minutes");
});

test('two VMs open: one unused for 10 min closes by itself, Minecraft only after 30, and of two quiet ones the one used less', async () => {
  const b = await makeBot();
  const say = (id, text, extra) => b.say(id, text, id, extra)[0];
  const own = { isOwner: true };
  const minute = async (who = 'bob', vm = 1) => {
    if (who) { say(who, '!k a'); await drain(b, vm); }
    for (let i = 0; i < 60; i++) { b.clock.t += 1000; b.gate.tick(); }
  };
  b.clock.t += 7000;
  say('ann', '!join 2');
  for (let i = 0; i < 9; i++) await minute();
  assert.equal(b.gate.machines.isOpen(2), true, '9 min unused: still open');
  await minute();
  assert.equal(b.gate.machines.isOpen(2), false, '10 min: closed');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'close', vm: 2 });
  assert.ok(b.stage.notices.includes('VM2 closed / unused 10 min'), 'why, on its second line');
  assert.equal(b.gate.people.get('youtube:ann').vm, 1);

  say('own', '!join 2', own);
  say('own', '!os minecraft', own);
  assert.equal(b.gate.machines.osOf(2), 'minecraft');
  for (let i = 0; i < 29; i++) await minute();
  assert.equal(b.gate.machines.isOpen(2), true, 'Minecraft unused 29 min: still open');
  await minute();
  assert.equal(b.gate.machines.isOpen(2), false, 'at 30: closed');

  say('cy', '!join 2');
  const os2 = b.gate.machines.osOf(2);
  for (let i = 0; i < 10; i++) await minute('cy', 2);
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'close', vm: 1, os: os2 });
  assert.ok(b.stage.notices.includes('VM1 closed · VM2 moved over / unused 10 min'));
  assert.equal(b.gate.machines.osOf(1), os2);
  assert.equal(b.gate.people.get('youtube:cy').vm, 1);

  say('cy', '!join 2');
  for (let i = 0; i < 5; i++) await minute();
  await minute('cy', 2);
  for (let i = 0; i < 9; i++) await minute(null);
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'close', vm: 2 });

  for (let i = 0; i < 32; i++) await minute(null);
  say('cy', '!join 2');
  b.stage.more = { slots: { 1: b.gate.machines.osOf(1), 2: null }, busy: { 2: { label: 'Loading Windows 10' } } };
  b.clock.t += 1000; b.gate.tick();
  assert.equal(b.gate.machines.isOpen(1), true, 'VM2 still starting: nothing closes');
  assert.equal(b.gate.machines.isOpen(2), true);
  b.stage.more = {};
  b.clock.t += 1000; b.gate.tick();
  assert.deepEqual(b.actions.changes.at(-1).kind, 'close', 'VM2 up: VM1 goes, VM2 moves over');
  assert.equal(b.gate.machines.isOpen(2), false);

  say('cy', '!join 2');
  b.gate.hostTake(2);
  for (let i = 0; i < 12; i++) await minute();
  assert.equal(b.gate.machines.isOpen(2), true, 'the host has VM2');
});

test('the stream starts with one VM: !join 2 says so until limits.vms.max allows more', async () => {
  const b = await makeBot({ vms: null });
  assert.equal(b.gate.cfg.limits.vms.max, 1);
  const join = b.say('solo', '!join 2')[0];
  assert.deepEqual([join.state, join.detail], [State.FAILED, 'one VM on this stream']);
  assert.deepEqual(b.actions.changes, []);
  const two = await makeBot({ vms: 2 });
  two.say('a', '!join 2');
  two.clock.t += 7000;
  assert.deepEqual([two.say('b', '!join 3')[0].detail, two.actions.changes.length], ['2 VMs at most on this stream', 1]);
});

test('up to four VMs: each opens next with its own !join, a later one only after the one before it', async () => {
  const b = await makeBot();
  b.gate.seed({ machinesPerVm: true, systems: ['vista', 'xp', 'win10', 'templeos', 'android'] });
  const say = (id, text) => b.say(id, text)[0];
  assert.deepEqual([say('a', '!join 3').detail, b.actions.changes.length], ['VM2 opens first · !join 2', 0]);
  assert.equal(say('a', '!join 2').detail, 'now on VM2');
  assert.equal(say('b', '!join 3').detail, 'now on VM3');
  assert.equal(say('c', '!join 4').detail, 'now on VM4');
  const spawns = b.actions.changes.filter((c) => c.kind === 'spawn');
  assert.deepEqual(spawns.map((c) => c.vm), [2, 3, 4]);
  assert.equal(new Set(['vista', ...spawns.map((c) => c.os)]).size, 4);
  assert.deepEqual([b.gate.machines.key(3), b.gate.machines.key(4)], [`${spawns[1].os}@vm3`, `${spawns[2].os}@vm4`]);
  assert.equal(b.gate.machines.count(), 4);
  b.clock.t += 7000;
  assert.equal(say('d', '!join 4').detail, 'now on VM4', 'open: it only joins');
  assert.equal(b.actions.changes.filter((c) => c.kind === 'spawn').length, 3);
});

test('!close of a VM before the last: the last moves over into its place, its people and machine with it', async () => {
  const b = await makeBot();
  b.gate.seed({ machinesPerVm: true });
  const say = (id, text, extra) => b.say(id, text, id, extra)[0];
  say('a', '!join 2');
  say('b', '!join 3');
  say('c', '!join 4');
  b.clock.t += 7000;
  const os4 = b.gate.machines.osOf(4);
  const os2 = b.gate.machines.osOf(2);
  say('c', '!c C7');
  const line = say('own', '!close 2', { isOwner: true });
  assert.equal(line.state, State.OK);
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'close', vm: 2, os: os4 });
  assert.ok(b.stage.notices.includes('VM2 closed · VM4 moved over'));
  assert.deepEqual([b.gate.machines.osOf(2), b.gate.machines.key(2), b.gate.machines.isOpen(4)], [os4, `${os4}@vm4`, false]);
  assert.deepEqual([b.gate.machines.unitOf(2), b.gate.machines.unitOf(4)], [4, 2], 'the places swapped; the units stay');
  assert.equal(b.gate.people.get('youtube:c').vm, 2, "VM4's people came along");
  assert.equal(b.gate.people.get('youtube:a').vm, 2, 'and VM2 people stay on VM2');
  assert.deepEqual(b.stage.cursors.filter(([who, vm]) => who === 'c' && vm === 4).at(-1), ['c', 4, null], 'nothing named is left on the free tile');
  b.clock.t += 7000;
  assert.equal(say('d', '!join 4').detail, 'now on VM4');
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'spawn', vm: 4, os: os2 });
  assert.equal(b.gate.machines.key(4), `${os2}@vm2`);
  b.clock.t += 7000;
  say('own', '!close 4', { isOwner: true });
  assert.deepEqual(b.actions.changes.at(-1), { kind: 'close', vm: 4 });
  say('own', '!close 3', { isOwner: true });
  say('own', '!close 2', { isOwner: true });
  assert.equal(say('own', '!close 1', { isOwner: true }).detail, 'VM1 closes only while VM2 is open');
});

test('three VMs open: the one unused longest closes by itself, the last moving over when it is not the last', async () => {
  const b = await makeBot();
  const say = (id, text) => b.say(id, text)[0];
  say('a', '!join 2');
  say('b', '!join 3');
  const idle = b.gate.cfg.limits.autoClose.idleMinutes * MIN;
  for (let t = 0; t < idle + MIN; t += MIN) {
    b.clock.t += MIN;
    say('a', '!join 1');
    say('a', '!k a');
    say('b', '!k b');
    b.gate.tick();
  }
  const close = b.actions.changes.find((c) => c.kind === 'close');
  assert.deepEqual(close, { kind: 'close', vm: 2, os: b.gate.machines.osOf(2) });
  assert.equal(b.gate.machines.count(), 2);
});
