import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../parser.js';
import { toPixels, tilePlace, streamToGuest } from '../grid.js';
import { OS_WORD } from '../machines.js';
import { loadConfig } from './fakes.js';

const cfg = (await loadConfig()).current;
const one = (text) => parse(text, cfg)[0];

test('a message splits into commands on words that start with !', () => {
  const cmds = parse('hi chat !c C7 !t hi there !k enter', cfg);
  assert.deepEqual(cmds.map((c) => c.verb), ['click', 'type', 'key']);
  assert.equal(cmds[0].raw, '!c C7');
  assert.equal(cmds[1].text, 'hi there');
  assert.deepEqual(parse('no commands here', cfg), []);
});

test('"!join 1, key bksp" joins, then runs the rest as a command of its own', () => {
  assert.deepEqual(parse('!join 1, key bkspc', cfg).map((c) => [c.verb, c.raw]), [['join', '!join 1'], ['key', '!key bkspc']]);
  assert.deepEqual(parse('!join 2, t hi, there', cfg).map((c) => [c.verb, c.raw]), [['join', '!join 2'], ['type', '!t hi, there']]);
  assert.deepEqual(parse('!join 2, !k enter', cfg).map((c) => [c.verb, c.raw]), [['join', '!join 2'], ['key', '!k enter']]);
  assert.deepEqual(parse('!join 2,', cfg).map((c) => [c.verb, c.raw, c.number]), [['join', '!join 2', 2]]);
  assert.equal(parse('!join 1, key bkspc', cfg)[1].error, undefined, 'bkspc is backspace');
});

test("a !word inside a message counts only if it parses: talking about a command isn't trying one", () => {
  assert.deepEqual(parse('I wish i had !kick access :<', cfg), []);
  assert.deepEqual(parse('lol !click me', cfg), [], 'a known command that doesn\'t parse, mid-message');
  assert.equal(parse('!kick access', cfg)[0].error, 'not a command · try !click', 'opening the message: the hint');
  assert.equal(parse('!kesc', cfg)[0].error, 'not a command · try !k esc', '!k glued to a key name');
  assert.deepEqual(parse('hi chat !c C7', cfg).map((c) => c.verb), ['click'], 'a good one mid-message still runs');
  assert.deepEqual(parse('!c C7 !kick', cfg).map((c) => [c.verb, Boolean(c.error)]), [['click', false]], 'after a command too');
});

test("a repeat's invisible character (7TV, Chatterino: Twitch refuses a message twice in 30 s) is no part of it", () => {
  const tag = '\u{E0000}';
  assert.deepEqual([one(`!jump ${tag}`).verb, one(`!jump ${tag}`).error], ['key', undefined]);
  assert.equal(one(`!inv ${tag}`).error, undefined);
  assert.equal(one(`!t hi ${tag}`).text, 'hi', 'never typed');
  assert.equal(one('!walk\u200B 1').ms, 1000);
});

test('a command that takes nothing refuses more words: that is someone explaining it, not trying it', () => {
  assert.equal(one('!undo up to 5 minutes, it rolls back from RAM').error, 'it takes nothing: !undo');
  for (const t of ['!reset it all', '!reboot is a restart', '!keys please', '!grid shows squares']) assert.ok(one(t).error, t);
  for (const t of ['!undo', '!reset', '!reboot', '!keys', '!grid']) assert.equal(one(t).error, undefined, t);
});

test('short aliases', () => {
  const pairs = { c: 'click', rc: 'rclick', dc: 'dclick', hv: 'hover', t: 'type', s: 'send', k: 'key', p: 'press', d: 'drag', bookmark: 'save' };
  for (const [alias, verb] of Object.entries(pairs)) assert.equal(one(`!${alias} x`).verb, verb, alias);
});

test('squares and sub-squares', () => {
  assert.deepEqual(one('!c C7').target, { kind: 'square', col: 2, row: 6, sub: 0 });
  assert.deepEqual(one('!c c7.5').target, { kind: 'square', col: 2, row: 6, sub: 5 });
  assert.deepEqual(one('!c X18.9').target, { kind: 'square', col: 23, row: 17, sub: 9 });
  assert.deepEqual(one('!c 640 400').target, { kind: 'point', x: 640, y: 400 });
  assert.equal(one('!c').target, null);
  assert.equal(one('!c W93').error, 'rows stop at 18. For a sub-square write W9.3');
  assert.equal(one('!c Y3').error, 'columns go from A to X');
  assert.equal(one('!c C7.0').error, 'sub-squares go from 1 to 9');
  assert.equal(one('!c banana').error, 'it needs x y, or a square like C7 or C7.5');
});

