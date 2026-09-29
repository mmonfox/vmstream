import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { GuestHelper, parseBox, clickPoint } from '../../core/helper.js';

async function fakeGuest(answer, { delayMs = 0 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'vmhelper-'));
  const path = join(dir, 'helper.sock');
  const seen = [];
  const server = createServer((s) => {
    let buf = '';
    s.setEncoding('utf8');
    s.on('data', async (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const [, tag, req] = /^(#\d+) (.*)$/.exec(line);
        seen.push(req);
        const r = answer(req);
        if (r === undefined) continue;
        const { lines, wait = delayMs } = typeof r === 'object' ? r : { lines: r };
        (async () => { if (wait) await sleep(wait); s.write(`${tag} ${lines}\r\n`); })();
      }
    });
  });
  await new Promise((r) => server.listen(path, r));
  return { path, seen, stop: async () => { server.close(); await rm(dir, { recursive: true, force: true }); } };
}

test('ping and find, with the tag stripped', async () => {
  const g = await fakeGuest((req) => (req === 'PING' ? 'PONG vmhelper 1'
    : req === 'FIND Save' ? 'BOX 410 300 75 23 push button|Save' : 'NONE'));
  const h = new GuestHelper(g.path);
  try {
    assert.equal(await h.ping(), 'vmhelper 1');
    assert.deepEqual(await h.find('Save'), { x: 410, y: 300, w: 75, h: 23, role: 'push button', name: 'Save' });
    assert.equal(await h.find('Nope'), null);
    assert.deepEqual(g.seen, ['PING', 'FIND Save', 'FIND Nope']);
  } finally { h.close(); await g.stop(); }
});

test('requests go one at a time, in order', async () => {
  const g = await fakeGuest((req) => `BOX 1 1 1 1 x|${req.slice(5)}`, { delayMs: 20 });
  const h = new GuestHelper(g.path);
  try {
    const got = await Promise.all(['a', 'b', 'c'].map((n) => h.find(n)));
    assert.deepEqual(got.map((b) => b.name), ['a', 'b', 'c']);
  } finally { h.close(); await g.stop(); }
});

test('a slow answer times out, and arriving during the next request it is skipped', async () => {
  const g = await fakeGuest((req) => (req === 'FIND slow'
    ? { lines: 'BOX 1 1 1 1 x|slow', wait: 100 } : { lines: 'BOX 5 6 7 8 link|fast', wait: 60 }));
  const h = new GuestHelper(g.path, { timeoutMs: 80 });
  try {
    assert.equal(await h.find('slow'), null);
    assert.deepEqual(await h.find('fast'), { x: 5, y: 6, w: 7, h: 8, role: 'link', name: 'fast' });
  } finally { h.close(); await g.stop(); }
});

test('no guest (no socket yet) is just null, quickly, and it connects once the socket exists', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vmhelper-'));
  const h = new GuestHelper(join(dir, 'helper.sock'));
  const t = Date.now();
  assert.equal(await h.ping(), null);
  assert.ok(Date.now() - t < 500);
  await rm(dir, { recursive: true, force: true });

  const g = await fakeGuest(() => 'PONG vmhelper 1 noacc');
  const h2 = new GuestHelper(g.path);
  try { assert.equal(await h2.ping(), 'vmhelper 1 noacc'); } finally { h2.close(); await g.stop(); }
});

test('the guest going away mid-request answers null, and the next request reconnects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vmhelper-'));
  const path = join(dir, 'helper.sock');
  let conns = 0;
  const server = createServer((s) => {
    conns++;
    s.setEncoding('utf8');
    s.on('data', (d) => {
      const [, tag] = /^(#\d+) /.exec(d);
      if (conns === 1) s.destroy(); else s.write(`${tag} PONG vmhelper 1\n`);
    });
  });
  await new Promise((r) => server.listen(path, r));
  const h = new GuestHelper(path);
  try {
    assert.equal(await h.ping(), null);
    assert.equal(await h.ping(), 'vmhelper 1');
    assert.equal(conns, 2);
  } finally { h.close(); server.close(); await rm(dir, { recursive: true, force: true }); }
});

test('names that cannot be asked are refused before anything is sent', async () => {
  const g = await fakeGuest(() => 'NONE');
  const h = new GuestHelper(g.path);
  try {
    assert.equal(await h.find(''), null);
    assert.equal(await h.find('   '), null);
    assert.equal(await h.find('x'.repeat(201)), null);
    await h.find('two\nlines');
    assert.deepEqual(g.seen, ['FIND two lines']);
  } finally { h.close(); await g.stop(); }
});

