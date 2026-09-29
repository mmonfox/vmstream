#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { FlvParser, RtmpPublisher, classifyTag } from './rtmp.js';
import { redact, progressParser } from './proc.js';
import { postData, fetchConfig, checkConfig, publishTarget, dualArgv, capabilities } from './golive.js';

const readStdin = () => new Promise((resolve, reject) => {
  let s = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { s += d; });
  process.stdin.on('end', () => resolve(s));
  process.stdin.on('error', reject);
});

const cfg = JSON.parse(await readStdin());
const secrets = [cfg.key];
const say = (msg) => process.stderr.write(`${redact(msg, secrets)}\n`);
const status = { state: 'starting', since: Date.now() };
const emit = () => process.stdout.write(`${JSON.stringify({ ...status, t: Date.now() })}\n`);

let publisher = null;
let ff = null;
let exiting = false;

async function shutdown(code, why) {
  if (exiting) return;
  exiting = true;
  if (why) say(why);
  status.state = code ? 'failed' : 'stopped';
  emit();
  try { ff?.kill('SIGTERM'); } catch {}
  try { await publisher?.close(); } catch {}
  process.exit(code);
}
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

let args = ['-nostdin', '-hide_banner', '-loglevel', 'warning', '-progress', 'pipe:2', '-stats_period', '1',
  '-rtsp_transport', 'tcp', '-timeout', '10000000', '-i', cfg.input,
  '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-f', 'flv', '-flvflags', 'no_duration_filesize', 'pipe:1'];
let target = { url: cfg.url, name: cfg.key };
let videoTracks = 1;
let totalBits = bitsOf(cfg.bitrate);
status.mode = 'single';
if (cfg.dual) {
  try {
    const [c0, c1] = cfg.dual.canvases;
    const body = postData({
      key: cfg.key, client: { name: 'vmstream', version: '1', codecs: ['h264'] }, capabilities: capabilities(),
      canvases: [c0, c1].map((c) => ({ width: c.width, height: c.height, fps: [c.fps, 1] })), audio: cfg.dual.audio, maxVideoTracks: 4,
    });
    const conf = cfg.dual.answer ? checkConfig(cfg.dual.answer, { canvases: 2 }) : await fetchConfig(body, { canvases: 2 });
    target = publishTarget(conf, cfg.key, { rtmps: false });
    secrets.push(target.name, ...conf.endpoints.map((e) => e.authentication).filter(Boolean));
    args = dualArgv(conf, [{ url: cfg.input, ...c0 }, { url: cfg.dual.input, ...c1 }]);
    videoTracks = conf.tracks.length;
    totalBits = conf.tracks.reduce((n, t) => n + t.kbps * 1000, 0) + conf.audio.reduce((n, a) => n + a.kbps * 1000, 0);
    Object.assign(status, { mode: 'dual', configId: conf.configId, warning: conf.warning,
      tracks: conf.tracks.map((t) => `${t.width}x${t.height}@${Math.round(t.fps[0] / t.fps[1])}`) });
  } catch (e) {
    status.dualError = e.message;
    say(`dual format off, streaming one track: ${e.message}`);
  }
}
const argv = cfg.setpriv ? [cfg.setpriv, '--pdeathsig', 'TERM', '--', cfg.ffmpeg, ...args] : [cfg.ffmpeg, ...args];
const holdMs = (cfg.holdS ?? 20) * 1000;
const progress = progressParser((p) => { status.relaySpeed = p.speed; });
status.inputGaps = 0;
let gapSince = null;
let lastWords = [];

