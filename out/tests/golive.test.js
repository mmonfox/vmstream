import { test } from 'node:test';
import assert from 'node:assert/strict';
import { postData, censor, checkConfig, publishTarget, dualArgv } from '../golive.js';

const ANSWER = {
  meta: { schema_version: '2025-01-25', service: 'IVS', config_id: '0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f' },
  status: { result: 'warning', html_en_us: 'Heads Up: Your current GPU (NVIDIA GeForce GTX 1060) is <b>not optimal</b>.' },
  ingest_endpoints: [
    { protocol: 'RTMP', url_template: 'rtmp://ingest.global-contribute.live-video.net/app/{stream_key}', authentication: 'live_KEY' },
    { protocol: 'RTMPS', url_template: 'rtmps://ingest.global-contribute.live-video.net/app/{stream_key}', authentication: 'live_KEY' },
  ],
  encoder_configurations: [
    { type: 'obs_nvenc_h264_tex', width: 1920, height: 1080, framerate: { numerator: 60, denominator: 1 }, gpu_scale_type: 'OBS_SCALE_BICUBIC', canvas_index: 0,
      settings: { bitrate: 6000, bf: 3, keyint_sec: 2, lookahead: true, preset: 'p6', profile: 'high', rate_control: 'CBR', multipass: 'qres' } },
    { type: 'obs_nvenc_h264_tex', width: 640, height: 360, framerate: { numerator: 30, denominator: 1 }, gpu_scale_type: 'OBS_SCALE_BILINEAR', canvas_index: 0,
      settings: { bitrate: 500, bf: 3, keyint_sec: 2, preset: 'p5', profile: 'main', rate_control: 'CBR' } },
    { type: 'obs_nvenc_h264_tex', width: 1080, height: 1920, framerate: { numerator: 60, denominator: 1 }, gpu_scale_type: 'OBS_SCALE_BICUBIC', canvas_index: 1,
      settings: { bitrate: 5000, bf: 3, keyint_sec: 2, preset: 'p4', profile: 'high', rate_control: 'CBR' } },
    { type: 'obs_nvenc_h264_tex', width: 360, height: 640, framerate: { numerator: 30, denominator: 1 }, gpu_scale_type: 'OBS_SCALE_BILINEAR', canvas_index: 1,
      settings: { bitrate: 500, bf: 3, keyint_sec: 2, preset: 'p5', profile: 'main', rate_control: 'CBR' } },
  ],
  audio_configurations: { live: [{ codec: 'aac', track_id: 1, channels: 2, settings: { bitrate: 160 } }] },
};

test('the request names both canvases, and the key never shows in what is logged', () => {
  const body = postData({ key: 'live_KEY', client: { name: 'vmstream', version: '1' }, capabilities: {}, maxVideoTracks: 4,
    canvases: [{ width: 1920, height: 1080, fps: [60, 1] }, { width: 1080, height: 1920, fps: [60, 1] }] });
  assert.equal(body.authentication, 'live_KEY');
  assert.deepEqual(body.preferences.canvases.map((c) => [c.width, c.height, c.framerate.numerator]), [[1920, 1080, 60], [1080, 1920, 60]]);
  assert.ok(!JSON.stringify(censor(body)).includes('live_KEY'));
  assert.ok(!JSON.stringify(censor(ANSWER)).includes('live_KEY'));
});

test('an answer maps to tracks in order; an error answer is final; the publish name carries the config id', () => {
  const c = checkConfig(ANSWER, { canvases: 2 });
  assert.match(c.warning, /not optimal/);
  assert.deepEqual(c.tracks.map((t) => [t.canvas, t.width, t.height, t.kbps]), [[0, 1920, 1080, 6000], [0, 640, 360, 500], [1, 1080, 1920, 5000], [1, 360, 640, 500]]);
  assert.throws(() => checkConfig({ ...ANSWER, status: { result: 'error', html_en_us: 'at least 2 tracks per canvas' }, encoder_configurations: [] }, { canvases: 2 }),
    (e) => /2 tracks per canvas/.test(e.message) && e.fallback === false);
  assert.throws(() => checkConfig({ ...ANSWER, encoder_configurations: [{ ...ANSWER.encoder_configurations[0], canvas_index: 2 }] }, { canvases: 2 }), /canvas_index 2/);
  assert.deepEqual(publishTarget(c, 'live_KEY', { rtmps: false }),
    { url: 'rtmp://ingest.global-contribute.live-video.net/app', name: 'live_KEY?clientConfigId=0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f' });
});

test('our own encodes are copied as the big tracks; only the small ones are scaled and encoded, keyframes from the source', () => {
  const c = checkConfig(ANSWER, { canvases: 2 });
  const a = dualArgv(c, [{ url: 'rtsp://h', width: 1920, height: 1080, fps: 60 }, { url: 'rtsp://v', width: 1080, height: 1920, fps: 60 }]);
  const at = (flag) => a[a.indexOf(flag) + 1];
  assert.deepEqual(a.filter((x, i) => a[i - 1] === '-map'), ['0:v:0', '[v1]', '1:v:0', '[v3]', '0:a:0']);
  assert.equal(at('-c:v:0'), 'copy');
  assert.equal(at('-c:v:2'), 'copy');
  assert.equal(at('-c:v:1'), 'h264_nvenc');
  assert.equal(at('-b:v:1'), '500k');
  assert.equal(at('-force_key_frames:v:3'), 'source');
  assert.equal(at('-filter_complex'), '[0:v:0]scale_cuda=640:360:interp_algo=bilinear[v1];[1:v:0]scale_cuda=360:640:interp_algo=bilinear[v3]');
  assert.equal(at('-c:a'), 'copy');
  const b = dualArgv(c, [{ url: 'rtsp://h', width: 2560, height: 1440, fps: 60 }, { url: 'rtsp://v', width: 1080, height: 1920, fps: 60 }]);
  assert.equal(b[b.indexOf('-c:v:0') + 1], 'h264_nvenc');
});
