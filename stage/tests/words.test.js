import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setIcons } from '../page/js/icons.js';
import { lastAimAt, gridUntil, GRID_MS, describe, pvBox, previewOf, picsOf, systemPv, foldsInto, foldedKeys, foldMap, osOfLine, viaMark, machineKey, platformMark, revertLabels, otherOs, systemsOf, osCmd, pressableNow, lanNow, shownOs, shownState, statusOf, groupRows, joinsRow, ageLabel, systemKind, estimateMs, frac, colourOf, fgOf } from '../page/js/words.js';
import { parse } from '../../bot/parser.js';
import { pickRevert } from '../../bot/snapshots.js';
import limits from '../../config/limits.js';
import aliases from '../../config/aliases.js';

setIcons({ 'chevron-right': '<path d="m9 18 6-6-6-6"/>', move: '<path d="M12 2v20"/>' });
const cmd = (text) => parse(text, { limits, aliases })[0];
const plain = (html) => html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
const words = (text, ctx) => plain(describe(cmd(text), ctx).html.replace(/<span class="ws">[^<]*<\/span>/g, ''));
const tight = (text, ctx) => plain(describe(cmd(text), ctx).html.replace(/<span class="w">[^<]*<\/span>/g, ''));
const marks = (d) => d.pv.flatMap((l) => l.map ?? []);

test('commands in plain words, from what the bot parses', () => {
  assert.equal(words('!c E14.2'), 'clicked square E14.2');
  assert.equal(words('!aim C7'), 'aimed at C7');
  assert.equal(words('!dc 10 20'), 'double-clicked');
  assert.equal(words('!c'), 'clicked at their pointer');
  assert.equal(words('!combo ctrl s'), 'pressed Ctrl+S');
  assert.equal(words('!combo c E14.2, d 460 420 620 300'), 'clicked square E14.2dragged', 'steps are joined by a chevron icon, no words');
  assert.equal(words('!repeat bksp 80'), 'pressed Backspace 80 times');
  assert.equal(words('!hold w 800'), 'held W for 0.8 s');
  assert.equal(words('!scroll C7 up'), 'scrolled up on square C7');
  assert.equal(words('!scroll -3'), 'scrolled up');
  assert.deepEqual(describe(cmd('!scroll C7 up 2')).pv.map((l) => Object.keys(l)[0]), ['map', 'icon'], 'a square first: the spot, like a click, and the scroll mark');
  assert.deepEqual(describe(cmd('!scroll down')).pv, [{ icon: 'chevrons-down' }]);
  assert.deepEqual(describe(cmd('!combo ctrl+bananarama')).pv, [{ keys: [{ k: 'bananar…', bad: true }] }], 'a long wrong key name ends in "…" in its box');
  assert.equal(words('!s hi chat'), 'typed “hi chat” + Enter');
  assert.equal(words('!p Save'), 'pressed Save');
  assert.equal(words('!revert 3m'), 'wants 3 min back');
  assert.equal(words('!revert base'), 'wants to reset VM1', 'back to the base is a reset');
  assert.equal(words('!os 98', { vm: 2 }), 'wants 98 on VM2');
  assert.equal(words('!join 2'), 'joins VM2');
  assert.equal(words('!join 2', { opened: 'android' }), 'opened Android on VM2', 'a !join 2 that opened a closed VM2');
  assert.equal(words('!bookmark house'), 'wants to bookmark house');
  assert.equal(words('!k printscreen'), 'pressed Print Screen');
  assert.equal(words('!k foo'), 'pressed foo', 'a key that is not one shows as it was typed');
  assert.equal(words('!clik 1 2'), 'sent a bad command');
  assert.equal(tight('!c E14.2'), 'E14.2', 'a line that would not fit drops its verbs');
  assert.equal(tight('!rc E14.2'), 'right E14.2');
  assert.equal(tight('!repeat bksp 80'), 'Backspace ×80');
  assert.equal(tight('!s hi chat'), '“hi chat” + ↵');
  assert.equal(tight('!hold w 800'), 'W 0.8 s');
  assert.match(describe(cmd('!t <img src=x>')).html, /&lt;img src=x&gt;/, 'chat text is escaped');
});

test('the preview box: the tiny map marks where a click or drag landed, keys and typing go over it', () => {
  assert.deepEqual(marks(describe(cmd('!c A1'))), [{ x: 0.5 / 24, y: 0.5 / 18 }]);
  const [m] = marks(describe(cmd('!d 0 0 1023 767'), { size: [1024, 768] }));
  assert.deepEqual(m, { x: 0, y: 0, x2: 1, y2: 1 });
  assert.deepEqual(marks(describe(cmd('!c'), { pointer: { x: 0.3, y: 0.4 } })), [{ x: 0.3, y: 0.4 }]);
  assert.deepEqual(describe(cmd('!combo ctrl s')).pv, [{ keys: ['Ctrl', 'S'] }]);
  assert.deepEqual(describe(cmd('!repeat bksp 80')).pv, [{ keys: ['Bksp'], note: '×80' }]);
  assert.deepEqual(describe(cmd('!s hi')).pv, [{ text: 'hi', enter: true }]);
  const combo = describe(cmd('!combo c E14.2, s hi, k enter, k tab'));
  assert.deepEqual(combo.pv.map((l) => Object.keys(l)[0]), ['map', 'text', 'keys', 'keys'], 'every step in one box');
  const box = pvBox('#fff', combo.pv);
  assert.match(box, /class="pv map"/, 'with a map, the rows sit at the bottom');
  assert.equal((box.match(/class="pk"/g) ?? []).length, 2, 'two rows at most');
  assert.match(box, /<small>\+2<\/small>/, 'the rest as +N');
  assert.doesNotMatch(pvBox('#fff', describe(cmd('!k enter')).pv), /pv map/, 'keys alone: caps centred');
  assert.equal(pvBox('#fff', []), '', 'nothing to show: no box');
  assert.match(pvBox('#fff', describe(cmd('!t <b>')).pv), /&lt;b&gt;/, 'typing is escaped');
  assert.deepEqual(frac({ kind: 'square', col: 2, row: 6, sub: 5 }), { x: 2.5 / 24, y: 6.5 / 18 }, 'C7.5 is the middle of C7');
});

