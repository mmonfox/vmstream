import os from 'node:os';
import { readFileSync, readdirSync } from 'node:fs';

export const GOLIVE_URL = 'https://ingest.twitch.tv/api/v3/GetClientConfiguration';
export const SCHEMA = '2025-01-25';

export function postData({ key, client, capabilities, canvases, audio = { rate: 48000, channels: 2 }, maxAggregateKbps = null, maxVideoTracks = null }) {
  if (!key || typeof key !== 'string') throw new Error('postData needs the stream key');
  if (!Array.isArray(canvases) || !canvases.length) throw new Error('postData needs at least one canvas');
  return {
    service: 'IVS',
    schema_version: SCHEMA,
    authentication: key,
    client: { name: client.name, version: client.version, supported_codecs: client.codecs ?? ['h264'] },
    capabilities,
    preferences: {
      maximum_aggregate_bitrate: maxAggregateKbps,
      maximum_video_tracks: maxVideoTracks,
      vod_track_audio: false,
      composition_gpu_index: 0,
      audio_samples_per_sec: audio.rate,
      audio_channels: audio.channels,
      audio_max_buffering_ms: 960,
      audio_fixed_buffering: false,
      canvases: canvases.map((c) => ({
        width: c.width, height: c.height, canvas_width: c.canvasWidth ?? c.width, canvas_height: c.canvasHeight ?? c.height,
        framerate: { numerator: c.fps[0], denominator: c.fps[1] ?? 1 },
      })),
    },
  };
}

export function censor(v) {
  if (Array.isArray(v)) return v.map(censor);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = k === 'authentication' && typeof x === 'string' && x ? 'CENSORED' : censor(x);
    return o;
  }
  return v;
}

const stripHtml = (s) => String(s ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

export async function fetchConfig(body, { url = GOLIVE_URL, fetchImpl = fetch, timeoutMs = 5000, canvases = 1 } = {}) {
  const fail = (msg, fallback = true) => Object.assign(new Error(msg), { fallback });
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
    });
  } catch (e) { throw fail(`config request failed: ${e.name === 'TimeoutError' ? 'timed out' : e.message}`); }
  const text = await res.text();
  if (res.status !== 200) throw fail(`config request answered HTTP ${res.status}`);
  let raw;
  try { raw = JSON.parse(text); } catch { throw fail('config answer is not JSON'); }
  return checkConfig(raw, { canvases });
}

const ENCODERS = [
  [/^(obs_nvenc_h264_tex|obs_nvenc_h264_soft|jim_nvenc|ffmpeg_nvenc|nvenc)$/, 'h264', 'nvenc'],
  [/^(obs_nvenc_hevc_tex|obs_nvenc_hevc_soft|jim_hevc_nvenc|ffmpeg_hevc_nvenc)$/, 'hevc', 'nvenc'],
  [/^(obs_nvenc_av1_tex|obs_nvenc_av1_soft|jim_av1_nvenc)$/, 'av1', 'nvenc'],
  [/^obs_x264$/, 'h264', 'x264'],
];