test('squares written row first read the same, and show the usual way', () => {
  assert.deepEqual(one('!aim 2A.6').target, { kind: 'square', col: 0, row: 1, sub: 6 });
  assert.equal(one('!aim 2A.6').raw, '!aim A2.6');
  assert.deepEqual(one('!c 18X.9').target, one('!c X18.9').target);
  assert.deepEqual(one('!dc 2a').target, { kind: 'square', col: 0, row: 1, sub: 0 });
  assert.equal(one('!dc 2a').raw, '!dc A2');
  assert.equal(one('!rc 7c.5').raw, '!rc C7.5');
  assert.equal(one('!hv 12h.3').raw, '!hv H12.3');
  const d = one('!d 2A 18X.9');
  assert.deepEqual([d.target.col, d.target.row, d.target2.col, d.target2.row, d.target2.sub], [0, 1, 23, 17, 9]);
  assert.equal(d.raw, '!d A2 X18.9');
  assert.equal(one('!d 2A 300 200').raw, '!d A2 300 200');
  assert.equal(one('!c c7.5').raw, '!c c7.5', 'the usual order stays as typed');
  const c = one('!combo hv 2A.6, t 2a, c 18x');
  assert.deepEqual(c.steps.map((s) => s.raw), ['hv A2.6', 't 2a', 'c X18']);
  assert.equal(c.raw, '!combo hv A2.6, t 2a, c X18', 'typed text is never renamed');
  for (const [usual, rowFirst] of [['!c A0', '!c 0A'], ['!c Y3', '!c 3Y'], ['!c C7.0', '!c 7C.0'], ['!c C7.', '!c 7C.']]) {
    assert.equal(one(rowFirst).error, one(usual).error, rowFirst);
  }
  assert.equal(one('!c 19A').error, 'rows go from 1 to 18');
  assert.equal(one('!aim 0a.5').error, 'rows go from 1 to 18');
  assert.equal(one('!c 3Y').error, 'columns go from A to X');
  assert.equal(one('!hv 7C.0').error, 'sub-squares go from 1 to 9');
  assert.equal(one('!d 2A 19B').error, 'rows go from 1 to 18');
});

test('!hv and !hover take a square or a point, like a click, and need one', () => {
  assert.equal(one('!hover C7.5').verb, 'hover');
  assert.deepEqual(one('!hv C7.5').target, { kind: 'square', col: 2, row: 6, sub: 5 });
  assert.deepEqual(one('!hv 300 200').target, { kind: 'point', x: 300, y: 200 });
  assert.equal(one('!hv').error, 'it needs x y, or a square like C7 or C7.5');
  assert.equal(one('!hover banana').error, 'it needs x y, or a square like C7 or C7.5');
  assert.deepEqual(one('!hv 30').target, { kind: 'slot', n: 30 }, 'one number: a Minecraft slot');
  assert.equal(one('!hv Y3').error, 'columns go from A to X');
  assert.deepEqual(one('!combo hv C7, c').steps.map((s) => s.verb), ['hover', 'click']);
});

test('!brb and !cinema: on their own they toggle, or on or off', () => {
  assert.equal(one('!brb').on, null);
  assert.equal(one('!brb ON').on, true);
  assert.equal(one('!cinema off').on, false);
  assert.equal(one('!cinema maybe').error, '!cinema on its own, or !cinema on or off');
});

test('squares land in the same place whatever the guest mode', () => {
  assert.deepEqual(toPixels(one('!c C7').target, [960, 720]), { x: 100, y: 260, clamped: false });
  assert.deepEqual(toPixels(one('!c C7.1').target, [960, 720]), { x: 86, y: 246, clamped: false });
  assert.deepEqual(toPixels(one('!c A1').target, [640, 480]), { x: 13, y: 13, clamped: false });
  assert.deepEqual(toPixels({ kind: 'point', x: 5000, y: -3 }, [1024, 768]), { x: 1023, y: 0, clamped: true });
});

