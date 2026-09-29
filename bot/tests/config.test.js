import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigStore, CONFIG_DIR } from '../config.js';
import { KEYS, typeable } from '../keys.js';
import { QCODE, charKeys } from '../../core/keys.js';
import { makeBot } from './fakes.js';

async function configCopy(t) {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-bot-'));
  await cp(CONFIG_DIR, dir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function change(dir, file, from, to) {
  const path = join(dir, file);
  const text = await readFile(path, 'utf8');
  assert.ok(text.includes(from), `${file} has ${from}`);
  await writeFile(path, text.replace(from, to));
}

test('the shipped config loads, frozen', async () => {
  const store = new ConfigStore();
  const cfg = await store.load();
  assert.equal(cfg.limits.rate.commands, 3);
  assert.equal(cfg.aliases.verbs.c, 'click');
  assert.ok(cfg.words.blocked.includes('idiot'));
  assert.ok(Object.isFrozen(cfg.limits.ceilings));
  assert.deepEqual(await store.reload(), { changed: false }, 'nothing changed');
});

test('a broken file is refused and the old config stays', async (t) => {
  const dir = await configCopy(t);
  const store = new ConfigStore(dir);
  const before = await store.load();

  await change(dir, 'limits.js', 'rate: { commands: 3,', 'rate: { commands: 3, bogus: 1,');
  let r = await store.reload();
  assert.equal(r.error.message, 'limits.rate.bogus is not a known setting');
  assert.equal(store.current, before);

  await change(dir, 'limits.js', 'bogus: 1,', 'bogus: 1,,, oops');
  r = await store.reload();
  assert.ok(r.error instanceof SyntaxError);
  assert.equal(store.current, before);

  await change(dir, 'aliases.js', "c: 'click'", "c: 'klick'");
  await change(dir, 'limits.js', 'bogus: 1,,, oops', '');
  r = await store.reload();
  assert.equal(r.error.message, "aliases.verbs.c points at unknown 'klick'");
});

test('a reload changes the rules and keeps the queue, the people and their names', async (t) => {
  const dir = await configCopy(t);
  const b = await makeBot({ dir });
  b.say('UCa', '!k a !k b', 'Ann ✨');
  const waiting = b.gate.arbiters.get(1).queue.items();
  assert.equal(waiting.length, 2);

  await change(dir, 'limits.js', 'queue: { maxWaiting: 2 }', 'queue: { maxWaiting: 3 }');
  await writeFile(join(dir, 'words.txt'), `${await readFile(join(dir, 'words.txt'), 'utf8')}\nbanana\n`);
  assert.deepEqual(await b.config.reload(), { changed: true });
  assert.equal(b.config.current.version, 2);

  assert.deepEqual(b.gate.arbiters.get(1).queue.items(), waiting, 'same items, untouched');
  assert.equal(b.gate.people.get('youtube:UCa').name, 'ann');
  b.clock.t += 7000;
  b.say('UCa', '!k c');
  assert.equal(b.gate.arbiters.get(1).queue.items().length, 3, 'the new limit applies at once');
  b.clock.t += 7000;
  assert.equal(b.say('UCa', '!t banana')[0].detail, 'blocked word, not typed (1 of 3)', 'the new word list too');
});

test('watch() picks up a change on its own', async (t) => {
  const dir = await configCopy(t);
  const store = new ConfigStore(dir);
  await store.load();
  const seen = new Promise((resolve) => {
    const stop = store.watch({ everyMs: 10, onChange: (cfg) => { stop(); resolve(cfg); } });
  });
  await change(dir, 'limits.js', 'turn: { sliceS: 3 }', 'turn: { sliceS: 4 }');
  assert.equal((await seen).limits.turn.sliceS, 4);
});

test("the bot's key names match core's key codes and typing", () => {
  for (const k of KEYS) assert.ok(QCODE[k], `${k} has a qcode`);
  for (let c = 0x20; c <= 0x7e; c++) {
    const ch = String.fromCharCode(c);
    assert.equal(typeable(ch), charKeys(ch) !== null, JSON.stringify(ch));
  }
  assert.equal(typeable('é'), false);
});

test('parking (limits.snapshots.parkMinutes): off as shipped, a whole number of minutes, and may be left out', async (t) => {
  const dir = await configCopy(t);
  const store = new ConfigStore(dir);
  assert.equal((await store.load()).limits.snapshots.parkMinutes, 0);
  await change(dir, 'limits.js', 'parkMinutes: 0,', 'parkMinutes: 15,');
  let r = await store.reload();
  assert.ok(!r.error);
  assert.equal(store.current.limits.snapshots.parkMinutes, 15);
  await change(dir, 'limits.js', 'parkMinutes: 15,', "parkMinutes: 'on',");
  r = await store.reload();
  assert.equal(r.error.message, 'limits.snapshots.parkMinutes must be a whole number, 0 or more');
  await change(dir, 'limits.js', "parkMinutes: 'on',", '');
  r = await store.reload();
  assert.ok(!r.error);
  assert.equal(store.current.limits.snapshots.parkMinutes, undefined);
});
