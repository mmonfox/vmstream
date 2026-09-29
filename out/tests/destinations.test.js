import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, chmod, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Destinations, readKey } from '../destinations.js';
import { checkOutputs, OUTPUTS_FILE } from '../config.js';

const REFERENCE = new URL('./reference-outputs.js', import.meta.url).pathname;

const shipped = (await import(REFERENCE)).default;
const sha = (s) => createHash('sha256').update(s).digest('hex');

const FAKE_PUSH = `
let s = ''; process.stdin.on('data', (d) => { s += d; }).on('end', () => {
  const c = JSON.parse(s);
  const h = require('node:crypto').createHash('sha256').update(c.key).digest('hex');
  setInterval(() => console.log(JSON.stringify({ state: 'live', keySha: h, input: c.input, url: c.url })), 50);
});`;

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-dest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keysDir = join(dir, 'keys');
  await writeFile(join(dir, 'push.cjs'), FAKE_PUSH);
  await import('node:fs/promises').then((f) => f.mkdir(keysDir, { mode: 0o700 }));
  const keys = { youtube: 'yt-abcd-efgh-ijkl-mnop', twitch: 'live_123456_twitchkeyXYZ' };
  for (const [n, k] of Object.entries(keys)) { await writeFile(join(keysDir, n), `${k}\n`); await chmod(join(keysDir, n), 0o600); }
  let cfg = checkOutputs(structuredClone(shipped));
  const relay = { readUrl: (p, who) => `rtsp://127.0.0.1:8554/${p}?reader=${who}` };
  const ctx = () => ({ cfg, relay, keysDir, pushScript: join(dir, 'push.cjs'),
    tools: { node: process.execPath, ffmpeg: '/bin/false' }, env: { PATH: '/run/current-system/sw/bin', HOME: dir } });
  const dests = new Destinations(ctx);
  t.after(() => dests.stopAll());
  const set = (mutate) => { const c = structuredClone(shipped); mutate(c); cfg = checkOutputs(c); };
  const live = async (name) => {
    for (let i = 0; i < 100; i++) {
      const s = dests.snapshot()[name];
      if (s.state === 'live') return s;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`${name} never went live: ${JSON.stringify(dests.snapshot()[name])}`);
  };
  return { dir, keysDir, keys, dests, set, live };
}

test('key files: must exist, be private, and hold one line', async (t) => {
  const { keysDir } = await setup(t);
  assert.deepEqual(readKey(keysDir, 'youtube'), { key: 'yt-abcd-efgh-ijkl-mnop' });
  assert.match(readKey(keysDir, 'nope').problem, /no key file/);
  await chmod(join(keysDir, 'twitch'), 0o644);
  assert.match(readKey(keysDir, 'twitch').problem, /chmod 600/);
  await writeFile(join(keysDir, 'two'), 'a b\n', { mode: 0o600 });
  assert.match(readKey(keysDir, 'two').problem, /one line/);
});

test('adding or removing a destination starts or stops only that one', async (t) => {
  const { dests, set, live, keys } = await setup(t);
  set((c) => { c.destinations.youtube.enabled = true; });
  assert.deepEqual(await dests.apply(), { started: ['youtube'], stopped: [], restarted: [] });
  await live('youtube');
  const ytPid = dests.snapshot().youtube.pid;
  const ytLine = dests.running.get('youtube').live;
  assert.equal(ytLine.keySha, sha(keys.youtube), 'the key arrived on stdin');
  assert.equal(ytLine.url, 'rtmps://a.rtmps.youtube.com:443/live2');
  assert.match(ytLine.input, /\/main\?reader=dest:youtube$/);
  const cmdline = await readFile(`/proc/${ytPid}/cmdline`, 'utf8');
  const environ = await readFile(`/proc/${ytPid}/environ`, 'utf8');
  assert.ok(!cmdline.includes(keys.youtube) && !environ.includes(keys.youtube), 'key not in argv or env');
  assert.ok(!JSON.stringify(dests.snapshot()).includes(keys.youtube), 'key not in status');

  set((c) => { c.destinations.youtube.enabled = true; c.destinations.twitch.enabled = true; });
  assert.deepEqual(await dests.apply(), { started: ['twitch'], stopped: [], restarted: [] });
  await live('twitch');
  assert.equal(dests.snapshot().youtube.pid, ytPid, 'youtube kept streaming');
  assert.equal(dests.running.get('twitch').live.keySha, sha(keys.twitch));

  set((c) => { c.destinations.youtube.enabled = true; });
  assert.deepEqual(await dests.apply(), { started: [], stopped: ['twitch'], restarted: [] });
  assert.equal(dests.snapshot().twitch.state, 'off');
  assert.equal(dests.snapshot().youtube.pid, ytPid, 'youtube still untouched');

  set((c) => { c.destinations.youtube.enabled = true; c.destinations.youtube.url = 'rtmps://b.rtmps.youtube.com:443/live2'; });
  assert.deepEqual(await dests.apply(), { started: [], stopped: [], restarted: ['youtube'] });
  await live('youtube');
  assert.notEqual(dests.snapshot().youtube.pid, ytPid, 'a changed destination restarts');
  assert.deepEqual(await dests.apply(), { started: [], stopped: [], restarted: [] }, 'apply is idempotent');
});

test('a missing key keeps that destination waiting without touching the others', async (t) => {
  const { dests, set, live, keysDir, keys } = await setup(t);
  set((c) => { c.destinations.youtube.enabled = true; c.destinations.twitch.enabled = true; c.destinations.twitch.key = 'twitch-later'; });
  await dests.apply();
  await live('youtube');
  await new Promise((r) => setTimeout(r, 100));
  const tw = dests.snapshot().twitch;
  assert.equal(tw.state, 'no-key');
  assert.match(tw.lastError, /no key file .*twitch-later/);
  await writeFile(join(keysDir, 'twitch-later'), `${keys.twitch}\n`, { mode: 0o600 });
  await live('twitch');
});

test('a destination that drops is restarted with backoff', async (t) => {
  const { dests, set, live } = await setup(t);
  set((c) => { c.destinations.youtube.enabled = true; });
  await dests.apply();
  const first = (await live('youtube')).pid;
  process.kill(first, 'SIGKILL');
  for (let i = 0; i < 100; i++) {
    const s = dests.snapshot().youtube;
    if (s.pid && s.pid !== first && s.state === 'live') break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const s = dests.snapshot().youtube;
  assert.equal(s.state, 'live');
  assert.equal(s.restarts, 1);
});
