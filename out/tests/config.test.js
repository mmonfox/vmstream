import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OutputsConfig, OUTPUTS_FILE, checkOutputs, activeProfiles, bits } from '../config.js';

const REFERENCE = new URL('./reference-outputs.js', import.meta.url).pathname;

const shipped = (await import(REFERENCE)).default;
const clone = () => structuredClone(shipped);

test('the live outputs config is valid, and its dual-format destination names a vertical profile', async () => {
  const live = checkOutputs((await import(OUTPUTS_FILE)).default);
  for (const d of Object.values(live.destinations)) if (d.dualFormat) assert.equal(live.profiles[d.dualFormat].source, 'vertical');
});

test('the reference outputs config is valid, and nothing goes live by default', async () => {
  const cfg = await new OutputsConfig(REFERENCE).load();
  assert.equal(cfg.stage.width, 2560);
  assert.equal(cfg.profiles.main.from, undefined);
  assert.equal(cfg.profiles.twitch1080.from, 'main');
  for (const d of Object.values(cfg.destinations)) assert.equal(d.enabled, false);
  assert.ok(Object.isFrozen(cfg.profiles.main));
  assert.deepEqual([...activeProfiles(cfg)], ['main'], 'only the renderer profile runs with no destination on');
});

test('YouTube profile: 1440p60, 16 to 24 Mbps, keyframe every 2 s; Twitch 1080p60, 6 to 8 Mbps', () => {
  const { main, twitch1080 } = shipped.profiles;
  assert.deepEqual([main.width, main.height, main.fps, main.keyframeS], [2560, 1440, 60, 2]);
  assert.ok(bits(main.bitrate) >= 16e6 && bits(main.bitrate) <= 24e6);
  assert.deepEqual([twitch1080.width, twitch1080.height, twitch1080.fps, twitch1080.keyframeS], [1920, 1080, 60, 2]);
  assert.ok(bits(twitch1080.bitrate) >= 6e6 && bits(twitch1080.bitrate) <= 8e6);
});

test('bits() reads rates', () => {
  assert.equal(bits('20M'), 20e6);
  assert.equal(bits('6.5M'), 6.5e6);
  assert.equal(bits('160k'), 160e3);
  assert.equal(bits(4000), 4000);
  assert.ok(Number.isNaN(bits('fast')));
});

test('an enabled destination turns on the scaled profile it uses', () => {
  const c = clone();
  c.destinations.twitch.enabled = true;
  assert.deepEqual([...activeProfiles(checkOutputs(c))].sort(), ['main', 'twitch1080']);
});

const refuse = (mutate, pattern) => {
  const c = clone();
  mutate(c);
  assert.throws(() => checkOutputs(c), pattern);
};

test('bad configs are refused with a useful message', () => {
  refuse((c) => { c.destinations.youtube.url = 'rtmps://a.rtmps.youtube.com/live2/abcd-efgh'; }, /without the key/);
  refuse((c) => { c.destinations.youtube.url = 'rtmp://x/live2?key=abc'; }, /must not carry a key/);
  refuse((c) => { c.destinations.youtube.url = 'https://youtube.com/'; }, /rtmp/);
  refuse((c) => { c.destinations.youtube.key = '../../etc/passwd'; }, /key file name/);
  refuse((c) => { c.destinations.youtube.profile = 'nope'; }, /names no profile/);
  refuse((c) => { c.profiles.main.width = 1920; }, /must be 2560x1440@60 like the stage/);
  refuse((c) => { c.profiles.twitch1080.from = 'nope'; }, /names no profile/);
  refuse((c) => { c.profiles.other = { ...c.profiles.twitch1080, from: 'twitch1080' }; }, /itself scaled/);
  refuse((c) => { c.profiles.main.bitrate = 'lots'; }, /bit rate/);
  refuse((c) => { c.profiles.main.colour = 'blue'; }, /not a known setting/);
  refuse((c) => { c.stage.url = 'https://example.com/'; }, /this machine/);
  refuse((c) => { c.relay = { ...c.relay, hls: c.relay.rtsp }; }, /ports must all differ/);
  refuse((c) => { c.audio.source = 'pulse:$(rm -rf ~)'; }, /audio.source/);
  refuse((c) => { c.audio.source = 'fifo:relative/mix.pcm'; }, /audio.source/);
  refuse((c) => { c.audio.source = 'fifo:/'; }, /audio.source/);
  refuse((c) => { c.audio.source = 'mixed'; }, /audio.source/);
  refuse((c) => { c.audio = { source: 'mix', sampleRate: 44100, channels: 2 }; }, /'mix' is 48000 Hz, 2 channels/);
});

