import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkOutputs, OUTPUTS_FILE } from '../config.js';
import { captureArgv, transcodeArgv, pipelineScript, audioInput, nvencOptions } from '../encoder.js';
import { mediamtxConfig, previewUrls, newToken } from '../relay.js';
import { serveStatus, fetchStatus, kbpsOf } from '../status.js';
import { summarise, decodeBars } from '../framecheck.js';
import { swayConfig, chromiumArgs } from '../renderer.js';

const REFERENCE = new URL('./reference-outputs.js', import.meta.url).pathname;

const cfg = checkOutputs((await import(REFERENCE)).default);
const ports = cfg.relay;

test('the YouTube profile encodes 1440p60 CBR 20 Mbps with a keyframe every 2 s, straight from capture', () => {
  const { wf, ff } = captureArgv(cfg.profiles.main, {
    wfRecorder: 'wf-recorder', ffmpeg: 'ffmpeg', output: 'HEADLESS-1', audio: cfg.audio, publishUrl: 'rtsp://x/main', pumpSocket: '/run/x/audio.sock',
  });
  const s = wf.join(' ');
  for (const part of ['-o HEADLESS-1', '-c h264_nvenc', '-r 60', '-p rc=cbr', '-p b=20000000', '-p g=120', '-p keyint_min=120', '-p profile=high']) {
    assert.ok(s.includes(part), part);
  }
  assert.ok(ff.includes('-c:v') && ff[ff.indexOf('-c:v') + 1] === 'copy', 'video is not touched again');
  assert.equal(ff.at(-1), 'rtsp://x/main');
});

test('the Twitch profile is scaled from main on the GPU and encoded once', () => {
  const a = transcodeArgv(cfg.profiles.twitch1080, cfg.profiles.main, { ffmpeg: 'ffmpeg', readUrl: 'rtsp://r/main', publishUrl: 'rtsp://w/twitch1080' }).join(' ');
  for (const part of ['-hwaccel cuda', 'scale_cuda=1920:1080', '-c:v h264_nvenc', '-b:v 6000000', '-g:v 120', '-rc:v cbr', '-c:a copy']) {
    assert.ok(a.includes(part), part);
  }
});

test('audio sources', () => {
  assert.deepEqual(audioInput({ source: 'silence', sampleRate: 48000, channels: 2 }).slice(-1), ['anullsrc=r=48000:cl=stereo']);
  assert.ok(audioInput({ source: 'tone', sampleRate: 48000, channels: 2 }).at(-1).startsWith('sine='));
  const pulse = audioInput({ source: 'pulse:vmstream-mix.monitor', sampleRate: 48000, channels: 2 });
  assert.deepEqual(pulse.slice(-2), ['-i', 'vmstream-mix.monitor']);
  assert.equal(pulse[pulse.indexOf('-f') + 1], 'pulse');
  assert.deepEqual(audioInput({ source: 'mix', sampleRate: 48000, channels: 2 }, '/run/x/audio.sock'),
    ['-thread_queue_size', '1024', '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'unix:/run/x/audio.sock']);
  assert.equal(audioInput({ source: 'fifo:/tmp/a.pcm', sampleRate: 44100, channels: 1 }, '/s').join(' '), '-thread_queue_size 1024 -f s16le -ar 44100 -ac 1 -i unix:/s');
  assert.throws(() => audioInput({ source: 'mix', sampleRate: 48000, channels: 2 }), /needs the audio pump/);
});

test('the capture pipeline script quotes every argument', () => {
  const s = pipelineScript(['wf', "it's"], ['ff', 'a b']);
  assert.ok(s.includes(`'wf' 'it'\\''s' | 'ff' 'a b'`));
  assert.ok(s.includes('kill 0'));
});

test('nvenc options: GOP from fps and keyframe interval', () => {
  const o = Object.fromEntries(nvencOptions({ ...cfg.profiles.main, fps: 30, keyframeS: 2 }));
  assert.equal(o.g, '60');
});

test('relay config: loopback only, token stored as a hash, API closed to browsers', () => {
  const token = newToken();
  const y = mediamtxConfig(ports, { token, previewOrigins: ['http://127.0.0.1:8080'] });
  assert.ok(!y.includes(token));
  assert.match(y, /pass: "sha256:[A-Za-z0-9+/=]{44}"/);
  for (const k of ['apiAddress', 'rtspAddress', 'hlsAddress', 'webrtcAddress', 'webrtcLocalUDPAddress', 'rtmpAddress']) {
    assert.match(y, new RegExp(`^${k}: 127\\.0\\.0\\.1:\\d+$`, 'm'), k);
  }
  assert.match(y, /^apiAllowOrigins: \[\]$/m);
  assert.match(y, /^hlsAllowOrigins: \["http:\/\/127.0.0.1:8080"\]$/m);
  assert.match(y, /^rtmp: no$/m);
  assert.match(y, /^srt: no$/m);
  assert.deepEqual(previewUrls(ports, 'main').webrtc, 'http://127.0.0.1:8889/main');
});

test('renderer: headless output the size of the stage; Chromium on that socket only, no TCP debugging port', () => {
  assert.match(swayConfig(cfg.stage), /output HEADLESS-1 mode --custom 2560x1440@60Hz/);
  const a = chromiumArgs({ ...cfg.stage, profileDir: '/tmp/p' });
  assert.ok(a.includes('--remote-debugging-pipe') && a.includes('--ozone-platform=wayland'));
  assert.ok(!a.some((x) => x.startsWith('--remote-debugging-port')));
  assert.ok(a.at(-1).startsWith('data:text/html,'), 'starts on the holding card, not an error page');
});

test('status is served on a private unix socket', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-status-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sock = join(dir, 'status.sock');
  let reloaded = 0;
  const close = await serveStatus(sock, { status: async () => ({ ok: 1 }), reloadStage: async () => { reloaded++; } });
  t.after(close);
  assert.deepEqual(await fetchStatus(sock), { ok: 1 });
  assert.deepEqual(await fetchStatus(sock, '/stage/reload', 'POST'), { ok: true });
  assert.equal(reloaded, 1);
  assert.equal(kbpsOf('20012.3kbits/s'), 20012);
});

test('frame check: steady frames, repeats and misses', () => {
  const run = (pairs) => summarise(pairs.map(([frame, slot], i) => ({ frame, slot, t: i / 60 })));
  assert.equal(run([[1, 10], [2, 11], [3, 12]]).steady, 100);
  const r = run([[1, 10], [1, 10], [3, 13], [4, 14]]);
  assert.equal(r.repeats, 1);
  assert.equal(r.missing, 2);
  const bars = Buffer.alloc(32);
  bars[15] = 255; bars[30] = 255;
  assert.deepEqual(decodeBars(bars), { frame: 1, slot: 2 });
});