test('a point on the stream video lands on the guest pixel under it, as the stage places the tiles', () => {
  const single = tilePlace(1, 1, false);
  assert.deepEqual(streamToGuest(0, 0, single, [1024, 768]), { x: 0, y: 0 });
  assert.deepEqual(streamToGuest(1919.9 / 2560, 1439.9 / 1440, single, [1024, 768]), { x: 1023, y: 767 });
  assert.equal(streamToGuest(1921 / 2560, 0.5, single, [1024, 768]), null, 'the right column');
  assert.equal(tilePlace(2, 1, false), null, 'one VM on the stage: VM2 has no tile');
  assert.equal(streamToGuest(550 / 2560, 0.5, single, [720, 1280]), null);
  assert.deepEqual(streamToGuest(960 / 2560, 720 / 1440, single, [720, 1280]), { x: 360, y: 640 });
  assert.deepEqual([tilePlace(1, 2, true), tilePlace(2, 2, false)], [[0, 240, 8 / 9], [1280, 0, 8 / 9]]);
});

test('drag takes two places, squares or x y', () => {
  assert.deepEqual([one('!d C7 F9').target.col, one('!d C7 F9').target2.col], [2, 5]);
  const mixed = one('!d C7 300 200');
  assert.deepEqual(mixed.target2, { kind: 'point', x: 300, y: 200 });
  assert.deepEqual(one('!drag 1 2 3 4').target2, { kind: 'point', x: 3, y: 4 });
  assert.match(one('!d C7').error, /two places/);
});