export function checkConfig(raw, { canvases = 1 } = {}) {
  const fail = (msg, fallback = true) => Object.assign(new Error(msg), { fallback });
  if (!raw || typeof raw !== 'object') throw fail('config answer is empty');
  const status = raw.status ?? null;
  let warning = null;
  if (status?.result === 'error') throw fail(`Twitch refused: ${stripHtml(status.html_en_us) || 'no reason given'}`, false);
  if (status?.result === 'warning') {
    warning = stripHtml(status.html_en_us) || 'warning without text';
    if (!raw.encoder_configurations?.length) throw fail(`Twitch warned: ${warning}`);
  } else if (status && status.result !== 'success') warning = `unknown status ${JSON.stringify(status.result)}`;

  const enc = raw.encoder_configurations;
  if (!Array.isArray(enc) || !enc.length) throw fail('config has no encoder configurations');
  if (enc.length > 10) throw fail(`config asks for ${enc.length} video tracks`);
  const tracks = enc.map((e, index) => {
    const kind = ENCODERS.find(([re]) => re.test(String(e.type)));
    if (!kind) throw fail(`track ${index}: encoder type ${JSON.stringify(e.type)} is not one we can map`);
    const canvas = e.canvas_index ?? 0;
    if (!Number.isInteger(canvas) || canvas < 0 || canvas >= canvases) throw fail(`track ${index}: canvas_index ${canvas} but we sent ${canvases} canvases`);
    const w = e.width, h = e.height;
    if (!(Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w <= 7680 && h <= 7680 && w % 2 === 0 && h % 2 === 0)) throw fail(`track ${index}: bad size ${w}x${h}`);
    const fr = e.framerate;
    if (!fr || !(fr.numerator > 0 && fr.denominator > 0)) throw fail(`track ${index}: no framerate`);
    const s = e.settings && typeof e.settings === 'object' ? e.settings : {};
    const kbps = Number(s.bitrate);
    if (!(kbps > 0 && kbps <= 100000)) throw fail(`track ${index}: bad bitrate ${s.bitrate}`);
    const rc = String(s.rate_control ?? 'CBR').toUpperCase();
    if (rc !== 'CBR') throw fail(`track ${index}: rate control ${rc}, only CBR is mapped`);
    return {
      index, canvas, codec: kind[1], family: kind[2], type: e.type, width: w, height: h,
      fps: [fr.numerator, fr.denominator], kbps,
      keyintS: Number(s.keyint_sec ?? 2), bframes: Number(s.bf ?? 0),
      preset: String(s.preset ?? s.preset2 ?? 'p5'), profile: String(s.profile ?? 'high').toLowerCase(), tune: s.tune ?? 'hq',
      lookahead: Boolean(s.lookahead), aq: Boolean(s.adaptive_quantization ?? s.psycho_aq), multipass: s.multipass ?? null,
      scale: String(e.gpu_scale_type ?? 'OBS_SCALE_BICUBIC'),
      interpolation: Array.isArray(e.bitrate_interpolation_points) ? e.bitrate_interpolation_points : null,
    };
  });
  const keyints = new Set(tracks.map((t) => t.keyintS));
  if (keyints.size !== 1) throw fail(`tracks ask for different keyframe intervals: ${[...keyints].join(', ')}`);
  const live = raw.audio_configurations?.live;
  if (!Array.isArray(live) || !live.length) throw fail('config has no audio configuration');
  const audio = live.map((a, index) => {
    if (String(a.codec).toLowerCase() !== 'aac') throw fail(`audio ${index}: codec ${a.codec}, only AAC is mapped`);
    return { index, codec: 'aac', channels: a.channels ?? 2, kbps: Number(a.settings?.bitrate ?? 160) };
  });
  const endpoints = (raw.ingest_endpoints ?? []).filter((x) => /^RTMPS?$/i.test(x.protocol ?? '') && typeof x.url_template === 'string');
  return {
    configId: String(raw.meta?.config_id ?? ''), schema: raw.meta?.schema_version ?? null, warning,
    tracks, audio, keyintS: [...keyints][0], endpoints,
  };
}

export function publishTarget(config, key, { ingestUrl = null, rtmps = null } = {}) {
  let url = null, name = key;
  for (const ep of config.endpoints) {
    const secure = /^RTMPS$/i.test(ep.protocol);
    if (rtmps !== null && secure !== rtmps) continue;
    url = ep.url_template;
    if (ep.authentication) name = ep.authentication;
    break;
  }
  if (ingestUrl) url = ingestUrl;
  if (!url) throw Object.assign(new Error('config has no RTMP endpoint'), { fallback: true });
  const q = new URLSearchParams(url.split('?')[1] ?? '');
  const i = url.indexOf('/{stream_key}');
  if (i >= 0) url = url.slice(0, i);
  url = url.split('?')[0];
  const base = String(name).split('?')[0];
  for (const [k, v] of new URLSearchParams(String(key).split('?')[1] ?? '')) q.append(k, v);
  if (config.configId) q.append('clientConfigId', config.configId);
  const qs = q.toString();
  return { url, name: qs ? `${base}?${qs}` : base };
}