test('status: an icon whose shape carries the state, words only when there is something to say', () => {
  assert.deepEqual(statusOf({ state: 'ok', detail: '' }), { cls: 'ok', icon: 'check', text: '' });
  assert.deepEqual(statusOf({ state: 'adjusted', detail: 'capped at 100 presses' }), { cls: 'adj', icon: 'check', text: 'capped at 100 presses' });
  assert.equal(statusOf({ state: 'failed', detail: 'x' }).icon, 'x');
  assert.equal(statusOf({ state: 'waiting', detail: 'next up' }).icon, 'clock');
  assert.equal(statusOf({ state: 'paused', detail: '' }).icon, 'pause');
  assert.deepEqual(statusOf({ state: 'running', detail: '' }), { cls: 'run', icon: 'loader-circle', text: 'running' });
  assert.equal(statusOf({ state: 'vote', detail: 'vote #145 · needs 3' }).icon, 'vote');
  const icons = new Set(['ok', 'failed', 'waiting', 'paused', 'running', 'vote'].map((s) => statusOf({ state: s }).icon));
  assert.equal(icons.size, 6, 'every state but adjusted has its own shape; adjusted also has words');
});

test('spam groups: same person, same reason (numbers aside), refused on arrival, straight after each other', () => {
  const line = (id, who, state, detail, at, verb = 'key', born = state) => ({ kind: 'line', key: `l${id}`, id, who, vm: 1, state, born, detail, at, command: { verb } });
  const rows = groupRows([
    line(1, 'bo', 'failed', 'not a command · try !click', 0),
    line(2, 'bo', 'failed', 'not a command · try !click', 500),
    line(3, 'bo', 'failed', 'slow down · 3 per 6 s', 900),
    line(4, 'bo', 'failed', 'slow down · 3 per 6 s', 1200),
    line(5, 'al', 'failed', 'slow down · 3 per 6 s', 1300),
    line(6, 'al', 'ok', '', 1400, 'aim'),
    line(7, 'al', 'ok', '', 1500, 'aim'),
    line(8, 'al', 'failed', 'replaced by a newer one', 1600, 'key', 'waiting'),
    line(9, 'al', 'failed', 'replaced by a newer one', 1700, 'key', 'waiting'),
    line(10, 'al', 'failed', 'vote #145 is on it · !yes 145', 1800),
    line(11, 'al', 'failed', 'vote #146 is on it · !yes 146', 1900),
    line(12, 'al', 'failed', 'vote #146 is on it · !yes 146', 12_000),
  ]);
  assert.deepEqual(rows.map((r) => r.items.map((i) => i.id)), [[1, 2], [3, 4], [5], [6, 7], [8], [9], [10, 11], [12]]);
  const sys = { kind: 'system', key: 's1', at: 1950 };
  assert.equal(joinsRow({ head: sys, items: [sys] }, line(13, 'al', 'failed', 'x', 2000)), false);
});

test('ages, system-line kinds, colours, and how long a command should run', () => {
  assert.equal(ageLabel(0, 60_000), '1m');
  assert.equal(ageLabel(0, 20_000), '1m', 'never 0m');
  assert.equal(ageLabel(0, 45 * 60_000), '45m');
  assert.equal(ageLabel(0, 3 * 3_600_000), '3h');
  assert.equal(systemKind('spamton timed out · 10 min'), 'bad');
  assert.equal(systemKind('VM1 back 1 min'), 'rewind');
  assert.equal(systemKind('VM1 back 3 min · it went black'), 'rewind', 'the black-screen guard');
  assert.equal(systemKind('VM1 reset · it went black'), 'restart');
  assert.equal(systemKind('VM1 back to base'), 'rewind');
  assert.equal(systemKind('VM2 closed · unused 10 min'), 'close', 'closed by itself');
  assert.equal(systemKind('VM1 closed · VM2 moved over'), 'close');
  assert.equal(systemKind('VM2 → Android'), 'switch');
  assert.equal(systemKind('VM1 → house'), 'load');
  assert.equal(systemKind('VM1 bookmarked · house · replaces cat'), 'save');
  assert.equal(systemKind('VM1 undone'), 'unrevert');
  assert.equal(systemKind('Host has VM1'), 'host');
  assert.equal(systemKind('VM1 back to chat'), 'back');
  assert.equal(systemKind('Chat paused'), 'held');
  assert.equal(systemKind('VM1 restarting'), 'restart');
  assert.equal(colourOf('ann'), colourOf('ann'));
  assert.equal(colourOf('ann', { ann: '#123456' }), '#123456');
  assert.equal(fgOf('#ffffff'), '#15171b');
  assert.match(platformMark('youtube'), /role="img" aria-label="YouTube"/);
  assert.match(platformMark('twitch'), /aria-label="Twitch"/);
  assert.equal(platformMark(null), '');
  assert.equal(estimateMs(cmd('!t hello')), 5 * 40);
  assert.equal(estimateMs(cmd('!combo c E14.2, s hi')), 500 + 2 * 40 + 50, 'a combo is one bar over all its steps');
});