test('combo: all key names make a chord, anything else is a sequence of steps', () => {
  const chord = one('!combo ctrl s');
  assert.deepEqual(chord.keys, ['l_ctrl', 's']);
  assert.equal(chord.steps, undefined);

  const plus = one('!k ctrl+s');
  assert.equal(plus.verb, 'combo');
  assert.deepEqual(plus.keys, ['l_ctrl', 's']);
  assert.match(one('!k ctrl+nope').error, /'nope' isn't a key/);

  const seq = one('!combo c J2, ctrl s, t house');
  assert.deepEqual(seq.steps.map((s) => s.verb), ['click', 'combo', 'type']);
  assert.deepEqual(seq.steps[1].keys, ['l_ctrl', 's']);
  assert.equal(seq.steps[2].text, 'house');

  const long = one('!combo k a, k b, k c, k d, k e, k f, k g');
  assert.equal(long.steps.length, 6);
  assert.deepEqual(long.notes, ['only the first 6 steps']);

  assert.equal(one('!combo c J2, combo a b').error, "a combo can't hold another combo");
  assert.equal(one('!combo t hi, sysrq').error, "step 2: 'sysrq' isn't a key");
});

test('!k with a count after one key that is not a modifier repeats it; after a modifier it is a chord', () => {
  const r = one('!k down 5');
  assert.deepEqual([r.verb, r.keys, r.count, r.raw], ['repeat', ['down'], 5, '!k down 5']);
  assert.deepEqual([one('!k a 2').verb, one('!k a 2').count], ['repeat', 2]);
  const big = one('!k enter 500');
  assert.deepEqual([big.count, big.notes], [100, ['capped at 100 presses']], 'the same ceiling as !repeat');
  for (const [text, keys] of [['!k ctrl 5', ['l_ctrl', '5']], ['!k alt 4', ['l_alt', '4']], ['!k shift 1', ['l_shift', '1']], ['!k win 1', ['win', '1']]]) {
    const c = one(text);
    assert.deepEqual([c.verb, c.keys], ['combo', keys], text);
  }
  assert.deepEqual([one('!k down 0').verb, one('!k down 0').keys], ['combo', ['down', '0']], 'no count of 0: a chord');
  assert.deepEqual([one('!k up down 5').verb, one('!k up down 5').keys], ['combo', ['up', 'down', '5']], 'only right after one key');
});

test('!k with several words: a chord when every one is a key name, else the first key as before', () => {
  for (const [text, keys] of [['!k ctrl s', ['l_ctrl', 's']], ['!k Win D', ['win', 'd']], ['!k ctrl shift esc', ['l_ctrl', 'l_shift', 'esc']], ['!k num+ num1', ['num+', 'num1']]]) {
    const c = one(text);
    assert.deepEqual([c.verb, c.keys, c.error], ['combo', keys, undefined], text);
  }
  assert.deepEqual([one('!k enter please').verb, one('!k enter please').keys], ['key', ['enter']]);
  assert.deepEqual(one('!k ctrl+s now').keys, ['l_ctrl', 's']);
  for (const t of ['!k ctrl + m', '!k ctrl +m', '!k ctrl+ m']) assert.deepEqual([one(t).verb, one(t).keys], ['combo', ['l_ctrl', 'm']], t);
  assert.deepEqual(one('!k ctrl shift + esc').keys, one('!k ctrl shift+esc').keys);
  assert.deepEqual([one('!k a').verb, one('!k a').keys], ['key', ['a']]);
  assert.deepEqual(parse('!combo k ctrl s, t hi', cfg)[0].steps.map((s) => [s.verb, s.keys ?? s.text]), [['combo', ['l_ctrl', 's']], ['type', 'hi']]);
});

test('a key name one letter off is read as the real one, with a note', () => {
  const c = one('!combo altleft shiftleft numlok');
  assert.deepEqual(c.keys, ['l_alt', 'l_shift', 'numlock']);
  assert.deepEqual(c.notes, ["read 'numlok' as numlock"]);
  assert.equal(c.hintKey, 'numlock');
  assert.deepEqual(one('!k entr').keys, ['enter']);
  assert.equal(one('!k sysrq').error, "'sysrq' isn't a key");
  assert.equal(one('!k ww').error, "'ww' isn't a key. Try w");
});

test('unknown commands suggest the nearest one', () => {
  assert.equal(one('!clik C7').error, 'not a command · try !click');
  assert.equal(one('!xyzzy').error, 'not a command');
  for (const [t, os] of [['!minecraft', 'minecraft'], ['!Mario', 'sm64'], ['!mc', 'minecraft'], ['!vista', 'vista']]) {
    assert.deepEqual([one(t).verb, one(t).os, one(t).error], ['os', os, undefined], `${t}: a system's name is !os with it`);
  }
  assert.deepEqual(parse('rate it !10', cfg), [], 'not a number');
  assert.equal(one('!help').error, 'How to play lists them all', 'no !help, and no "try !hold" for it');
  assert.deepEqual([one('!grid').verb, one('!grid').error], ['grid', undefined], '!grid shows the squares for a while');
});

test('oversized counts are clamped with a note, not refused', () => {
  const r = one('!repeat a 250');
  assert.equal(r.count, 100);
  assert.deepEqual(r.notes, ['capped at 100 presses']);
  const h = one('!hold w 60000');
  assert.equal(h.ms, 10000);
  assert.deepEqual(h.notes, ['capped at 10 seconds']);
  assert.equal(one('!hold w').ms, 500);
  assert.deepEqual([one('!move 500 -20').dx, one('!move 500 -20').notes], [100, ['nudges stop at 100 px']]);
  assert.equal(one('!scroll 99').count, 20);
  assert.equal(one('!scroll').count, 3);
  assert.equal(one('!repeat a').error, 'it needs a count, like !repeat a 5');
});

test('text: one message at most, and no links or emails; numbers of any length pass', () => {
  const long = one(`!t ${'a'.repeat(250)}`);
  assert.equal(long.text.length, 200);
  assert.deepEqual(long.notes, ['cut to 200 characters']);
  assert.deepEqual(one('!t esc').notes, ['typed as letters · the key is !k esc']);
  assert.equal(one('!t esc').text, 'esc');
  assert.deepEqual(one('!t home').notes, [], 'an everyday word');
  assert.deepEqual(one('!t e').notes, [], 'one letter types the same either way');
  for (const t of ['!t see www.example.org', '!t https://x.y', '!t mail me@home.net', '!t go to foo.com now']) {
    assert.equal(one(t).error, 'links and emails are blocked', t);
  }
  assert.equal(one('!s 555-123-4567').text, '555-123-4567');
  assert.equal(one('!t 1234567890').text, '1234567890');
  assert.equal(one('!s hello').text, 'hello');
  assert.equal(one('!t').error, 'there was no text');
});

test('there is no install command', () => {
  assert.equal(one('!install vlc').error, 'no !install · open !p Apps');
});

test('!close names the VM: on its own it only says how', () => {
  assert.equal(one('!close').error, 'it names the VM, like !close 2');
  assert.equal(one('!close vm2').error, 'it names the VM, like !close 2');
  assert.deepEqual([one('!close 4').number, one('!close 5').error], [4, 'it names the VM, like !close 2'], 'VM1 to VM4');
  assert.deepEqual([one('!close 2').verb, one('!close 2').number], ['close', 2]);
  assert.equal(one('!close 1').number, 1, 'the gate says VM1 can\'t close');
});

test('!spawn is gone: it only says !join 2 now, and a typo is never offered it', () => {
  for (const t of ['!spawn', '!spawn xp', '!SPAWN temple']) assert.equal(one(t).error, 'now !join 2');
  assert.equal(one('!spwan xp').error, 'not a command');
  assert.deepEqual([one('!join 2').verb, one('!join 2').number], ['join', 2]);
});

test('systems, bookmarks, votes, reports and joins', () => {
  assert.equal(one('!os 98').os, 'win98');
  assert.equal(one('!os temple').os, 'templeos');
  assert.equal(one('!os beos').error, 'pick minecraft, mario, vista, xp, 98, 10, temple, android, tinycore or ubuntu', 'before core says which can run: all, the games first');
  for (const [t, os] of [['!os windows 10', 'win10'], ['!os Windows Vista', 'vista'], ['!os win 98', 'win98'], ['!os windows xp', 'xp'], ['!os tiny core', 'tinycore'], ['!os temple os', 'templeos'], ['!os 10 please', 'win10']]) assert.equal(one(t).os, os, t);
  assert.ok(one('!os windows').error, 'which Windows is not said');
  assert.equal(parse('!os windows', cfg, { systems: ['vista', 'win10', 'android'] })[0].error, 'which Windows? !os 10 or !os vista', 'only the Windows ones');
  assert.equal(parse('!os windows', cfg, { systems: ['win10', 'android'] })[0].error, 'try !os 10', 'one Windows: that one');
  assert.equal(one('!os linux').error, 'which Linux? !os ubuntu or !os tinycore');
  const live = { systems: ['win10', 'android', 'vista', 'templeos'] };
  assert.equal(parse('!os beos', cfg, live)[0].error, 'pick vista, 10, temple or android', 'only the systems with an image');
  assert.equal(parse('!os', cfg, live)[0].error, 'pick vista, 10, temple or android');
  assert.equal(parse('!os x', cfg, { systems: ['vista'] })[0].error, 'pick vista');
  assert.equal(parse('!os x', cfg, { systems: ['vista', 'sm64', 'win10'] })[0].error, 'pick mario, vista or 10', 'a game first');
  assert.equal(parse('!os x', cfg, { systems: [] })[0].error, 'no systems here yet');
  for (const os of Object.keys(OS_WORD)) assert.equal(one(`!os ${OS_WORD[os]}`).os, os, 'every word the hint offers works');
  assert.deepEqual(['!os 10', '!os windows10', '!os win10'].map((t) => one(t).os), ['win10', 'win10', 'win10']);
  assert.equal(one('!revert').back, 1);
  assert.equal(one('!revert 5m').back, 5);
  assert.equal(one('!revert 2h').back, 120);
  const { raw: _r1, ...base } = one('!revert base');
  const { raw: _r2, ...reset } = one('!reset');
  assert.deepEqual(base, reset, '!revert base is !reset');
  assert.equal(one('!REVERT Base').verb, 'reset');
  assert.match(one('!revert soon').error, /how far back/);
  assert.equal(one('!save Čąstle!').name, 'castle');
  assert.equal(one('!load 🙂').error, 'it needs a name, like !load castle');
  assert.equal(one('!save twelve_chars').name, 'twelve_chars');
  assert.equal(one('!save thirteen_char').error, 'name too long · 12 at most', 'refused, not cut');
  assert.equal(one('!load thirteen_char').error, 'name too long · 12 at most');
  assert.equal(one('!save 1m').error, '1m is a snapshot name · pick another');
  assert.equal(one('!save BASE').error, 'base is a snapshot name · pick another');
  assert.equal(one('!bookmark undo').error, 'undo is a snapshot name · pick another');
  assert.equal(one('!save 2 h').error, '2h is a snapshot name · pick another');
  assert.equal(one('!save 90').error, '90 is a snapshot name · pick another');
  assert.equal(one('!load 5m').error, '5m is a snapshot · !revert 5m');
  assert.equal(one('!load 5').error, '5 is a snapshot · !revert 5m');
  assert.equal(one('!load base').error, 'base is a snapshot · !revert base');
  assert.equal(one('!load undo').error, 'undo is a snapshot · !undo');
  assert.equal(one('!undo').verb, 'unrevert', '!undo is !unrevert');
  assert.deepEqual(['!save 1moon', '!save baseline', '!save undone', '!save m1'].map((t) => one(t).name), ['1moon', 'baseline', 'undone', 'm1']);
  assert.equal(one('!yes 145').number, 145);
  assert.equal(one('!no #7').number, 7);
  assert.match(one('!yes').error, /vote number/);
  assert.equal(one('!report @Pixel Goose').query, 'Pixel Goose');
  assert.equal(one('!join 2').number, 2);
  assert.deepEqual([one('!join 3').number, one('!join 4').number, one('!join 5').error], [3, 4, 'pick 1 to 4']);
  assert.equal(one('!p VLC media player').label, 'VLC media player');
  assert.equal(one('!p "Recycle Bin"').label, 'Recycle Bin', 'quotes are how people write a name');
  assert.equal(one('!p Recycle Bin"').label, 'Recycle Bin');
  assert.equal(one("!p 'Apps'").label, 'Apps');
  assert.ok(one('!p ""').error, 'nothing left: no name');
});

test('!scroll takes up/down words and a square to scroll at', () => {
  assert.deepEqual([one('!scroll up').count, one('!scroll down 5').count, one('!scroll -2').count], [-3, 5, -2]);
  const at = one('!scroll C7 up 2');
  assert.deepEqual([at.target?.kind, at.count], [one('!c C7').target.kind, -2]);
  assert.equal(one('!scroll 7C').raw, '!scroll C7');
  assert.equal(one('!scroll up 99').count, -20);
  assert.equal(one('!scroll').target, null);
  assert.ok(one('!scroll up -3').error);
  assert.ok(one('!scroll sideways').error);
});

test('a command starts only at "!" and a plain word: "!b!*2" in a typed line is part of the text', () => {
  const all = (m) => parse(m, cfg);
  const t = all('!t cmd /v:on /c "for /l %i in (1,1,5) do set /a b=!b!*2"');
  assert.equal(t.length, 1);
  assert.equal(t[0].text, 'cmd /v:on /c "for /l %i in (1,1,5) do set /a b=!b!*2"');
  assert.deepEqual(all('!c C7 !k enter').map((c) => c.verb), ['click', 'key'], 'other commands still chain');
  assert.deepEqual(all('wow !!! nice'), [], '!!! is not a command');
  assert.deepEqual(all('!b!*)'), []);
});

test("Minecraft's moves are plain keys and nudges underneath, with their game word kept for the stage", () => {
  const one = (t) => parse(t, cfg)[0];
  assert.deepEqual([one('!walk').verb, one('!walk').keys, one('!walk').ms], ['hold', ['w'], 1000]);
  assert.deepEqual([one('!walk 2.5').ms, one('!back 1').keys, one('!walk left 1').keys, one('!walk right 1').keys], [2500, ['s'], ['a'], ['d']]);
  assert.deepEqual([one('!walk left 2').ms, one('!walk left 2').game, one('!walk back').keys], [2000, 'left', ['s']], 'a step sideways is !walk left');
  assert.deepEqual(one('!back 30').notes, ['capped at 10 seconds']);
  assert.deepEqual([one('!mine').keys, one('!mine').auto, one('!mine').ms], [['mouse_left'], true, 10000], 'as long as the game says, up to the hold ceiling');
  assert.deepEqual([one('!mine 3s').ms, one('!mine 3s').auto], [3000, undefined]);
  assert.deepEqual([one('!use').verb, one('!use').keys, one('!jump').keys, one('!inv').keys, one('!slot 3').keys], ['key', ['mouse_right'], ['space'], ['e'], ['3']]);
  assert.equal(one('!look left').dx, -100, '45 degrees is 100 counts at the image\'s sensitivity');
  assert.deepEqual([one('!look up 90').dy, one('!look right 400').dx, one('!look right 400').notes], [-200, 400, ['turns stop at 180°']]);
  for (const t of ['!look', '!slot 0', '!slot 10', '!use now', '!walk 2 3']) assert.ok(one(t).error, t);
  assert.deepEqual([one('!walk tree').to, one('!walk tree').keys, one('!walk tree jump').then], ['tree', ['w'], ['space']]);
  assert.equal(one('!look sideways').face, 'sideways');
  assert.equal(one('!mine diamond_ore').face, 'diamond ore', "the game's id reads as its name");
  assert.equal(one('!walk').game, 'walk');
  assert.match(one('!wlak').error, /try !walk/);
  assert.deepEqual(one('!combo walk 1, jump').steps.map((s) => s.game), ['walk', 'jump']);
});

test('!hit swings, !c shift clicks with the modifier held', () => {
  const h = one('!hit 3');
  assert.deepEqual([h.verb, h.keys, h.count, h.game], ['repeat', ['mouse_left'], 3, 'hit']);
  assert.equal(one('!hit').count, 1);
  assert.equal(one('!hit 50').count, 10);
  assert.ok(one('!hit x').error);
  const c = one('!c shift C7');
  assert.deepEqual([c.verb, c.mods, c.target.kind], ['click', ['l_shift'], 'square']);
  assert.deepEqual(one('!rc ctrl C7').mods, ['l_ctrl']);
  assert.equal(one('!c C7').mods, undefined);
});

test('!look C7 turns to a square; jump goes with a walk or a sprint; !sneak is one Shift', () => {
  const l = one('!look C7');
  assert.deepEqual([l.verb, l.game, l.way, l.target], ['move', 'look', 'at', { kind: 'square', col: 2, row: 6, sub: 0 }]);
  assert.deepEqual([one('!walk 2 jump').keys, one('!walk 2 jump').then, one('!walk 2 jump').ms], [['w'], ['space'], 2000]);
  assert.deepEqual([one('!sprint jump').with, one('!sprint jump').then, one('!sprint jump').ms], [['l_ctrl'], ['space'], 1000]);
  assert.equal(one('!walk 2').then, undefined);
  assert.deepEqual([one('!sneak').verb, one('!sneak').keys], ['key', ['l_shift']]);
  for (const t of ['!sneak now', '!jump jump', '!look C7 C8']) assert.ok(one(t).error, t);
  assert.deepEqual([one('!fly').verb, one('!fly').keys, one('!fly').game], ['key', ['space'], 'fly']);
  assert.deepEqual([one('!fly up 2').verb, one('!fly up 2').ms], ['hold', 2000]);
  assert.deepEqual([one('!fly down 1').verb, one('!fly down 1').keys, one('!fly down 1').ms], ['key', ['l_shift'], 1000]);
  for (const t of ['!fly away', '!fly up high']) assert.ok(one(t).error, t);
});

test('!sprint holds W with Ctrl under it', () => {
  const s = one('!sprint 3');
  assert.deepEqual([s.verb, s.keys, s.with, s.ms, s.game], ['hold', ['w'], ['l_ctrl'], 3000, 'sprint']);
});

test('commands typed with no space between them are each read', () => {
  assert.deepEqual(parse('!k win!t cmd!k enter', cfg).map((c) => [c.verb, c.keys?.[0] ?? c.text]), [['key', 'win'], ['type', 'cmd'], ['key', 'enter']]);
  assert.equal(one('!t hi!').text, 'hi!');
  assert.equal(one('!s hello!world').text, 'hello!world');
});

test('Minecraft: !jump 5 and !swim 5 hold Space, !look 180 turns around, !eat and !use 2', () => {
  assert.deepEqual([one('!jump 5').verb, one('!jump 5').keys, one('!jump 5').ms], ['hold', ['space'], 5000]);
  assert.deepEqual([one('!swim 3').verb, one('!swim 3').keys, one('!swim 3').ms], ['hold', ['space'], 3000]);
  assert.equal(one('!swim').ms, 2000);
  assert.deepEqual([one('!jump').verb, one('!jump').keys], ['key', ['space']]);
  const around = one('!look 180');
  assert.deepEqual([around.way, around.degrees, around.dx], ['right', 180, 400]);
  assert.deepEqual([one('!look -90').way, one('!look -90').dx], ['left', -200]);
  assert.deepEqual([one('!eat').verb, one('!eat').keys], ['hold', ['mouse_right']]);
  assert.equal(one('!eat now').error, 'it takes nothing: !eat');
  assert.deepEqual([one('!use 2').verb, one('!use 2').ms], ['hold', 2000]);
  assert.deepEqual([one('!use').verb, one('!use').keys], ['key', ['mouse_right']]);
});

test('names forgive the words the guide puts around them, and !left and !right turn', () => {
  assert.equal(one('!mine the nearest log').face, 'log');
  assert.equal(one('!mine mine the nearest log').face, 'log');
  assert.equal(one('!walk to a tree').to, 'tree');
  assert.equal(one('!look at the cow').face, 'cow');
  assert.equal(one('!mine diamond ore').face, 'diamond ore');
  const t = one('!left 180');
  assert.deepEqual([t.verb, t.game, t.way, t.degrees], ['move', 'look', 'left', 180]);
  const l = one('!left');
  assert.deepEqual([l.verb, l.game, l.way, l.degrees], ['move', 'look', 'left', 45], 'like !look left');
  assert.deepEqual([one('!right 90').way, one('!right 90').degrees], ['right', 90]);
  const u = one('!up');
  assert.deepEqual([u.verb, u.game, u.way, u.degrees, u.dy], ['move', 'look', 'up', 45, -100], '!up and !down look up and down');
  assert.deepEqual([one('!down 90').way, one('!down 90').dy, one('!down 200').notes], ['down', 200, ['turns stop at 90°']]);
  assert.deepEqual(one('!combo down, left, enter').steps.map((s) => [s.verb, s.keys]), [['combo', ['down']], ['combo', ['left']], ['combo', ['enter']]], 'in a combo an arrow is the key');
});

test('!forward walks, and !walk takes forward and backwards', () => {
  assert.deepEqual([one('!forward').game, one('!forward').keys, one('!forward 2').ms], ['walk', ['w'], 2000]);
  assert.deepEqual([one('!forward 2 jump').jump, one('!forward 2 jump').ms], [true, 2000]);
  const b = one('!walk backwards 0.75');
  assert.deepEqual([b.game, b.keys, b.ms], ['back', ['s'], 750]);
  assert.deepEqual([one('!walk forward 3').game, one('!walk forward 3').keys, one('!walk forward 3').ms], ['walk', ['w'], 3000]);
});

test('!place and !put are !use, !punch is !hit', () => {
  for (const w of ['!place', '!put']) assert.deepEqual([one(w).verb, one(w).game, one(w).keys], ['key', 'use', ['mouse_right']], w);
  assert.deepEqual(['!punch', '!punch 3'].map((w) => JSON.stringify(one(w))), ['!hit', '!hit 3'].map((w) => JSON.stringify({ ...one(w), raw: w.replace('hit', 'punch') })));
});

test('a misspelt jump after a walk says what to type', () => {
  assert.equal(one('!walk 10 gump').error, 'try !walk 10 jump');
  assert.equal(one('!sprint 3 jmup').error, 'try !sprint 3 jump');
  assert.equal(one('!walk 2 3').error, 'it takes seconds, like !walk 2', 'not a jump: as before');
});

test('"+" on its own is the keypad\'s + ("!combo ctrl +" zooms in), and still joins a chord', () => {
  assert.deepEqual(one('!combo ctrl +').keys, ['l_ctrl', 'num+']);
  assert.deepEqual(one('!k ctrl plus').keys, ['l_ctrl', 'num+']);
  assert.deepEqual(one('!k ctrl+c').keys, ['l_ctrl', 'c']);
  assert.equal(one('!t 2+2').text, '2+2');
});

test('!restart is !reboot', () => {
  assert.equal(one('!restart').verb, 'reboot');
});

test('!repeat click: clicks repeat in a combo', () => {
  assert.equal(one('!repeat click 5').error, '!repeat is for keys · clicks: !combo c, c, c, c, c');
  assert.equal(one('!repeat rc 9').error, '!repeat is for keys · clicks: !combo rc, rc, rc, rc, rc, rc');
  assert.equal(one('!repeat enter 5').count, 5);
  assert.deepEqual([one('!repeat c 5').keys, one('!repeat c 5').count], [['c'], 5], 'c is the C key here');
});

test('!combo takes key+key like !k, but not in typed text', () => {
  assert.deepEqual(one('!combo win+r').keys, ['win', 'r']);
  assert.deepEqual(one('!combo ctrl+shift+esc').keys, ['l_ctrl', 'l_shift', 'esc']);
  const c = one('!combo win+r, t 2+2, enter');
  assert.equal(c.error, undefined);
  assert.deepEqual(c.steps.map((s) => s.keys ?? s.text), [['win', 'r'], '2+2', ['enter']]);
  assert.deepEqual(one('!combo ctrl +').keys, ['l_ctrl', 'num+']);
});

test('!os with a near miss names the closest system', () => {
  assert.equal(one('!os unbuntu').error, 'try !os ubuntu');
  assert.equal(one('!os unbunto').error, 'try !os ubuntu');
  assert.equal(one('!os minecarft').error, 'try !os minecraft');
  assert.match(one('!os beos').error, /^pick /, 'nothing close: the list');
  assert.equal(parse('!os ubunto', cfg, { systems: ['win10', 'vista'] })[0].error, 'pick vista or 10', 'only systems that can run');
});

test('!respawn points at the button', () => {
  assert.equal(one('!respawn').error, 'not a command · try !p respawn');
});
