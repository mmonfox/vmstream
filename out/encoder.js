import { Supervised, progressParser, shq } from './proc.js';
import { bits } from './config.js';

const codecName = (c) => (c === 'hevc' ? 'hevc_nvenc' : 'h264_nvenc');
const codecProfile = (c) => (c === 'hevc' ? 'main' : 'high');

export function nvencOptions(p) {
  const gop = Math.round(p.fps * p.keyframeS);
  return [
    ['preset', p.preset], ['tune', 'hq'], ['rc', 'cbr'],
    ['b', String(bits(p.bitrate))], ['maxrate', String(bits(p.maxrate))], ['bufsize', String(bits(p.bufsize))],
    ['g', String(gop)], ['keyint_min', String(gop)], ['forced-idr', '1'], ['profile', codecProfile(p.codec)],
    ['delay', '0'], ['zerolatency', '1'], ['cbr_padding', '1'], ['strict_gop', '1'],
  ];
}

export function audioInput(audio, pumpSocket) {
  const { source, sampleRate: r, channels } = audio;
  const layout = channels === 1 ? 'mono' : 'stereo';
  if (source === 'silence') return ['-re', '-f', 'lavfi', '-i', `anullsrc=r=${r}:cl=${layout}`];
  if (source === 'tone') return ['-re', '-f', 'lavfi', '-i', `sine=f=440:r=${r},volume=0.1,aformat=channel_layouts=${layout}`];
  if (source === 'mix' || source.startsWith('fifo:')) {
    if (!pumpSocket) throw new Error(`audio ${source} needs the audio pump`);
    return ['-thread_queue_size', '1024', '-f', 's16le', '-ar', String(r), '-ac', String(channels), '-i', `unix:${pumpSocket}`];
  }
  const name = source.slice('pulse:'.length);
  return ['-thread_queue_size', '1024', '-f', 'pulse', '-sample_rate', String(r), '-channels', String(channels), '-i', name];
}

export function captureArgv(p, { wfRecorder, ffmpeg, output, audio, publishUrl, pumpSocket }) {
  const wf = [wfRecorder, '-o', output, '-D', '-r', String(p.fps), '-c', codecName(p.codec), '-x', 'bgr0', '-b', String(p.bframes)];
  for (const [k, v] of nvencOptions(p)) wf.push('-p', `${k}=${v}`);
  wf.push('-m', 'nut', '-y', '-f', 'pipe:1');
  const ff = [ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'warning', '-progress', 'pipe:1', '-stats_period', '1',
    '-thread_queue_size', '512', '-probesize', '32', '-analyzeduration', '0', '-f', 'nut', '-i', 'pipe:0', ...audioInput(audio, pumpSocket),
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy',
    '-c:a', 'aac', '-b:a', String(bits(p.audioBitrate)), '-ar', String(audio.sampleRate), '-ac', String(audio.channels),
    '-f', 'rtsp', '-rtsp_transport', 'tcp', publishUrl];
  return { wf, ff };
}

export function pipelineScript(wf, ff) {
  const a = wf.map(shq).join(' '), b = ff.map(shq).join(' ');
  return `trap 'trap "" TERM; kill 0; exit 143' TERM INT HUP; ${a} | ${b} & wait $!; st=$?; trap "" TERM; kill 0; exit $st`;
}

export function transcodeArgv(p, src, { ffmpeg, readUrl, publishUrl }) {
  const args = [ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'warning', '-progress', 'pipe:1', '-stats_period', '1',
    '-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda', '-rtsp_transport', 'tcp', '-timeout', '10000000', '-i', readUrl,
    '-map', '0:v:0', '-map', '0:a:0?', '-vf', `scale_cuda=${p.width}:${p.height}:interp_algo=lanczos`];
  if (p.fps !== src.fps) args.push('-fps_mode', 'cfr', '-r', String(p.fps));
  args.push('-c:v', codecName(p.codec), '-bf', String(p.bframes));
  for (const [k, v] of nvencOptions(p)) args.push(`-${k}:v`, v);
  if (bits(p.audioBitrate) === bits(src.audioBitrate)) args.push('-c:a', 'copy');
  else args.push('-c:a', 'aac', '-b:a', String(bits(p.audioBitrate)));
  args.push('-f', 'rtsp', '-rtsp_transport', 'tcp', publishUrl);
  return args;
}

export class Encoder {
  constructor(name, ctx) {
    this.name = name;
    this.ctx = ctx;
    this.progress = null;
    this.proc = new Supervised(`encoder:${name}`, () => this.#plan(), { cpuWeight: ctx().cfg.profiles[name]?.from ? 500 : 1000 });
    const parse = progressParser((b) => {
      const size = Number(b.total_size), t = Number(b.out_time_us), prev = this.progress;
      const kbps = prev && Number.isFinite(size) && t > prev.outTimeUs ? Math.round(((size - prev.size) * 8) / ((t - prev.outTimeUs) / 1e6) / 1000) : prev?.kbps ?? null;
      this.progress = {
        at: Date.now(), frame: Number(b.frame ?? 0), fps: Number(b.fps ?? 0), kbps, size,
        dup: Number(b.dup_frames ?? 0), drop: Number(b.drop_frames ?? 0), speed: b.speed, outTimeUs: Number(b.out_time_us ?? 0),
      };
    });
    this.proc.on('stdout', parse);
    this.proc.on('spawn', () => { this.progress = null; });
  }

  get spec() { return this.ctx().cfg.profiles[this.name]; }

  #plan() {
    const { cfg, tools, relay, env, pumpSocket } = this.ctx();
    const p = cfg.profiles[this.name];
    if (!p) throw new Error(`profile ${this.name} is gone`);
    const publishUrl = relay.publishUrl(this.name);
    if (p.from === undefined) {
      const renderer = p.source === 'vertical' ? this.ctx().vertical : this.ctx().renderer;
      if (!renderer?.ready) throw new Error(`${p.source === 'vertical' ? 'vertical renderer' : 'renderer'} not ready`);
      const { wf, ff } = captureArgv(p, {
        wfRecorder: tools['wf-recorder'], ffmpeg: tools.ffmpeg, output: renderer.output, audio: cfg.audio, publishUrl, pumpSocket,
      });
      return {
        argv: [tools.sh, '-c', pipelineScript(wf, ff)],
        env: { ...env, WAYLAND_DISPLAY: renderer.socket },
        secrets: [relay.token],
      };
    }
    const src = cfg.profiles[p.from];
    if (!this.ctx().live?.(p.from)) throw new Error(`waiting for profile ${p.from} to be on the relay`);
    return {
      argv: transcodeArgv(p, src, { ffmpeg: tools.ffmpeg, readUrl: relay.readUrl(p.from, `profile:${this.name}`), publishUrl }),
      env,
      secrets: [relay.token],
    };
  }

  start() { this.proc.start(); }
  stop() { return this.proc.stop(); }
  async restart() { await this.proc.stop(); this.proc.start(); }

  snapshot() {
    const pr = this.progress && Date.now() - this.progress.at < 5000 ? this.progress : null;
    return { ...this.proc.snapshot(), fps: pr?.fps ?? null, kbps: pr?.kbps ?? null, dup: pr?.dup ?? null, drop: pr?.drop ?? null, speed: pr?.speed ?? null };
  }
}
