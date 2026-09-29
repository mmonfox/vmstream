import { readFile } from 'node:fs/promises';
import { settingsFile } from '../config/settings.js';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';

export const OUTPUTS_FILE = fileURLToPath(new URL('../config/outputs.js', import.meta.url));

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const KEYFILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RATE = /^\d+(\.\d+)?[kM]?$/;

const fail = (path, what) => { throw new Error(`outputs.${path} ${what}`); };
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const posInt = (v, p, max = 1e6) => (Number.isInteger(v) && v > 0 && v <= max) || fail(p, `must be a whole number from 1 to ${max}`);
const port = (v, p) => (Number.isInteger(v) && v >= 1024 && v <= 65535) || fail(p, 'must be a port from 1024 to 65535');
const known = (o, keys, p) => { for (const k of Object.keys(o)) if (!keys.includes(k)) fail(`${p}.${k}`, 'is not a known setting'); };

export function bits(v) {
  if (typeof v === 'number') return v;
  const m = /^(\d+(?:\.\d+)?)([kM]?)$/.exec(String(v));
  if (!m) return NaN;
  return Math.round(Number(m[1]) * (m[2] === 'M' ? 1e6 : m[2] === 'k' ? 1e3 : 1));
}
const rate = (v, p) => ((typeof v === 'number' ? v > 0 : RATE.test(String(v))) && bits(v) > 0) || fail(p, "must be a bit rate like '20M' or '160k'");

function loopbackUrl(u, p) {
  let url;
  try { url = new URL(u); } catch { fail(p, 'must be a URL'); }
  if (url.protocol === 'file:') return;
  if (!['http:', 'https:'].includes(url.protocol)) fail(p, 'must be http(s) or file');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) fail(p, 'must point at this machine (127.0.0.1)');
}

function checkProfile(name, pr, stages, all) {
  const p = `profiles.${name}`;
  if (!NAME.test(name)) fail(p, 'name must be lowercase letters, digits, _ or -');
  if (!isObj(pr)) fail(p, 'must be an object');
  known(pr, ['from', 'source', 'codec', 'width', 'height', 'fps', 'bitrate', 'maxrate', 'bufsize', 'keyframeS', 'preset', 'bframes', 'audioBitrate'], p);
  if (!['h264', 'hevc'].includes(pr.codec)) fail(`${p}.codec`, "must be 'h264' or 'hevc'");
  posInt(pr.width, `${p}.width`, 7680); posInt(pr.height, `${p}.height`, 4320); posInt(pr.fps, `${p}.fps`, 240);
  if (pr.width % 2 || pr.height % 2) fail(p, 'width and height must be even');
  rate(pr.bitrate, `${p}.bitrate`);
  if (pr.maxrate !== undefined) rate(pr.maxrate, `${p}.maxrate`);
  if (pr.bufsize !== undefined) rate(pr.bufsize, `${p}.bufsize`);
  rate(pr.audioBitrate ?? '160k', `${p}.audioBitrate`);
  if (!(typeof pr.keyframeS === 'number' && pr.keyframeS > 0 && pr.keyframeS <= 10)) fail(`${p}.keyframeS`, 'must be a number of seconds from 0 to 10');
  if (!/^p[1-7]$/.test(pr.preset ?? 'p5')) fail(`${p}.preset`, 'must be p1 to p7');
  if (!(Number.isInteger(pr.bframes ?? 0) && (pr.bframes ?? 0) >= 0 && (pr.bframes ?? 0) <= 4)) fail(`${p}.bframes`, 'must be 0 to 4');
  if (pr.from === undefined) {
    const src = pr.source ?? 'stage';
    if (!['stage', 'vertical'].includes(src)) fail(`${p}.source`, "must be 'stage' or 'vertical'");
    const stage = src === 'vertical' ? stages.stageVertical : stages.stage;
    if (!stage) fail(`${p}.source`, "is 'vertical', but there is no stageVertical");
    if (pr.width !== stage.width || pr.height !== stage.height || pr.fps !== stage.fps) {
      fail(p, `has no 'from', so it is encoded from the ${src === 'vertical' ? 'vertical renderer' : 'renderer'} and must be ${stage.width}x${stage.height}@${stage.fps} like ${src === 'vertical' ? 'stageVertical' : 'the stage'}`);
    }
  } else {
    if (pr.source !== undefined) fail(`${p}.source`, 'is only for a profile encoded from a renderer (no from)');
    if (!Object.hasOwn(all, pr.from)) fail(`${p}.from`, `names no profile '${pr.from}'`);
    if (all[pr.from].from !== undefined) fail(`${p}.from`, `must name a profile encoded from the renderer, and '${pr.from}' is itself scaled`);
  }
}