export function capabilities() {
  const cpus = os.cpus();
  const read = (f) => { try { return readFileSync(f, 'utf8').trim(); } catch { return ''; } };
  const driver = /([0-9]+\.[0-9]+(?:\.[0-9]+)?)\s+Release/.exec(read('/proc/driver/nvidia/version'))?.[1] ?? '';
  let gpu = null;
  let devs = [];
  try { devs = readdirSync('/sys/bus/pci/devices'); } catch {}
  for (const dev of devs) {
    const at = (f) => read(`/sys/bus/pci/devices/${dev}/${f}`);
    if (at('vendor') !== '0x10de' || !at('class').startsWith('0x03')) continue;
    const model = /^Model:\s*(.+)$/m.exec(read(`/proc/driver/nvidia/gpus/${dev}/information`))?.[1]?.trim() ?? 'NVIDIA GPU';
    gpu = { model, vendor_id: 0x10de, device_id: Number(at('device')), dedicated_video_memory: 0, shared_system_memory: 0, driver_version: driver };
    break;
  }
  return {
    cpu: { physical_cores: Math.max(1, cpus.length / 2), logical_cores: cpus.length, speed: cpus[0]?.speed ?? 0, name: cpus[0]?.model ?? '' },
    memory: { total: os.totalmem(), free: os.freemem() },
    system: { version: os.release(), name: 'Linux', build: 0, release: os.release(), revision: '', bits: 64, arm: false, armEmulation: false },
    ...(gpu && { gpu: [gpu] }),
  };
}

const INTERP = { OBS_SCALE_BICUBIC: 'bicubic', OBS_SCALE_BILINEAR: 'bilinear', OBS_SCALE_LANCZOS: 'lanczos', OBS_SCALE_POINT: 'nearest', OBS_SCALE_AREA: 'bilinear' };

export function dualArgv(config, inputs, { rtsp = true } = {}) {
  const a = ['-nostdin', '-hide_banner', '-loglevel', 'warning', '-progress', 'pipe:2', '-stats_period', '1'];
  for (const inp of inputs) {
    a.push('-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda', '-thread_queue_size', '512');
    if (rtsp) a.push('-rtsp_transport', 'tcp', '-timeout', '10000000');
    a.push('-i', inp.url);
  }
  const chains = [], maps = [], codecs = [];
  [...config.tracks].sort((x, y) => x.index - y.index).forEach((t, i) => {
    const src = inputs[t.canvas];
    if (!src) throw new Error(`no input for canvas ${t.canvas}`);
    const s = `:v:${i}`;
    if (t.width === src.width && t.height === src.height && t.fps[0] / t.fps[1] === src.fps) {
      maps.push('-map', `${t.canvas}:v:0`);
      codecs.push(`-c${s}`, 'copy');
      return;
    }
    chains.push(`[${t.canvas}:v:0]scale_cuda=${t.width}:${t.height}:interp_algo=${INTERP[t.scale] ?? 'bicubic'}[v${i}]`);
    maps.push('-map', `[v${i}]`);
    const kbps = `${t.kbps}k`;
    codecs.push(`-c${s}`, 'h264_nvenc', `-rc${s}`, 'cbr', `-b${s}`, kbps, `-maxrate${s}`, kbps, `-bufsize${s}`, kbps,
      `-preset${s}`, t.preset, `-tune${s}`, 'hq', `-profile${s}`, t.profile, `-bf${s}`, '0',
      `-delay${s}`, '0', `-zerolatency${s}`, '1',
      `-g${s}`, String(Math.round(src.fps * config.keyintS * 4)), `-forced-idr${s}`, '1', `-force_key_frames${s}`, 'source',
      `-fps_mode${s}`, 'passthrough');
  });
  if (chains.length) a.push('-filter_complex', chains.join(';'));
  a.push(...maps, '-map', '0:a:0', ...codecs, '-c:a', 'copy', '-max_interleave_delta', '300000', '-flush_packets', '1', '-f', 'flv', '-flvflags', 'no_duration_filesize+no_sequence_end', 'pipe:1');
  return a;
}
