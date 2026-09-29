import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, symlink, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { BotHost, BOT_DIR } from '../../core/botloader.js';
import { CONFIG_DIR } from '../../bot/config.js';
import { FakeStage, FakeActions, FakeModeration } from '../../bot/tests/fakes.js';

const MIN = 60_000;

class SlowGuest {
  calls = [];
  active = 0;
  most = 0;
  #gate = null;

  block() {
    let release;
    this.#gate = new Promise((r) => { release = r; });
    return () => { this.#gate = null; release(); };
  }

  async #did(call) {
    this.active += 1;
    this.most = Math.max(this.most, this.active);
    this.calls.push(call);
    try { await this.#gate; } finally { this.active -= 1; }
  }

  tap(keys) { return this.#did(['tap', ...keys]); }
  keyDown(k) { return this.#did(['down', k]); }
  keyUp(k) { return this.#did(['up', k]); }
  typeChar(ch) { return this.#did(['char', ch]); }
  click(...a) { return this.#did(['click', ...a]); }
  drag(...a) { return this.#did(['drag', ...a]); }
  move(...a) { return this.#did(['move', ...a]); }
  scroll(n) { return this.#did(['scroll', n]); }
  async press() { return true; }
  screen() { return [1024, 768]; }
}

async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function rig(t) {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-botreload-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const botDir = join(dir, 'bot');
  await cp(BOT_DIR, botDir, { recursive: true, filter: (src) => !src.includes(`${sep}tests`) });
  for (const d of ['config', 'stage']) await symlink(join(BOT_DIR, '..', d), join(dir, d));
  const clock = { t: 0, now() { return this.t; }, async sleep(ms) { this.t += ms; } };
  const stage = new FakeStage();
  const actions = new FakeActions();
  const guest = new SlowGuest();
  const statuses = [];
  const state = {};
  const host = await new BotHost({
    botDir, configDir: CONFIG_DIR, state, onStatus: (s) => statuses.push(s),
    ports: { stage, actions, moderation: new FakeModeration(), clock, guests: { 1: guest, 2: new SlowGuest() }, onError: (e) => { throw e; } },
  }).start();
  const ac = new AbortController();
  const running = host.run(ac.signal);
  t.after(async () => { host.stop(); ac.abort(); await running; });
  const say = (id, text, extra = {}) => host.handle({ platform: 'youtube', channelId: id, rawName: id, text, ts: clock.t, isMod: false, isOwner: false, ...extra });
  const patch = async (file, from, to) => {
    const f = join(botDir, file);
    const s = await readFile(f, 'utf8');
    assert.ok(s.includes(from), `${file} has ${from}`);
    await writeFile(f, s.replace(from, to));
  };
  return { botDir, clock, stage, actions, guest, statuses, state, host, say, patch };
}

test('new bot code takes over with the queue, the vote, names and strikes intact', async (t) => {
  const r = await rig(t);
  for (const who of ['ann', 'bob', 'cat']) r.say(who, '!keys');
  r.clock.t = 6 * MIN;

  const release = r.guest.block();
  t.after(release);
  const annLine = r.say('ann', '!k a')[0];
  await until(() => r.state.arbiters[1].current?.who === 'youtube:ann');
  const bobLine = r.say('bob', '!k b')[0];
  assert.equal(r.say('cat', '!reset')[0].detail, 'vote #1 · needs 3');
  assert.equal(r.say('bob', '!t idiot')[0].detail, 'blocked word, not typed (1 of 3)');
  assert.match(r.say('bob', '!smash a 50')[0].detail, /^not a command/);

  await r.patch('turns.js', 'const budget = limits.ceilings.commandMs;', 'const budget = Math.min(limits.ceilings.commandMs, 1000); // a ceiling in code');
  await r.patch('parser.js', 'const w = word.toLowerCase();', "const w = { smash: 'repeat' }[word.toLowerCase()] ?? word.toLowerCase();");
  await r.patch('arbiter.js', "detail: [...notes, ...(item.info ?? [])].join(', ')", "detail: [...notes, ...(item.info ?? []), 'v2'].join(', ')");
  const old = r.host.gate;
  const res = await r.host.reload();
  assert.deepEqual(res, { ok: true, changed: true });
  assert.notEqual(r.host.gate, old);
  assert.match(r.statuses.at(-1), /^bot code reloaded · [0-9a-f]{8}$/);

  const g = r.host.gate;
  assert.equal(r.state.arbiters[1].current.who, 'youtube:ann', "ann's turn is still running, on the old code");
  assert.deepEqual(r.state.arbiters[1].queue.items.map((it) => it.cmd.raw), ['!k b']);
  assert.deepEqual([...g.votes.get(1).yes.values()], ['cat']);
  assert.equal(g.people.get('youtube:bob').name, 'bob');
  assert.equal(g.people.get('youtube:bob').strikes.length, 1);
  assert.equal(r.say('bob', '!t stupid')[0].detail, 'blocked word, not typed (2 of 3)', 'strikes carry on counting');

  const line = r.say('bob', '!smash a 50')[0];
  assert.equal(line.state, 'waiting');
  const smash = r.state.arbiters[1].queue.items.find((it) => it.cmd.raw === '!smash a 50');
  assert.equal(smash.cmd.verb, 'repeat');
  assert.ok(smash.notes.includes('cut to 1 s'), smash.notes.join());
  assert.equal(smash.units.length, 20);

  release();
  await until(() => r.guest.calls.length >= 22);
  assert.deepEqual(r.guest.calls.slice(0, 3), [['tap', 'a'], ['tap', 'b'], ['tap', 'a']]);
  assert.equal(r.guest.most, 1);
  await until(() => r.stage.lines.get(line.id).state === 'adjusted');
  assert.equal(r.stage.lines.get(annLine.id).detail, '', "ann's turn finished on the old code");
  assert.equal(r.stage.lines.get(bobLine.id).detail, 'v2', "bob's ran on the new code");
  assert.equal(r.stage.lines.get(line.id).detail, 'cut to 1 s, v2');
  r.say('ann', '!yes 1');
  r.say('bob', '!yes 1');
  assert.deepEqual(r.actions.changes.at(-1), { kind: 'reset', vm: 1, os: 'vista' }, 'the vote from before the reload passes');
});

test('bot code that breaks is refused and the old code keeps running', async (t) => {
  const r = await rig(t);
  const good = r.host.gate;
  await r.patch('parser.js', 'export function parse(message, cfg, ctx = {}) {', 'export function parse(message, cfg, ctx = {}) {{');
  let res = await r.host.reload();
  assert.equal(res.ok, false);
  assert.match(r.statuses.at(-1), /^bot code refused · .* · the old code keeps running$/);
  assert.equal(r.host.gate, good);
  assert.equal(r.say('ann', '!keys')[0].state, 'ok', 'chat still works');

  await r.patch('parser.js', 'export function parse(message, cfg, ctx = {}) {{', "export function parse(message, cfg, ctx = {}) { if (String(message).includes('!k')) throw new Error('boom');");
  res = await r.host.reload();
  assert.equal(res.ok, false, 'the self-check catches a gate that throws');
  assert.match(r.statuses.at(-1), /refused · boom/);
  assert.equal(r.host.gate, good);

  await r.patch('index.js', "export { upgradeState } from './state.js';", '');
  await r.patch('parser.js', "if (String(message).includes('!k')) throw new Error('boom');", '');
  res = await r.host.reload();
  assert.match(String(res.error?.message), /doesn't export upgradeState/);
  assert.equal(r.host.gate, good);
});

test('a change to a file in bot/ reloads by itself', async (t) => {
  const r = await rig(t);
  const stop = r.host.watch({ debounceMs: 20 });
  t.after(stop);
  const before = r.host.version;
  await r.patch('lines.js', "import { ordinal } from './textfold.js';", "import { ordinal } from './textfold.js';\n");
  await until(() => r.host.version !== before);
  assert.match(r.statuses.at(-1), /^bot code reloaded/);
});