function checkDestination(name, d, profiles) {
  const p = `destinations.${name}`;
  if (!NAME.test(name)) fail(p, 'name must be lowercase letters, digits, _ or -');
  if (!isObj(d)) fail(p, 'must be an object');
  known(d, ['enabled', 'profile', 'url', 'key', 'dualFormat'], p);
  if (typeof d.enabled !== 'boolean') fail(`${p}.enabled`, 'must be true or false');
  if (!Object.hasOwn(profiles, d.profile)) fail(`${p}.profile`, `names no profile '${d.profile}'`);
  let url;
  try { url = new URL(d.url); } catch { fail(`${p}.url`, 'must be a URL'); }
  if (!['rtmp:', 'rtmps:'].includes(url.protocol)) fail(`${p}.url`, 'must be rtmp:// or rtmps://');
  if (url.search || url.username || url.password) fail(`${p}.url`, 'must not carry a key or credentials; put the key in its key file');
  if (url.pathname.split('/').filter(Boolean).length !== 1) fail(`${p}.url`, "must be the ingest address without the key, like rtmps://a.rtmps.youtube.com:443/live2");
  if (!KEYFILE.test(d.key ?? '')) fail(`${p}.key`, 'must be a key file name: letters, digits, . _ -');
  if (d.dualFormat !== undefined) {
    const v = profiles[d.dualFormat];
    if (!v) fail(`${p}.dualFormat`, `names no profile '${d.dualFormat}'`);
    if (v.from !== undefined || v.source !== 'vertical') fail(`${p}.dualFormat`, 'must name a profile encoded from the vertical renderer (source: vertical)');
    if (profiles[d.profile].from !== undefined) fail(`${p}.profile`, 'must be encoded from the renderer (no from) for dualFormat: its tracks are copied as they are');
    if (profiles[d.profile].bframes || v.bframes) fail(`${p}.dualFormat`, 'needs both profiles without B-frames');
  }
}