test('snapshot labels are unique and each one is what !revert Nm loads, as the bot picks it', () => {
  const MIN = 60_000;
  const now = 10_000_000;
  const labels = (ages) => [...revertLabels(ages.map((a) => now - a * MIN), now).entries()].map(([t, l]) => [(now - t) / MIN, l]);
  assert.deepEqual(labels([0.7, 1.7, 2.7, 3.7]), [[0.7, '1m'], [1.7, '2m'], [2.7, '3m'], [3.7, '4m']], 'one a minute: 1m, 2m, 3m');
  assert.deepEqual(labels([0.5, 2.5, 3.5, 4.5]), [[0.5, '1m'], [2.5, '2m'], [3.5, '3m'], [4.5, '4m']], 'a gap: still one label each, and what loads it');
  assert.deepEqual(labels([10 / 60, 70 / 60]), [[70 / 60, '1m']], 'two in the same minute: !revert 1m loads the older, the newer has no label yet');
  assert.deepEqual(labels([60, 120]), [[60, '1h'], [120, '2h']]);
  assert.deepEqual(labels([179, 180, 181]), [[179, '179m'], [180, '180m'], [181, '181m']], 'no 3h between minutes');
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let trial = 0; trial < 300; trial++) {
    const times = [];
    let t = now - rnd() * MIN;
    for (let i = 0; i < 12; i++) { times.push(Math.round(t)); t -= 5000 + rnd() * 125_000; }
    const got = revertLabels(times, now);
    const seen = new Set();
    for (const [at, label] of got) {
      const n = label.endsWith('h') ? parseInt(label, 10) * 60 : parseInt(label, 10);
      assert.equal(pickRevert(times, now, n), at, `${label} loads its own card (trial ${trial})`);
      assert.ok(!seen.has(label), `${label} only once (trial ${trial})`);
      seen.add(label);
    }
  }
});

test('the systems the guide names: core\'s list when it has sent one, and an !os example VM1 isn\'t running', () => {
  assert.deepEqual(systemsOf({}), ['vista', 'xp', 'win98', 'win10', 'templeos', 'android', 'tinycore', 'ubuntu', 'minecraft', 'sm64'], 'before core says: all');
  const S = { systems: ['vista', 'win98'], slots: { 1: 'vista', 2: null } };
  assert.deepEqual(systemsOf(S).map(osCmd), ['vista', '98']);
  assert.equal(otherOs(S), 'win98');
  assert.equal(otherOs({ systems: ['vista'], slots: { 1: 'vista' } }), null, 'nothing else to switch to');
});

test('!p shows only while a VM on screen runs a system with the guest helper', () => {
  const pressable = ['vista', 'xp', 'win98', 'win10'];
  assert.equal(pressableNow({ pressable, slots: { 1: 'templeos', 2: null } }), false);
  assert.equal(pressableNow({ pressable, slots: { 1: 'templeos', 2: 'xp' } }), true, 'either VM will do');
  assert.equal(pressableNow({ pressable: null, slots: { 1: 'vista' } }), false, 'not before core says');
});

test('the network note is there only while a VM on screen is on the LAN', () => {
  const lan = ['vista', 'xp', 'win98', 'win10', 'android'];
  assert.equal(lanNow({ lan, slots: { 1: 'templeos', 2: null } }), false, 'TempleOS has no networking');
  assert.equal(lanNow({ lan, slots: { 1: 'templeos', 2: 'android' } }), true);
  assert.equal(lanNow({ lan: null, slots: { 1: 'vista' } }), false, 'not before core says');
});

test('a VM switching or loading shows as the system it is heading to, never as free', () => {
  const busy = (label) => ({ label, at: 0, ms: null });
  const S = { layout: 1, layoutMode: 'auto', slots: { 1: null, 2: null }, busy: { 1: null, 2: null }, bookmarks: { win10: [{ name: 'pinball' }], vista: [{ name: 'house' }] } };
  assert.equal(shownOs(S, 1, 'vista'), null, 'an empty slot with nothing going on is free');
  assert.equal(shownOs({ ...S, slots: { 1: 'xp' } }, 1, 'vista'), 'xp', 'a running slot is what it runs');
  assert.equal(shownOs({ ...S, busy: { 1: busy('Switching to Windows XP') } }, 1, 'vista'), 'xp', 'core labels by the long name');
  assert.equal(shownOs({ ...S, busy: { 1: busy('Switching to Vista') } }, 1, 'xp'), 'vista', 'the demo by the short one');
  assert.equal(shownOs({ ...S, busy: { 1: busy('Loading pinball') } }, 1, 'vista'), 'win10', 'a bookmark of another system');
  assert.equal(shownOs({ ...S, busy: { 1: busy('Loading house') } }, 1, 'vista'), 'vista');
  assert.equal(shownOs({ ...S, busy: { 1: busy('Loading 3 min back') } }, 1, 'vista'), 'vista', 'a revert stays on its system');
  assert.equal(shownOs({ ...S, busy: { 1: busy('Undoing') } }, 1, 'android'), 'android');
  assert.equal(shownOs({ ...S, busy: { 2: busy('Starting Windows 10') } }, 2, 'vista'), null, 'a VM being started was free');
  const v = shownState({ ...S, slots: { 1: 'vista', 2: null }, busy: { 1: null, 2: busy('Switching to Android') } }, { 1: 'vista', 2: 'win10' });
  assert.deepEqual([v.slots[2], v.switching[2], v.layout], ['android', true, 2], 'both VMs stay on screen while VM2 switches');
  assert.equal(shownState({ ...S, layoutMode: 1, busy: { 2: busy('Undoing') } }, { 2: 'win10' }).layout, 1, 'unless the host chose one');
  const moving = { ...S, layout: 2, slots: { 1: 'vista', 2: null }, busy: { 1: null, 2: busy('Moving to VM1') }, moving: { from: 2, to: 1, at: 1 } };
  assert.deepEqual([shownState(moving, { 2: 'win10' }).layout, shownState(moving, { 2: 'win10' }).slots[2]], [1, 'win10'], 'one VM from the start of a move over, VM2 still showing what moves');
  assert.equal(shownState({ ...moving, layoutMode: 2 }, { 2: 'win10' }).layout, 2, 'not when the host chose two');
});

