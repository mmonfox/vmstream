import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCatalogue, snapshot, makeView, CatalogueStore, driveSystems, platformOf, fits } from '../catalogue.js';
import { systemOf } from '../../config/systems.js';
import { treeFor, resolve, segments, listing, stripListOptions } from '../vfs.js';
import { APPS_IP, CONTROL_PORT, DATA_PORTS } from '../ftp.js';
import { entries, catalogueFile } from './helpers.js';
import * as qemu from '../../core/qemu.js';
import { ConfigStore } from '../../bot/config.js';
import { Machines, OS_LABEL } from '../../bot/machines.js';
import * as guests from '../../config/guests.js';

test('guests reach the share at the IP and ports core forwards', () => {
  assert.equal(APPS_IP, qemu.APPS_IP);
  assert.deepEqual([CONTROL_PORT, ...DATA_PORTS], qemu.APPS_PORTS);
});

test('every system with an Apps drive is a guests.js system the bot knows; TempleOS has none', () => {
  const all = guests.systems();
  for (const sys of driveSystems()) {
    assert.ok(Object.hasOwn(all, sys), sys);
    assert.ok(Object.hasOwn(OS_LABEL, sys), sys);
  }
  assert.deepEqual(driveSystems(), ['vista', 'xp', 'win98', 'win10', 'android', 'tinycore', 'ubuntu']);
  assert.ok(Machines);
});

test('what a program runs on: its platform, its arch, and the versions between min and max', () => {
  const win = { platform: 'windows' };
  const [vista, xp, win98, win10, android, ubuntu] = ['vista', 'xp', 'win98', 'win10', 'android', 'ubuntu'].map((id) => systemOf(id));
  assert.ok([vista, xp, win98, win10].every((s) => fits(win, s)), 'a plain Windows program: every Windows');
  assert.ok(!fits(win, android) && !fits(win, ubuntu));
  assert.deepEqual([vista, xp, win98, win10].map((s) => fits({ ...win, runs: { arch: 'x86_64' } }, s)), [false, false, false, true], '64-bit: only 64-bit Windows');
  assert.deepEqual([vista, xp, win98, win10].map((s) => fits({ ...win, runs: { arch: 'x86' } }, s)), [true, true, true, false], '16-bit or a 32-bit twin: only 32-bit Windows');
  assert.deepEqual([vista, xp, win98, win10].map((s) => fits({ ...win, runs: { min: '5.1' } }, s)), [true, true, false, true], 'XP and up');
  assert.deepEqual([vista, xp, win98, win10].map((s) => fits({ ...win, runs: { max: '4.90' } }, s)), [false, false, true, false], '98 and ME only');
  assert.ok(fits({ platform: 'music' }, android) && fits({ platform: 'pictures' }, ubuntu), 'songs and pictures: everyone');
  assert.ok(!fits({ platform: 'music' }, systemOf('templeos')), 'no Apps drive at all');
});

test('config/catalogue.js passes the share and the bot', async () => {
  const snap = snapshot(await import('../../config/catalogue.js'));
  assert.ok(snap.settings.cacheMaxMB > 0);
  const cfg = await new ConfigStore().load();
  assert.ok(Array.isArray(cfg.catalogue));
});