export function checkOutputs(c) {
  if (!isObj(c)) fail('', 'must export a default object');
  known(c, ['stage', 'stageVertical', 'audio', 'relay', 'profiles', 'destinations'], 'root');
  const checkStage = (st, p) => {
    if (!isObj(st)) fail(p, 'is missing');
    known(st, ['url', 'width', 'height', 'fps'], p);
    loopbackUrl(st.url, `${p}.url`);
    posInt(st.width, `${p}.width`, 7680); posInt(st.height, `${p}.height`, 4320); posInt(st.fps, `${p}.fps`, 240);
  };
  const stage = c.stage;
  checkStage(stage, 'stage');
  if (c.stageVertical !== undefined) checkStage(c.stageVertical, 'stageVertical');

  const audio = { source: 'silence', sampleRate: 48000, channels: 2, ...(c.audio ?? {}) };
  known(audio, ['source', 'sampleRate', 'channels'], 'audio');
  if (!(audio.source === 'silence' || audio.source === 'tone' || audio.source === 'mix' || /^pulse:[A-Za-z0-9._-]+$/.test(audio.source) ||
    /^fifo:\/[^\0]*[^/\0]$/.test(audio.source))) {
    fail('audio.source', "must be 'silence', 'tone', 'mix', 'fifo:<absolute path>' or 'pulse:<source name>'");
  }
  if (![44100, 48000].includes(audio.sampleRate)) fail('audio.sampleRate', 'must be 44100 or 48000');
  if (![1, 2].includes(audio.channels)) fail('audio.channels', 'must be 1 or 2');
  if (audio.source === 'mix' && (audio.sampleRate !== 48000 || audio.channels !== 2)) fail('audio', "'mix' is 48000 Hz, 2 channels");

  const relay = { rtsp: 8554, rtmp: 1935, hls: 8888, webrtc: 8889, webrtcUdp: 8189, api: 9997, ...(c.relay ?? {}) };
  known(relay, ['rtsp', 'rtmp', 'hls', 'webrtc', 'webrtcUdp', 'api'], 'relay');
  for (const [k, v] of Object.entries(relay)) port(v, `relay.${k}`);
  if (new Set(Object.values(relay)).size !== Object.keys(relay).length) fail('relay', 'ports must all differ');

  if (!isObj(c.profiles) || !Object.keys(c.profiles).length) fail('profiles', 'must list at least one profile');
  for (const [n, pr] of Object.entries(c.profiles)) checkProfile(n, pr, { stage, stageVertical: c.stageVertical }, c.profiles);
  if (!Object.values(c.profiles).some((pr) => pr.from === undefined)) fail('profiles', 'need one profile encoded from the renderer (no from)');

  const destinations = c.destinations ?? {};
  if (!isObj(destinations)) fail('destinations', 'must be an object');
  for (const [n, d] of Object.entries(destinations)) checkDestination(n, d, c.profiles);
  const profiles = Object.fromEntries(Object.entries(c.profiles).map(([n, pr]) => [n, {
    preset: 'p5', bframes: 0, audioBitrate: '160k', maxrate: pr.bitrate, bufsize: pr.bitrate, ...pr,
  }]));
  return { stage: { ...stage }, ...(c.stageVertical && { stageVertical: { ...c.stageVertical } }), audio, relay, profiles, destinations: structuredClone(destinations) };
}

export function activeProfiles(cfg) {
  const on = new Set(Object.entries(cfg.profiles).filter(([, p]) => p.from === undefined).map(([n]) => n));
  for (const d of Object.values(cfg.destinations)) if (d.enabled) on.add(d.profile);
  return on;
}

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

export class OutputsConfig extends EventEmitter {
  #hash = null;
  #badHash = null;
  #timer = null;

  constructor(file = OUTPUTS_FILE, { transform = (c) => c } = {}) {
    super();
    this.file = file;
    this.transform = transform;
    this.current = null;
    this.version = 0;
  }

  async load() {
    const r = await this.reload();
    if (r.error) throw r.error;
    return this.current;
  }

  async reload() {
    let hash = null;
    try {
      const text = await readFile(this.file, 'utf8');
      const file = settingsFile();
      const settings = file ? await readFile(file, 'utf8').catch((e) => (e.code === 'ENOENT' ? '' : Promise.reject(e))) : '';
      hash = createHash('sha256').update(text).update('\0').update(settings).digest('hex').slice(0, 16);
      if (hash === this.#hash || hash === this.#badHash) return { changed: false };
      const mod = await import(`${pathToFileURL(this.file).href}?v=${hash}`);
      const next = deepFreeze(this.transform(checkOutputs(mod.default)));
      const prev = this.current;
      this.current = next;
      this.version++;
      this.#hash = hash;
      this.#badHash = null;
      if (prev) this.emit('change', next, prev);
      return { changed: true };
    } catch (error) {
      this.#badHash = hash;
      if (this.current) this.emit('error', error);
      return { changed: false, error };
    }
  }

  watch(everyMs = 1000) {
    let busy = false;
    this.#timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try { await this.reload(); } finally { busy = false; }
    }, everyMs);
    this.#timer.unref?.();
    return () => this.unwatch();
  }

  unwatch() { clearInterval(this.#timer); this.#timer = null; }
}