test("the guests' sound: 'mix' ships, and any FIFO by absolute path", () => {
  assert.equal(shipped.audio.source, 'mix');
  const c = clone();
  c.audio = { source: 'fifo:/run/user/1000/some/sound.pcm', sampleRate: 44100, channels: 1 };
  assert.equal(checkOutputs(c).audio.source, 'fifo:/run/user/1000/some/sound.pcm');
});

test('hot reload: re-imported by content hash; a broken edit is refused and the old config stays', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-out-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'outputs.js');
  const text = await readFile(REFERENCE, 'utf8');
  await writeFile(file, text);
  const oc = new OutputsConfig(file);
  const first = await oc.load();
  const changes = [], errors = [];
  oc.on('change', (next, prev) => changes.push([next, prev]));
  oc.on('error', (e) => errors.push(e));

  assert.deepEqual(await oc.reload(), { changed: false });
  await writeFile(file, text.replace("      enabled: false,\n      profile: 'twitch1080'", "      enabled: true,\n      profile: 'twitch1080'"));
  assert.equal((await oc.reload()).changed, true);
  assert.equal(changes.length, 1);
  assert.equal(changes[0][1], first);
  assert.equal(oc.current.destinations.twitch.enabled, true);

  const good = oc.current;
  await writeFile(file, text.replace("bitrate: '20M'", "bitrate: 'much'"));
  const r = await oc.reload();
  assert.equal(r.changed, false);
  assert.match(r.error.message, /bit rate/);
  assert.equal(errors.length, 1);
  assert.equal(oc.current, good, 'old config stays');
  assert.deepEqual(await oc.reload(), { changed: false }, 'the same broken bytes are not retried');

  await writeFile(file, text);
  assert.equal((await oc.reload()).changed, true, 'going back to earlier bytes is a change');
  assert.equal(oc.current.destinations.twitch.enabled, false);
});

test('a stage URL override applies through transform', async () => {
  const oc = new OutputsConfig(REFERENCE, { transform: (c) => ({ ...c, stage: { ...c.stage, url: 'file:///tmp/x.html' } }) });
  assert.equal((await oc.load()).stage.url, 'file:///tmp/x.html');
});

test('dual format: a vertical stage, its profile, and a destination that names it', () => {
  const c = clone();
  c.stageVertical = { url: 'http://127.0.0.1:8080/?page=vertical', width: 1080, height: 1920, fps: 60 };
  c.profiles.vertical = { ...c.profiles.twitch1080, from: undefined, source: 'vertical', width: 1080, height: 1920 };
  delete c.profiles.vertical.from;
  c.destinations.twitch = { ...c.destinations.twitch, profile: 'main', dualFormat: 'vertical' };
  const cfg = checkOutputs(c);
  assert.deepEqual([...activeProfiles(cfg)].sort(), ['main', 'vertical']);
  const refuse = (mutate, re) => { const x = structuredClone(c); mutate(x); assert.throws(() => checkOutputs(x), re); };
  refuse((x) => { delete x.stageVertical; }, /no stageVertical/);
  refuse((x) => { x.profiles.vertical.width = 1920; }, /1080x1920@60 like stageVertical/);
  refuse((x) => { x.destinations.twitch.dualFormat = 'main'; }, /source: vertical/);
  refuse((x) => { x.destinations.twitch.profile = 'twitch1080'; }, /copied as they are/);
  refuse((x) => { x.profiles.vertical.bframes = 2; }, /without B-frames/);
  refuse((x) => { x.profiles.twitch1080.source = 'vertical'; }, /only for a profile encoded from a renderer/);
});