test('the fixture catalogue passes the bot too', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apps-cfg-'));
  try {
    const root = new URL('../../config/', import.meta.url).pathname;
    for (const f of ['limits.js', 'aliases.js', 'words.txt', 'settings.js', 'systems.js', 'hardware.js']) {
      await writeFile(join(dir, f), await import('node:fs/promises').then((m) => m.readFile(join(root, f))));
    }
    await catalogueFile(dir);
    const cfg = await new ConfigStore(dir).load();
    assert.equal(cfg.catalogue.length, entries.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('bad entries are refused with the field named', () => {
  const good = entries[0];
  const bad = {
    'id': { id: 'Tool' },
    'platform': { platform: 'dos' },
    'os': { os: ['xp'] },
    'runs': { runs: { arch: 'arm' } },
    'runs ': { runs: { min: 'XP' } },
    'runs  ': { runs: ['xp'] },
    'filename': { filename: '../x.exe' },
    'filename ': { filename: 'a b.exe' },
    'filename  ': { filename: 'x\\y.exe' },
    'url': { url: 'http://example.org/x.exe' },
    'url ': { url: 'https://user:pw@example.org/x.exe' },
    'sha256': { sha256: 'abc' },
    'size': { size: 0 },
    'date': { date: '2020-13-45' },
  };
  for (const [field, change] of Object.entries(bad)) {
    assert.throws(() => checkCatalogue([{ ...good, ...change }]), new RegExp(`\\.${field.trim()} `), field);
  }
  assert.throws(() => checkCatalogue([good, { ...good, id: 'other', filename: 'TOOL-1.0.EXE' }]), /filename repeats/);
  assert.throws(() => checkCatalogue([good, { ...good }]), /id repeats/);
  assert.doesNotThrow(() => checkCatalogue([good, { ...good, id: 'apk', platform: 'android', runs: undefined, filename: 'tool-1.0.exe' }]));
  assert.throws(() => snapshot({ default: [], share: { cacheMaxMB: -1 } }), /share.cacheMaxMB/);
  assert.throws(() => snapshot({ default: [], share: { cacheMB: 1 } }), /not a known setting/);
});

test('the store reloads a changed catalogue and keeps the old one when the new one is broken', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apps-store-'));
  try {
    const file = await catalogueFile(dir, entries.slice(0, 2));
    const logs = [];
    const store = new CatalogueStore(file, { everyMs: 0, log: (m) => logs.push(m) });
    assert.equal((await store.load()).entries.length, 2);
    await catalogueFile(dir, entries.slice(0, 3));
    assert.equal((await store.get()).entries.length, 3);
    await writeFile(file, 'export default [{ id: "broken" }];\n');
    assert.equal((await store.get()).entries.length, 3);
    assert.ok(logs.some((l) => /not reloaded: catalogue\[0\]\.name/.test(l)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('paths: dots stop at the root; anything odd names nothing', () => {
  assert.deepEqual(segments('/', '../../..'), []);
  assert.deepEqual(segments('/windows', '..'), []);
  assert.deepEqual(segments('/windows', 'x.exe'), ['windows', 'x.exe']);
  assert.deepEqual(segments('/', '//windows//./x.exe'), ['windows', 'x.exe']);
  assert.deepEqual(segments('/', '/a/b/c'), ['a', 'b', 'c']);
  assert.equal(segments('/', '/a/b/c/d'), null);
  assert.equal(segments('/', 'a\0b'), null);
  assert.equal(segments('/', 'a\nb'), null);
  assert.equal(segments('/', 'café'), null);
  assert.equal(segments('/', 'a'.repeat(256)), null);
  assert.deepEqual(segments('/', '..\\..\\etc'), ['..\\..\\etc']);
  assert.deepEqual(segments('/', '%2e%2e'), ['%2e%2e']);
  const tree = treeFor(snapshot({ default: entries }), makeView('xp'));
  assert.equal(resolve(tree, '/', '/windows/programs/tool-1.0.exe').path, '/windows/programs/tool-1.0.exe');
  assert.equal(resolve(tree, '/', 'WINDOWS/Programs/Tool-1.0.exe').path, '/windows/programs/tool-1.0.exe');
  assert.equal(resolve(tree, '/windows', 'programs').path, '/windows/programs');
  assert.equal(resolve(tree, '/', '/windows/programs/tool-1.0.exe/'), null);
  assert.equal(resolve(tree, '/', '/windows/programs/tool-1.0.exe/x'), null);
  assert.equal(resolve(tree, '/', '/windows/tool-1.0.exe'), null);
  assert.equal(resolve(tree, '/', '/windows/programs/Retro98.exe'), null);
  assert.equal(resolve(tree, '/', '/windows/games'), null);
  assert.equal(resolve(tree, '/', '/android'), null);
  assert.deepEqual(listing(tree, '/windows/programs', 't*').map((n) => n.name), ['tool-1.0.exe']);
  assert.deepEqual(listing(tree, '/', '/windows/programs/?ad.exe').map((n) => n.name), ['bad.exe']);
  assert.equal(listing(tree, '/', '/nowhere/*'), null);
  assert.equal(stripListOptions('-la /windows'), '/windows');
  assert.equal(stripListOptions('-a'), '');
  assert.equal(stripListOptions('-a -l'), '');
});

test('folders by kind: games and programs per entry, music and pictures for every system, each only when it has something', () => {
  const { folder: _, ...plain } = entries[0];
  const { runs: __, ...any } = plain;
  const song = { ...any, id: 'song', platform: 'music', filename: 'Artist-Song.mp3' };
  const pic = { ...any, id: 'pic', platform: 'pictures', filename: 'Sea_Sunset.jpg' };
  assert.doesNotThrow(() => checkCatalogue([...entries, song, pic]));
  assert.doesNotThrow(() => checkCatalogue([song, { ...pic, filename: 'Artist-Song.mp3' }]));
  for (const shared of [song, pic]) {
    assert.throws(() => checkCatalogue([{ ...shared, runs: { arch: 'x86' } }]), /\.runs /);
    assert.throws(() => checkCatalogue([{ ...shared, folder: 'games' }]), /\.folder /);
    assert.throws(() => checkCatalogue([{ ...plain, folder: shared.platform }]), /\.folder /);
  }
  assert.throws(() => checkCatalogue([{ ...song, folder: 'pictures' }]), /\.folder /);
  assert.throws(() => checkCatalogue([{ ...pic, folder: 'music' }]), /\.folder /);
  assert.throws(() => checkCatalogue([pic, { ...pic, id: 'pic2', filename: 'SEA_SUNSET.JPG' }]), /filename repeats/);
  assert.throws(() => checkCatalogue([plain]), /\.folder /);
  assert.throws(() => checkCatalogue([{ ...entries[0], os: ['android'] }]), /\.os /);
  const game = { ...entries[0], id: 'g', folder: 'games', filename: 'g.exe' };
  const snap = snapshot({ default: [...entries, song, pic, game] });
  for (const sys of driveSystems()) {
    const tree = treeFor(snap, makeView(sys));
    const top = platformOf(systemOf(sys));
    assert.deepEqual(tree.root.list.map((d) => d.name), [top], sys);
    assert.equal(resolve(tree, '/', `/${top}/music/artist-song.mp3`).path, `/${top}/music/Artist-Song.mp3`, sys);
    assert.equal(resolve(tree, '/', `/${top}/pictures/sea_sunset.jpg`).path, `/${top}/pictures/Sea_Sunset.jpg`, sys);
    assert.equal(resolve(tree, '/', `/${top}/music/Sea_Sunset.jpg`), null, sys);
  }
  const xp = treeFor(snap, makeView('xp'));
  assert.deepEqual(listing(xp, '/', '/windows').map((d) => d.name), ['games', 'music', 'pictures', 'programs']);
  assert.deepEqual(listing(xp, '/', '/windows/games').map((d) => d.name), ['g.exe']);
  assert.deepEqual(listing(xp, '/', '/windows/pictures').map((d) => d.name), ['Sea_Sunset.jpg']);
  const flat = treeFor(snap, makeView(null));
  assert.ok(resolve(flat, '/', '/windows/music/Artist-Song.mp3') && resolve(flat, '/', '/android/music/Artist-Song.mp3'));
  assert.ok(resolve(flat, '/', '/windows/pictures/Sea_Sunset.jpg') && resolve(flat, '/', '/android/pictures/Sea_Sunset.jpg'));
  const quiet = treeFor(snapshot({ default: [...entries, { ...game, runs: { arch: 'x86_64' } }] }), makeView('vista'));
  assert.deepEqual(listing(quiet, '/', '/windows').map((d) => d.name), ['programs']);
  assert.equal(resolve(quiet, '/', '/windows/music'), null);
  assert.equal(resolve(quiet, '/', '/windows/pictures'), null);
  const onlyPics = treeFor(snapshot({ default: [pic] }), makeView('android'));
  assert.deepEqual(listing(onlyPics, '/', '/android').map((d) => d.name), ['pictures']);
});