function readInput() {
  const parser = new FlvParser(onTag);
  const words = [];
  ff = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], env: cfg.env ?? { PATH: process.env.PATH } });
  ff.on('error', (e) => shutdown(1, `ffmpeg: ${e.message}`));
  ff.on('close', (code, sig) => {
    const why = `ffmpeg exited ${sig ?? code}`;
    if (exiting) return;
    if (publisher?.state !== 'publishing') return shutdown(1, why);
    if (gapSince === null) {
      gapSince = Date.now();
      status.inputGaps++;
      publisher.rejoin();
      say(`${why}; holding the session and reading the relay again`);
    } else lastWords = words;
    if (Date.now() - gapSince > holdMs) return shutdown(1, `the relay input stayed gone for ${Math.round(holdMs / 1000)} s: ${lastWords.slice(-2).join(' | ')}`);
    setTimeout(() => { if (!exiting) readInput(); }, 1000);
  });
  ff.stdout.on('data', (d) => {
    try { parser.push(d); } catch (e) { shutdown(1, `bad FLV from ffmpeg: ${e.message}`); }
  });
  let errBuf = '';
  ff.stderr.setEncoding('utf8');
  ff.stderr.on('data', (d) => {
    errBuf += d;
    let i;
    while ((i = errBuf.indexOf('\n')) !== -1) {
      const line = errBuf.slice(0, i).trim();
      errBuf = errBuf.slice(i + 1);
      if (/^[a-z0-9_]+=/.test(line)) progress(line);
      else if (line && gapSince !== null) words.push(line);
      else if (line) say(`ffmpeg: ${line}`);
    }
  });
}

const held = [];
const config = new Map();
let connecting = false;
const maxQueueBytes = Math.max(2e6, ((totalBits || 20e6) / 8) * (cfg.maxQueueS ?? 3));
const configsIn = () => { for (let i = 0; i < videoTracks; i++) if (!config.has(`v${i}`)) return false; return true; };
const trackZeroKey = (c) => c.video && c.key && c.track === 0;

function onTag(tag) {
  const c = classifyTag(tag);
  if (publisher?.state === 'publishing') {
    if (gapSince !== null) { say(`the relay input is back after ${((Date.now() - gapSince) / 1000).toFixed(1)} s`); gapSince = null; }
    publisher.send(tag);
    return;
  }
  if (c.script || c.config) { config.set(c.script ? 'script' : `${c.video ? 'v' : 'a'}${c.track}`, tag); }
  else if (trackZeroKey(c)) held.length = 0;
  if (!c.script && !c.config && (held.length || trackZeroKey(c))) held.push(tag);
  if (held.length > 4000) held.splice(0, held.length - 4000);
  if (!connecting && configsIn() && held.length) { connecting = true; start(); }
}

readInput();

async function start() {
  status.state = 'connecting';
  emit();
  publisher = new RtmpPublisher({ url: target.url, key: target.name, maxQueueBytes });
  publisher.on('error', (e) => shutdown(1, `rtmp: ${e.message}`));
  publisher.on('close', () => shutdown(1, 'rtmp: connection closed'));
  try {
    await publisher.connect();
  } catch (e) {
    return shutdown(1, `rtmp: ${e.message}`);
  }
  status.state = 'live';
  status.liveSince = Date.now();
  const order = (k) => (k === 'script' ? 0 : k[0] === 'v' ? 1 + Number(k.slice(1)) : 100 + Number(k.slice(1)));
  for (const k of [...config.keys()].sort((a, b) => order(a) - order(b))) publisher.send(config.get(k));
  for (const t of held.splice(0)) publisher.send(t);
}

let lastBytes = 0, lastFrames = 0, lastAt = Date.now();
setInterval(() => {
  const now = Date.now(), dt = (now - lastAt) / 1000;
  if (publisher) {
    const s = publisher.stats();
    status.kbps = Math.round(((s.sentBytes - lastBytes) * 8) / 1000 / dt);
    status.fps = Math.round(((s.frames - lastFrames) / dt) * 10) / 10;
    status.frames = s.frames;
    status.dropped = s.dropped;
    status.sentBytes = s.sentBytes;
    status.queueBytes = s.queueBytes;
    status.queueMs = status.kbps > 0 ? Math.round((s.queueBytes * 8) / status.kbps) : 0;
    lastBytes = s.sentBytes; lastFrames = s.frames;
  }
  lastAt = now;
  status.holding = gapSince !== null;
  emit();
}, 1000).unref();

function bitsOf(v) {
  const m = /^(\d+(?:\.\d+)?)([kM]?)$/.exec(String(v ?? ''));
  return m ? Number(m[1]) * (m[2] === 'M' ? 1e6 : m[2] === 'k' ? 1e3 : 1) : Number(v) || 0;
}