test('!hv moves the pointer to a square, with the spot on the map', () => {
  const d = describe({ verb: 'hover', target: { kind: 'square', col: 0, row: 1, sub: 6 } });
  assert.equal(plain(d.html.replace(/<span class="ws">[^<]*<\/span>/g, '')), 'moved to A2.6');
  assert.equal(marks(d).length, 1);
});

test('every line has a preview: the command as it looks, a picture, or an icon', () => {
  const texts = ['!aim C7', '!c E14.2', '!c', '!rc 300 200', '!hv F3', '!d C7 F9', '!move 30 -20', '!scroll -3', '!k enter', '!k ctrl+s', '!repeat bksp 5',
    '!hold w 800', '!t hi', '!s hi', '!p Save', '!combo c E14.2, s hi', '!revert 3m', '!revert base', '!unrevert', '!reboot', '!os 10', '!close 2',
    '!save house', '!load house', '!report lumen', '!join 2', '!keys', '!pass 3', '!veto 3', '!brb on', '!cinema',
    '!clik', '!install x', '!k foo', '!k', '!repeat a', '!hold w x', '!t', '!t www.x.com', '!c Y5', '!c C19', '!c C7.0', '!c hello', '!d C7', '!move 3',
    '!scroll x', '!p', '!revert x', '!os beos', '!save', '!save 3m', '!yes', '!join 5', '!brb x', '!report'];
  for (const t of texts) {
    const d = describe(cmd(t));
    assert.ok(d.pv.length > 0, `${t} has a preview`);
    assert.match(pvBox('#fff', d.pv), /^<div class="pv/, `${t} draws one`);
  }
  assert.deepEqual(describe(cmd('!join 2')).pv, [{ vms: 2 }]);
  assert.deepEqual(describe(cmd('!p Save')).pv, [{ btn: 'Save' }], 'a press shows its button until it lands');
  assert.deepEqual(describe(null).pv, [{ icon: 'terminal' }]);
});

test('a bad command shows what went wrong, red and dashed', () => {
  const pv = (t) => describe(cmd(t)).pv;
  assert.deepEqual(pv('!k foo'), [{ keys: [{ k: 'foo', bad: true }] }], 'the key that is not one');
  assert.deepEqual(pv('!k ctrl+foo'), [{ keys: [{ k: 'foo', bad: true }] }]);
  assert.deepEqual(pv('!k'), [{ keys: [{ k: '', bad: true }] }], 'an empty cap');
  assert.deepEqual(pv('!t'), [{ text: '', bad: true }], 'an empty text box');
  assert.deepEqual(pv('!clik 1 2'), [{ text: '!clik', bad: true }]);
  assert.deepEqual(pv('!repeat a'), [{ keys: ['a'], note: '×?', noteBad: true }]);
  const [y5] = pv('!c Y5')[0].map;
  assert.ok(y5.bad === true && y5.x > 1, 'column Y is off the right edge of the map');
  assert.ok(pv('!c C19')[0].map[0].y > 1, 'row 19 is off the bottom');
  assert.ok(pv('!c 7Z')[0].map[0].x > 1, 'row first too');
  assert.deepEqual(pv('!c C7.0')[0].map[0], { ...frac({ kind: 'square', col: 2, row: 6, sub: 0 }), bad: true }, 'sub-square 0: the square itself');
  assert.equal(pv('!c hello')[0].map[0].bad, '?', 'no place at all: where?');
  assert.equal(pv('!combo c Y3, k enter')[0].map[0].bad, true, 'a step with a bad square');
  assert.deepEqual(pv('!move 3'), [{ icon: 'move', bad: true }]);
  const box = pvBox('#fff', pv('!c Y5'));
  assert.match(box, /class="bx"/);
  assert.match(box, /<rect x="1188"/, 'drawn at the edge, half off the map');
  assert.match(pvBox('#fff', pv('!k foo')), /<kbd class="bad">foo<\/kbd>/);
  assert.match(pvBox('#fff', pv('!move 3')), /class="pv bad"/, 'an icon alone: the whole box is dashed');
});

test('a line refused for a reason other than its words shows the reason', () => {
  const line = (t, state, detail) => ({ kind: 'line', state, detail, command: cmd(t) });
  const of = (t, state, detail) => previewOf(line(t, state, detail), describe(cmd(t)).pv);
  assert.deepEqual(of('!c C7', 'failed', 'host has VM1'), [{ icon: 'lock', bad: true }]);
  assert.deepEqual(of('!k enter', 'failed', 'slow down · 3 per 6 s'), [{ icon: 'timer', bad: true }]);
  assert.deepEqual(of('!dc', 'failed', 'point first with !aim'), [{ map: [{ x: 0.5, y: 0.5, bad: '?' }] }]);
  assert.deepEqual(of('!p Save', 'failed', "no 'Save' on screen"), [{ btn: 'Save', bad: true }]);
  assert.deepEqual(of('!c C7', 'failed', "VM2 isn't open · !join 2"), [{ vms: 2, bad: true }]);
  assert.deepEqual(of('!close 2', 'failed', "VM2 isn't open"), [{ vms: 2, bad: true }]);
  assert.deepEqual(of('!revert 900', 'failed', 'no snapshot that old'), [{ icon: 'history', bad: true }]);
  assert.deepEqual(of('!load x', 'failed', 'no bookmark x'), [{ icon: 'bookmark', bad: true }]);
  assert.deepEqual(of('!os vista', 'failed', 'already Vista'), [{ icon: 'monitor', bad: true }]);
  assert.deepEqual(of('!k enter', 'failed', 'replaced by a newer one'), [{ keys: ['Enter'] }], 'otherwise the command as it was');
  assert.deepEqual(of('!k enter', 'ok', ''), [{ keys: ['Enter'] }]);
  const blocked = { kind: 'line', state: 'failed', detail: 'blocked word, not typed (1 of 3)', command: { verb: 'type', raw: '!t ····', notes: [] } };
  assert.deepEqual(previewOf(blocked, describe(blocked.command).pv), [{ text: '····', bad: true }], 'never the text itself');
});

test('pictures: the snapshot a revert loads, the base, the undo point, bookmarks, the VM right now', () => {
  const MIN = 60_000;
  const now = 10_000_000;
  const S = {
    slots: { 1: 'vista', 2: null },
    snapshots: { 1: [1, 2, 3, 4].map((m) => ({ at: now - m * MIN + 5000, img: `/img/s${m}` })).concat([{ base: true, img: '/img/base' }]) },
    undo: { 1: { at: now - 30_000, os: 'vista', img: '/img/u' } },
    bookmarks: { win10: [{ name: 'house', at: 1, img: '/img/w-house' }], vista: [{ name: 'house', at: 2, img: '/img/v-house' }, { name: 'new', at: now + 50, img: '/img/new' }] },
  };
  const pics = picsOf(S, 1, now, true);
  const times = S.snapshots[1].filter((x) => !x.base).map((x) => x.at);
  assert.equal(pics.revert(3), `/img/s${(now - pickRevert(times, now, 3) + 5000) / MIN}`, 'what the bot loads for !revert 3m');
  assert.equal(pics.revert(90), null);
  assert.equal(pics.base(), '/img/base');
  assert.equal(pics.undo(), '/img/u');
  assert.equal(picsOf(S, 1, now, false).undo(), null, 'drawn again later, the undo point may be another one');
  assert.equal(pics.bookmark('house'), '/img/v-house', 'the VM\'s own system first');
  assert.equal(picsOf({ ...S, slots: { 1: 'win10' } }, 1, now).bookmark('house'), '/img/w-house');
  assert.equal(pics.saved('new'), '/img/new');
  assert.equal(pics.saved('house'), null, 'a bookmark from before the line is not the one it made');
  assert.equal(pics.latest(), '/img/s1');
  assert.equal(pics.system('win10'), null, 'not before core sends system pictures');
  assert.equal(picsOf({ shots: { win10: '/img/w' } }, 1, now).system('win10'), '/img/w');
  const before = picsOf(S, 1, now, true, 'minecraft');
  assert.equal(before.revert(3), null);
  assert.equal(before.latest(), null);
  assert.equal(before.base(), null);
  assert.equal(before.undo(), null);
  assert.equal(picsOf({ ...S, bookmarks: { ...S.bookmarks, minecraft: [{ name: 'house', at: 3, img: '/img/m-house' }] } }, 1, now, true, 'minecraft').bookmark('house'), '/img/m-house', 'its own system\'s bookmark first');
  assert.equal(picsOf(S, 1, now, true, 'vista').revert(3), pics.revert(3), 'the same system: its own');
  assert.deepEqual(describe(cmd('!revert 3m'), { pics }).pv, [{ img: pics.revert(3), icon: 'history' }]);
  assert.deepEqual(describe(cmd('!unrevert'), {}).pv, [{ img: null, icon: 'undo-2' }], 'no picture: its icon');
  assert.deepEqual(describe(cmd('!save house'), { pics, live: () => 'data:now' }).pv, [{ img: 'data:now', icon: 'bookmark' }], 'the VM as it was when they asked');
  assert.deepEqual(describe(cmd('!save new'), { pics }).pv, [{ img: '/img/new', icon: 'bookmark' }], 'seen later: the bookmark itself');
  assert.match(pvBox('#fff', [{ img: '/x?v=1', icon: 'bookmark' }]), /class="pv pic".*<img src="\/x\?v=1"/);
});

test('a big change that went through at once is one line: the system line folds into the person\'s', () => {
  let seq = 0;
  const L = (t, state = 'ok', vm = 1) => ({ kind: 'line', key: `l${++seq}`, seq, at: 1000, vm, state, command: cmd(t) });
  const Sy = (text) => ({ kind: 'system', key: `s${++seq}`, seq, at: 1000, text });
  const items = [L('!aim C7'), Sy('VM2 → TempleOS'), L('!join 2', 'ok', 2), L('!os 10'), Sy('VM1 → Windows 10'), L('!save house'), Sy('VM1 bookmarked · house'),
    L('!revert 3m'), Sy('VM1 back 3 min'), L('!os 10', 'vote'), Sy('VM1 → Windows 10'), Sy('Chat paused'), L('!load castle'), Sy('VM1 → castle'), L('!reset'), Sy('VM1 reset')];
  assert.deepEqual([...foldedKeys(items)], ['s2', 's5', 's7', 's9', 's14', 's16']);
  assert.deepEqual(groupRows(items).map((r) => r.head.key), ['l1', 'l3', 'l4', 'l6', 'l8', 'l10', 's11', 's12', 'l13', 'l15'], 'a vote\'s passing keeps its own line');
  assert.equal(foldsInto(Sy('VM2 → Windows 10'), L('!os 10')), false, 'another VM');
  assert.equal(foldMap(items).get('l3')?.text, 'VM2 → TempleOS', 'the join that opened VM2 knows with what');
  assert.equal(osOfLine('VM2 → TempleOS'), 'templeos');
  assert.equal(osOfLine('VM1 → castle'), null, 'a bookmark loading');
  assert.equal(foldsInto(Sy('VM1 → Windows 10'), L('!join 2', 'ok', 2)), false, 'a join folds only its own VM\'s');
  assert.equal(words('!os 10', { ran: true }), 'put Win10 on VM1');
  assert.equal(words('!revert 3m', { ran: true }), 'went 3 min back');
  assert.equal(words('!save house', { ran: true }), 'bookmarked house');
  assert.equal(words('!save house'), 'wants to bookmark house');
});

test('system lines: a picture of what happened, else an icon', () => {
  const pics = { revert: (n) => `/r${n}`, base: () => '/base', undo: () => '/u', bookmark: (n) => `/b-${n}`, system: (os) => `/sys-${os}` };
  const pv = (text, live) => systemPv({ text }, systemKind(text), pics, live);
  assert.deepEqual(pv('VM1 back 3 min'), [{ img: '/r3', icon: 'history' }]);
  assert.deepEqual(pv('VM1 reset'), [{ img: '/base', icon: 'rotate-ccw' }]);
  assert.deepEqual(pv('VM1 undone'), [{ img: '/u', icon: 'undo-2' }]);
  assert.deepEqual(pv('VM1 bookmarked · house · replaces cat'), [{ img: '/b-house', icon: 'bookmark' }]);
  assert.deepEqual(pv('VM1 → house'), [{ img: '/b-house', icon: 'bookmark' }]);
  assert.deepEqual(pv('VM2 → Windows 10'), [{ img: '/sys-win10', icon: 'monitor' }]);
  assert.deepEqual(pv('Host has VM1', () => 'data:now'), [{ img: 'data:now', icon: 'lock' }]);
  assert.deepEqual(pv('VM1 restarting'), [{ icon: 'power' }]);
  assert.deepEqual(pv('spamton timed out · 10 min'), [{ icon: 'timer' }]);
  assert.equal(systemKind('VM1 · switch failed'), 'bad');
  assert.deepEqual(pv('VM1 · switch failed'), [{ icon: 'monitor', bad: true }]);
  assert.deepEqual(pv('Chat paused'), [{ icon: 'gamepad-2' }]);
});

test('a click on the video: the name, the spot on the map, and a quiet mark; a bare !c goes where the bot\'s cursor is', () => {
  const c = { verb: 'click', raw: '!c 512 384', notes: [], via: 'stream', target: { kind: 'point', x: 512, y: 384 } };
  const d = describe(c, { size: [1024, 768] });
  assert.equal(plain(d.html.replace(/<span class="ws">[^<]*<\/span>/g, '')), 'clicked');
  assert.deepEqual(d.pv[0].map.map((m) => [m.x.toFixed(2), m.y.toFixed(2)]), [['0.50', '0.50']]);
  assert.match(viaMark('stream'), /class="ic via"/);
  assert.equal(viaMark(undefined), '');
  const drag = describe({ verb: 'drag', raw: '!d 0 0 1023 767', notes: [], via: 'stream', target: { kind: 'point', x: 0, y: 0 }, target2: { kind: 'point', x: 1023, y: 767 } }, { size: [1024, 768] });
  assert.deepEqual(drag.pv, [{ map: [{ x: 0, y: 0, x2: 1, y2: 1 }] }]);
  const bare = { ...cmd('!c'), cursor: { kind: 'square', col: 0, row: 0, sub: 0 } };
  assert.deepEqual(describe(bare, { pointer: { x: 0.9, y: 0.9 } }).pv, [{ map: [{ x: 0.5 / 24, y: 0.5 / 18 }] }], 'the bot\'s cursor, not the stage one');
  assert.deepEqual(describe(cmd('!c'), { pointer: { x: 0.9, y: 0.9 } }).pv, [{ map: [{ x: 0.9, y: 0.9 }] }], 'no word from the bot: the stage cursor');
});

test('bookmarks per machine: VM2 shows its own machine\'s list (os@vm2) once core keys them so, today\'s lists by os before', () => {
  const today = { slots: { 1: 'vista', 2: 'win10' }, bookmarks: { vista: [{ name: 'house' }], win10: [{ name: 'pinball' }] } };
  assert.equal(machineKey(today, 2, 'win10'), 'win10', 'keyed by os: VM2\'s system is its own');
  const per = { slots: { 1: 'vista', 2: 'vista' }, bookmarksBy: 'machine', bookmarks: { vista: [{ name: 'house', img: '/a' }], 'vista@vm2': [{ name: 'castle', img: '/b' }] } };
  assert.equal(machineKey(per, 1, 'vista'), 'vista');
  assert.equal(machineKey(per, 2, 'vista'), 'vista@vm2');
  assert.equal(machineKey({ bookmarks: { 'win10@vm2': [] } }, 2, 'win10'), 'win10@vm2', 'an @ key says so too');
  assert.equal(machineKey({ bookmarksBy: 'machine' }, 2, 'android'), 'android@vm2', 'even before VM2 has any');
  const swapped = { ...per, units: { 1: 2, 2: 1 } };
  assert.equal(machineKey(swapped, 1, 'vista'), 'vista@vm2');
  assert.equal(machineKey(swapped, 2, 'vista'), 'vista');
  const busy = (label) => ({ label, at: 0, ms: null });
  assert.equal(shownOs({ ...per, slots: { 1: 'vista', 2: null }, busy: { 2: busy('Loading castle') } }, 2, 'win10'), 'vista', 'VM2 loading its own vista bookmark');
  assert.equal(shownOs({ ...per, slots: { 1: null, 2: 'vista' }, busy: { 1: busy('Loading castle') } }, 1, 'win10'), 'win10', 'not VM2\'s bookmark on VM1');
  assert.equal(picsOf(per, 2, 0).bookmark('castle'), '/b');
  assert.equal(picsOf({ ...per, bookmarks: { ...per.bookmarks, 'vista@vm2': [{ name: 'house', img: '/c' }] } }, 2, 0).bookmark('house'), '/c', 'the VM\'s own machine first');
});

test('!close 2: the line says so with an icon, and the system line folds into it when it ran at once', () => {
  const c = { verb: 'close', raw: '!close 2', notes: [], number: 2 };
  assert.equal(plain(describe(c, { ran: true }).html), 'closed VM2');
  assert.equal(plain(describe(c).html), 'wants to close VM2');
  assert.deepEqual(describe(c).pv, [{ icon: 'panel-right-close' }]);
  const one = { verb: 'close', raw: '!close 1', notes: [], number: 1 };
  assert.equal(plain(describe(one, { ran: true }).html), 'closed VM1', '!close 1: the system line says who moved over');
  assert.equal(plain(describe(one).html), 'wants to close VM1');
  assert.equal(systemKind('VM2 closed'), 'close');
  assert.deepEqual(systemPv({ text: 'VM2 closed' }, 'close'), [{ vms: 1 }]);
  assert.equal(foldsInto({ kind: 'system', seq: 2, at: 0, text: 'VM2 closed' }, { kind: 'line', seq: 1, at: 0, vm: 1, state: 'ok', command: c }), true);
  assert.deepEqual(systemPv({ text: 'VM2 · close failed' }, 'bad'), [{ icon: 'panel-right-close', bad: true }]);
});

test("Minecraft's moves read as the game's, each with a preview", () => {
  assert.equal(words('!walk 2'), 'walked forward for 2.0 s');
  assert.equal(tight('!walk 2'), 'walk forward 2.0 s');
  assert.equal(words('!back 1'), 'walked back for 1.0 s');
  assert.equal(words('!walk left 1.5'), 'stepped left for 1.5 s');
  assert.equal(words('!left 90'), 'looked left 90°', '!left turns');
  assert.equal(words('!mine 3'), 'mined for 3.0 s');
  assert.equal(words('!use'), 'used the item');
  assert.equal(words('!jump'), 'jumped');
  assert.equal(words('!inv'), 'opened the inventory');
  assert.equal(words('!slot 3'), 'picked slot 3');
  assert.equal(words('!look left 90'), 'looked left 90°');
  assert.equal(words('!slot 0'), 'sent a bad command');
  for (const t of ['!walk', '!back', '!left', '!right', '!mine', '!use', '!jump', '!inv', '!slot 2', '!look up', '!look down 10', '!slot 0']) {
    assert.ok(describe(cmd(t), {}).pv.length, `${t} has a preview`);
  }
  assert.deepEqual(describe(cmd('!walk 2'), {}).pv, [{ keys: ['W'], note: '2.0s' }]);
  assert.deepEqual(describe(cmd('!mine'), {}).pv, [{ icon: 'pickaxe' }]);
});

test("Minecraft's slots and turns: !mv, !c 12, !look cow, !mine log", () => {
  const slots = [[3, 100, 500, 36], [12, 100, 300, 36]];
  const ctx = { size: [1024, 768], slots };
  assert.equal(words('!mv 12 3', ctx), 'moved slot 12 → 3');
  assert.equal(words('!mv 12 3 16', ctx), 'moved 16 from slot 12 → 3');
  assert.equal(words('!mv 12', ctx), 'shift-clicked slot 12');
  const arrow = describe(cmd('!mv 12 3'), ctx).pv[0].map[0];
  assert.ok(Math.abs(arrow.x - 118 / 1023) < 1e-9 && Math.abs(arrow.y2 - 518 / 767) < 1e-9, 'an arrow from slot to slot');
  assert.deepEqual(describe(cmd('!mv 12 3'), {}).pv, [{ icon: 'arrow-right-left' }], 'no slots known: an icon');
  assert.equal(words('!c 12'), 'clicked slot 12');
  assert.equal(describe(cmd('!c 12'), ctx).pv[0].map.length, 1);
  assert.equal(words('!c shift 12'), 'shift-clicked slot 12');
  assert.equal(words('!look cow'), 'turned to cow');
  assert.deepEqual(describe(cmd('!look cow'), {}).pv, [{ icon: 'crosshair' }]);
  assert.equal(words('!mine log'), 'mined the nearest log');
  assert.equal(words('!clear'), 'cleared the line');
  assert.deepEqual(describe(cmd('!clear'), {}).pv, [{ icon: 'eraser' }]);
  assert.equal(words('!d 12 3', ctx), 'dragged over slots 12 → 3');
  assert.equal(describe(cmd('!d 12 3'), ctx).pv[0].map.length, 1, 'an arrow from slot to slot');
  assert.equal(words('!mv 5c 1c 64'), 'sent a bad command');
});

test('the grid shows for a while after someone aims on that VM, or !grid', () => {
  const line = (vm, raw, at) => ({ vm, at, command: cmd(raw) });
  const feed = { a: line(1, '!c C7', 1000), b: line(2, '!k enter', 5000), c: line(1, '!t hi', 9000), d: line(2, '!combo t hi, c D9', 7000), e: line(1, '!grid', 500) };
  assert.equal(lastAimAt(feed, 1), 1000, 'typing is not aiming');
  assert.equal(lastAimAt(feed, 2), 7000, 'a combo with a click in it');
  assert.equal(lastAimAt({}, 1), -Infinity);
  assert.equal(GRID_MS, 60_000);
  assert.equal(words('!grid'), 'showed the grid');
  const log = { a: line(1, '!c C7', 1000), b: line(1, '!grid', 5000), c: line(1, '!c D4', 8000), d: line(2, '!c C7', 6000) };
  assert.equal(gridUntil(log, 2), -Infinity, 'a click alone never shows it');
  assert.equal(gridUntil(log, 1), 65_000, 'a minute from the !grid, clicks or not');
  assert.equal(gridUntil({ ...log, e: line(1, '!grid', 9000) }, 1), 9000, 'the second !grid hides it');
  assert.equal(gridUntil({ ...log, e: line(1, '!grid', 9000), f: line(1, '!grid', 9500) }, 1), 69_500, 'and a third shows it again');
  assert.equal(gridUntil(log, 1, 5000), -Infinity, 'off just before the first !grid');
  assert.equal(gridUntil({}, 1), -Infinity);
  assert.equal(describe(cmd('!grid'), { gridWasOn: true }).html.includes('hid the grid'), true);
});

test('a VM closing leaves the stage at once, while its RAM is still being saved', () => {
  const S = { slots: { 1: 'vista', 2: null }, busy: { 2: { label: 'Closing', at: 0 } }, layoutMode: 'auto', layout: 1 };
  const shown = shownState(S, { 1: 'vista', 2: 'minecraft' });
  assert.equal(shown.slots[2], null);
  assert.equal(shown.layout, 1);
});

test("Minecraft's !eat, !swim 3, !jump 2 and !use 2 each have words and a preview", () => {
  for (const [text, words] of [['!eat', 'ate or drank'], ['!swim 3', 'swam up'], ['!jump 2', 'jumped'], ['!use 2', 'used the item']]) {
    const c = cmd(text);
    const d = describe(c);
    assert.ok(d.html.includes(words), `${text}: ${d.html}`);
    assert.ok(d.pv.length && (d.pv[0].icon || d.pv[0].keys), `${text} has a preview`);
  }
});

test('!craft says what was crafted, with a hammer', () => {
  const d = describe(cmd('!craft oak planks 4'));
  assert.match(d.html, /crafted/);
  assert.match(d.html, /oak planks/);
  assert.match(d.html, />4</);
  assert.equal(d.pv[0].icon, 'hammer');
});

test('two by two: a machine per unit, and one VM fewer from the moment the last starts moving over', () => {
  const S = { bookmarksBy: 'machine', units: { 1: 1, 2: 2, 3: 4, 4: 3 }, layoutMode: 'auto', layout: 4, slots: { 1: 'vista', 2: 'xp', 3: 'win10', 4: 'android' }, busy: {} };
  assert.deepEqual([1, 2, 3, 4].map((vm) => machineKey(S, vm, 'xp')), ['xp', 'xp@vm2', 'xp@vm4', 'xp@vm3']);
  assert.equal(shownState(S).layout, 4);
  assert.equal(shownState({ ...S, moving: { from: 4, to: 2 } }).layout, 4, 'four to three: still two by two');
  assert.equal(shownState({ ...S, slots: { ...S.slots, 4: null }, moving: { from: 3, to: 1 } }).layout, 2, 'three to two: side by side');
  assert.equal(shownState({ ...S, slots: { 1: 'vista', 2: 'xp', 3: null, 4: null }, busy: { 3: { label: 'Switching to XP', at: 0 } } }, { 3: 'win10' }).layout, 4, 'a VM switching keeps its tile');
});