test('parseBox takes only well-formed boxes', () => {
  assert.deepEqual(parseBox('BOX -3 0 20 10 menu item|File|Open'), { x: -3, y: 0, w: 20, h: 10, role: 'menu item', name: 'File|Open' });
  for (const bad of ['NONE', 'BOX 1 2 0 5 x|y', 'BOX 1 2 3 x|y', 'box 1 2 3 4 x|y', '', null, 'BOX 1 2 3 4 no bar']) {
    assert.equal(parseBox(bad), null, String(bad));
  }
});

test('clickPoint is the centre, kept on screen', () => {
  assert.deepEqual(clickPoint({ x: 410, y: 300, w: 75, h: 23 }, [1024, 768]), [448, 312]);
  assert.deepEqual(clickPoint({ x: -40, y: 750, w: 50, h: 60 }, [1024, 768]), [0, 767]);
});

test('setTime sends UTC seconds and says whether the guest took them', async () => {
  const g = await fakeGuest((req) => (req === 'TIME 1790265600' ? 'OK' : 'ERR 1314'));
  const h = new GuestHelper(g.path);
  try {
    assert.equal(await h.setTime(Date.UTC(2026, 8, 24, 16, 0, 0, 900)), true);
    assert.equal(await h.setTime(Date.UTC(2026, 8, 24, 16, 0, 1)), false, 'the guest refused (no privilege)');
    assert.deepEqual(g.seen, ['TIME 1790265600', 'TIME 1790265601']);
  } finally { h.close(); await g.stop(); }
});

test("Minecraft's helper: how long a block takes, whether the game has the mouse, and an item on the hotbar", async () => {
  const replies = { MINE: 'MS 1150', STATE: 'MENU', 'FIND diamond pickaxe': 'SLOT 3|Diamond Pickaxe', 'FIND oak log': 'BOX 160 120 32 32 slot|Oak Log' };
  const g = await fakeGuest((req) => replies[req] ?? 'ERR');
  const h = new GuestHelper(g.path);
  try {
    assert.deepEqual(await h.mine(), { ms: 1150 });
    replies.MINE = 'NONE';
    assert.deepEqual(await h.mine(), { none: true });
    replies.MINE = 'NEVER';
    assert.deepEqual(await h.mine(), { never: true });
    assert.equal(await h.playing(), false);
    replies.STATE = 'PLAY';
    assert.equal(await h.playing(), true);
    assert.deepEqual(await h.find('diamond pickaxe'), { slot: 3, role: 'slot', name: 'Diamond Pickaxe' });
    assert.deepEqual(await h.find('oak log'), { x: 160, y: 120, w: 32, h: 32, role: 'slot', name: 'Oak Log' });
  } finally { h.close(); await g.stop(); }
});

test("Minecraft's helper: how long !use holds the right button (eating, drinking), 0 for a tap, null from an older helper", async () => {
  const replies = { USE: 'USE 1750' };
  const g = await fakeGuest((req) => replies[req] ?? 'ERR');
  const h = new GuestHelper(g.path);
  try {
    assert.equal(await h.useMs(), 1750);
    replies.USE = 'USE 0';
    assert.equal(await h.useMs(), 0);
    replies.USE = 'ERR';
    assert.equal(await h.useMs(), null);
    replies.USE = 'USE lots';
    assert.equal(await h.useMs(), null);
    assert.deepEqual(g.seen.slice(-1), ['USE']);
  } finally { h.close(); await g.stop(); }
});

test("Minecraft's view: its fov option, for the angle scale; null from an older helper", async () => {
  const replies = { VIEW: 'VIEW 70' };
  const g = await fakeGuest((req) => replies[req] ?? 'ERR');
  const h = new GuestHelper(g.path);
  try {
    assert.equal(await h.fov(), 70);
    replies.VIEW = 'VIEW 92.5';
    assert.equal(await h.fov(), 92.5);
    replies.VIEW = 'ERR';
    assert.equal(await h.fov(), null);
  } finally { h.close(); await g.stop(); }
});

test("Minecraft's item screen: its kind, what the pointer carries, each slot's number and role, and the buttons", async () => {
  const replies = {
    SLOTS: 'SLOTS crafting 0 0 0 3 Stick|1 208 540 32 5 @hotbar Oak Log|10 208 424 32 0 @inv|37 92 94 32 1 @grid Oak Planks|46 216 130 32 4 @result Crafting Table|47 40 80 50 0 @button 4 Oak Planks|48 40 130 50 0 @button 3 Emerald → Bread/x',
  };
  const g = await fakeGuest((req) => replies[req] ?? 'ERR');
  const h = new GuestHelper(g.path);
  try {
    const r = await h.slots();
    assert.equal(r.kind, 'crafting');
    assert.deepEqual(r.held, { count: 3, item: 'Stick' });
    assert.deepEqual(r.slots.map((x) => [x.n, x.role, x.count, x.item]), [
      [1, 'hotbar', 5, 'Oak Log'], [10, 'inv', 0, ''], [37, 'grid', 1, 'Oak Planks'], [46, 'result', 4, 'Crafting Table'],
      [47, 'button', 0, '4 Oak Planks'], [48, 'button', 0, '3 Emerald → Bread/x'],
    ]);
    assert.deepEqual(r.slots[4], { n: 47, x: 40, y: 80, size: 50, count: 0, role: 'button', item: '4 Oak Planks' });
    replies.SLOTS = 'SLOTS 0 0 0 0 0 |3 100 500 36 3 torch|12 100 300 36 64 oak_log';
    const old = await h.slots();
    assert.deepEqual([old.kind, old.held], [null, null]);
    assert.deepEqual(old.slots.map((x) => [x.n, x.role, x.item]), [[3, null, 'torch'], [12, null, 'oak_log']]);
    replies.SLOTS = 'NONE';
    assert.deepEqual(await h.slots(), { kind: null, held: null, slots: [] });
    replies.SLOTS = 'ERR';
    assert.equal(await h.slots(), null);
  } finally { h.close(); await g.stop(); }
});

test("Minecraft's !craft: what it made, no recipe, what is missing, a table needed, and a helper from before", async () => {
  const replies = { 'CRAFT oak planks': 'CRAFT 4 Oak Planks', 'CRAFT stick 8': 'CRAFT 8 Stick', 'CRAFT dirt': 'NONE', 'CRAFT wooden pickaxe': 'NEED 2 stick, 1 oak planks', 'CRAFT chest': 'TABLE' };
  const g = await fakeGuest((req) => replies[req] ?? 'ERR');
  const h = new GuestHelper(g.path);
  try {
    assert.deepEqual(await h.craft('oak planks'), { made: 4, item: 'Oak Planks' });
    assert.deepEqual(await h.craft('stick', 8), { made: 8, item: 'Stick' });
    assert.deepEqual(await h.craft('dirt'), { none: true });
    assert.deepEqual(await h.craft('wooden pickaxe'), { need: '2 stick, 1 oak planks' });
    assert.deepEqual(await h.craft('chest'), { table: true });
    assert.equal(await h.craft('torch'), null);
    assert.equal(await h.craft('stick|PING\nx'), null, 'one line, no second request');
    assert.equal(g.seen.at(-1), 'CRAFT stick PING x');
  } finally { h.close(); await g.stop(); }
});

test('Minecraft\'s world saves: the world it copied, none open, a load, a copy that isn\'t there, and longer than the usual timeout', async () => {
  const g = await fakeGuest((req) => ({
    'WORLD SAVE r-1': { lines: 'WORLD New World', wait: 150 },
    'WORLD SAVE r-2': 'WORLD -',
    'WORLD SAVE r-3': 'ERR BUSY',
    'WORLD LOAD r-1': { lines: 'OK', wait: 150 },
    'WORLD LOAD r-9': 'ERR NOCOPY',
    'WORLD LOAD -': 'OK',
    'WORLD DROP r-2': 'OK',
  })[req]);
  const h = new GuestHelper(g.path, { timeoutMs: 50 });
  try {
    assert.deepEqual(await h.saveWorld('r-1'), { level: 'New World' });
    assert.deepEqual(await h.saveWorld('r-2'), { level: null });
    assert.equal(await h.saveWorld('r-3'), null);
    assert.equal(await h.loadWorld('r-1'), 'ok');
    assert.equal(await h.loadWorld('r-9'), 'nocopy');
    assert.equal(await h.loadWorld(null), 'ok');
    assert.equal(await h.dropWorld('r-2'), true);
    assert.deepEqual(g.seen.at(-2), 'WORLD LOAD -');
  } finally { h.close(); await g.stop(); }
});
