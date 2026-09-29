#!/usr/bin/env node
import { mkdirSync, chmodSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { OutputsConfig, OUTPUTS_FILE, activeProfiles } from './config.js';
import { tool, childPath, unwrapSway } from './tools.js';
import { setSetpriv, useScopes, noScopes } from './proc.js';
import { Relay, previewUrls } from './relay.js';
import { Renderer } from './renderer.js';
import { Encoder } from './encoder.js';
import { Destinations, KEYS_DIR } from './destinations.js';
import { assemble, serveStatus, fetchStatus } from './status.js';
import { AudioPump, fifoOf } from './audio.js';
import { MotionWatch, sample as sampleMotion } from './motion.js';

export const RUNTIME_DIR = join(process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`, 'vmstream', 'out');

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export class Out {
  constructor({ configFile = OUTPUTS_FILE, runtimeDir = RUNTIME_DIR, keysDir = KEYS_DIR, stageUrl = process.env.VMSTREAM_STAGE_URL,
    env = process.env, log = (m) => process.stderr.write(`[out] ${m}\n`) } = {}) {
    this.runtimeDir = runtimeDir;
    this.keysDir = keysDir;
    this.log = log;
    this.config = new OutputsConfig(configFile, { transform: (c) => (stageUrl ? { ...c, stage: { ...c.stage, url: stageUrl } } : c) });
    this.encoders = new Map();
    this.configError = null;
    this.hostEnv = env;
    this.socketPath = join(runtimeDir, 'status.sock');
  }

  get cfg() { return this.config.current; }

  #ctx = () => ({ cfg: this.cfg, tools: this.tools, relay: this.relay, renderer: this.renderer, vertical: this.vertical, env: this.env, dir: this.runtimeDir, keysDir: this.keysDir,
    live: (profile) => this.live.has(profile), pumpSocket: this.pump ? this.pump.socketPath : null });

  live = new Set();
  pathKbps = {};
  #bytes = new Map();

  async #pollRelay() {
    for (const p of [this.relay.proc, this.renderer.compositor, this.renderer.browser, ...(this.vertical ? [this.vertical.compositor, this.vertical.browser] : []),
      ...[...this.encoders.values()].map((e) => e.proc), ...[...this.destinations.running.values()].map((d) => d.proc)]) p.cpuPct();
    const snap = await this.relay.snapshot();
    const t = Date.now();
    for (const [n, p] of Object.entries(snap.paths ?? {})) {
      const prev = this.#bytes.get(n);
      if (prev && p.inboundBytes >= prev.bytes && t > prev.t) this.pathKbps[n] = Math.round(((p.inboundBytes - prev.bytes) * 8) / (t - prev.t));
      this.#bytes.set(n, { bytes: p.inboundBytes, t });
      if (!p.online) delete this.pathKbps[n];
    }
    const now = new Set(Object.entries(snap.paths ?? {}).filter(([, p]) => p.online).map(([n]) => n));
    const fresh = [...now].filter((n) => !this.live.has(n));
    this.live = now;
    if (!fresh.length) return;
    for (const enc of this.encoders.values()) if (fresh.includes(enc.spec?.from)) enc.proc.kick();
    this.destinations.kick(fresh);
  }

  async start() {
    const e = this.hostEnv;
    mkdirSync(this.runtimeDir, { recursive: true, mode: 0o700 });
    chmodSync(this.runtimeDir, 0o700);
    this.#lock();
    this.live = new Set();
    this.pathKbps = {};
    await this.config.load();
    this.tools = {
      ffmpeg: tool('ffmpeg', e), mediamtx: tool('mediamtx', e), sway: unwrapSway(tool('sway', e)), chromium: tool('chromium', e),
      'wf-recorder': tool('wf-recorder', e), sh: tool('sh', e), setpriv: tool('setpriv', e), node: process.execPath,
    };
    setSetpriv(this.tools.setpriv);
    if (e.VMSTREAM_NO_SCOPES) noScopes();
    else {
      let systemdRun = null;
      try { systemdRun = tool('systemd-run', e); } catch {}
      const scoped = systemdRun && await useScopes({ systemdRun, env: { PATH: '/run/current-system/sw/bin', XDG_RUNTIME_DIR: e.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}` } });
      if (!scoped) this.log('no systemd user scopes: every piece shares one cgroup, so CPU load elsewhere can cost frames');
    }
    const cache = join(e.XDG_CACHE_HOME || join(homedir(), '.cache'), 'vmstream', 'cuda');
    mkdirSync(cache, { recursive: true });
    this.env = {
      PATH: childPath(e), HOME: e.HOME ?? homedir(), LANG: e.LANG ?? 'C.UTF-8',
      XDG_RUNTIME_DIR: e.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`,
      LD_LIBRARY_PATH: '/run/opengl-driver/lib',
      CUDA_CACHE_PATH: cache,
    };
    const stageOrigin = (() => { try { const u = new URL(this.cfg.stage.url); return u.protocol.startsWith('http') ? [u.origin] : []; } catch { return []; } })();
    this.relay = new Relay({ dir: this.runtimeDir, ports: this.cfg.relay, mediamtx: this.tools.mediamtx, previewOrigins: stageOrigin, env: this.env });
    this.renderer = new Renderer(this.#ctx);
    this.vertical = null;
    this.destinations = new Destinations(this.#ctx);
    this.destinations.log = this.log;

    await this.#syncPump();
    this.relay.start();
    if (!(await this.relay.ready(15000))) throw new Error(`relay did not come up: ${this.relay.proc.log.slice(-5).join(' | ')}`);
    this.renderer.on('ready', () => this.#kickCapture('stage'));
    this.renderer.start();
    this.#syncVertical();
    this.#syncEncoders();
    await this.destinations.apply();
    this.config.on('change', (next, prev) => this.#onChange(next, prev).catch((err) => this.log(`applying config: ${err.message}`)));
    this.config.on('error', (err) => { this.configError = err.message; this.log(`config refused, old settings stay: ${err.message}`); });
    this.config.watch(1000);
    this.relayPoll = setInterval(() => this.#pollRelay().catch(() => {}), 1000);
    this.relayPoll.unref?.();
    this.motion = new MotionWatch({
      encoders: () => [...this.encoders],
      sample: (name) => sampleMotion(this.relay.readUrl(name, 'motion'), { ffmpeg: this.tools.ffmpeg, env: this.env }),
      log: this.log,
    });
    this.motion.start();
    this.closeStatus = await serveStatus(this.socketPath, { status: () => this.status(), reloadStage: () => this.renderer.reload() });
    this.log(`running; status on ${this.socketPath}`);
  }

  #lock() {
    const pidFile = join(this.runtimeDir, 'out.pid');
    try {
      const pid = Number(readFileSync(pidFile, 'utf8'));
      if (pid && pid !== process.pid) {
        try { process.kill(pid, 0); throw new Error(`another out/ is running (pid ${pid})`); } catch (e) { if (e.code !== 'ESRCH') throw e; }
      }
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    writeFileSync(pidFile, String(process.pid), { mode: 0o600 });
    this.pidFile = pidFile;
  }

  #kickCapture(source) {
    for (const enc of this.encoders.values()) if (enc.spec && !enc.spec.from && (enc.spec.source ?? 'stage') === source) enc.proc.kick();
  }

  #syncVertical() {
    if (this.cfg.stageVertical && !this.vertical) {
      this.vertical = new Renderer(this.#ctx, { name: 'vertical', stageKey: 'stageVertical' });
      this.vertical.on('ready', () => this.#kickCapture('vertical'));
      this.vertical.start();
    } else if (!this.cfg.stageVertical && this.vertical) {
      const v = this.vertical;
      this.vertical = null;
      return v.stop();
    }
    return undefined;
  }

  async #syncPump() {
    const fifo = fifoOf(this.cfg.audio.source, this.hostEnv);
    if (!fifo) {
      await this.pump?.stop();
      this.pump = null;
      return;
    }
    const { sampleRate: rate, channels } = this.cfg.audio;
    if (this.pump && (this.pump.rate !== rate || this.pump.channels !== channels)) {
      await this.pump.stop();
      this.pump = null;
    }
    if (this.pump) return this.pump.use(fifo);
    this.pump = new AudioPump({ socketPath: join(this.runtimeDir, 'audio.sock'), rate, channels, log: this.log });
    await this.pump.start(fifo);
  }

  #syncEncoders() {
    const want = activeProfiles(this.cfg);
    for (const [name, enc] of this.encoders) {
      if (!want.has(name)) { enc.stop(); this.encoders.delete(name); }
    }
    for (const name of want) {
      if (this.encoders.has(name)) continue;
      const enc = new Encoder(name, this.#ctx);
      enc.lastSpec = JSON.stringify(this.cfg.profiles[name]);
      this.encoders.set(name, enc);
      enc.start();
    }
  }

  async #onChange(next, prev) {
    this.configError = null;
    if (!same(next.relay, prev.relay)) {
      this.log('relay ports changed: restarting everything');
      await this.stop({ keepLock: true });
      this.encoders.clear();
      return this.start();
    }
    const stageSize = (s) => [s.width, s.height, s.fps];
    let bounceCapture = !same(next.audio, prev.audio);
    if (bounceCapture) await this.#syncPump();
    if (!same(stageSize(next.stage), stageSize(prev.stage))) {
      this.log('stage size changed: restarting the renderer');
      await this.renderer.stop();
      this.renderer.start();
      bounceCapture = true;
    } else if (next.stage.url !== prev.stage.url) {
      this.log(`stage now ${next.stage.url}`);
      await this.renderer.navigate();
    }
    let bounceVertical = false;
    if (next.stageVertical && prev.stageVertical && !same(stageSize(next.stageVertical), stageSize(prev.stageVertical))) {
      this.log('vertical stage size changed: restarting its renderer');
      await this.vertical.stop();
      this.vertical.start();
      bounceVertical = true;
    } else if (next.stageVertical && prev.stageVertical && next.stageVertical.url !== prev.stageVertical.url) await this.vertical.navigate();
    await this.#syncVertical();
    this.#syncEncoders();
    for (const [name, enc] of this.encoders) {
      const spec = JSON.stringify(next.profiles[name]);
      const capture = !next.profiles[name].from;
      if (spec !== enc.lastSpec || (bounceCapture && capture) || (bounceVertical && capture && next.profiles[name].source === 'vertical')) {
        enc.lastSpec = spec;
        this.log(`profile ${name} changed: re-encoding`);
        enc.restart();
      }
    }
    const did = await this.destinations.apply();
    for (const [what, names] of Object.entries(did)) if (names.length) this.log(`destinations ${what}: ${names.join(', ')}`);
  }

  async status() {
    const s = assemble({
      cfg: this.cfg, version: this.config.version, configError: this.configError, renderer: this.renderer, relay: this.relay,
      relaySnap: await this.relay.snapshot(), encoders: this.encoders, destinations: this.destinations,
      previews: (name) => previewUrls(this.cfg.relay, name), pathKbps: this.pathKbps,
    });
    const p = this.pump;
    s.audio = { source: this.cfg.audio.source, ...(p && { reading: p.connected, clients: p.clients, ...p.stats }) };
    if (this.vertical) s.vertical = this.vertical.snapshot();
    s.motion = this.motion?.snapshot() ?? {};
    return s;
  }

  async stop({ keepLock = false } = {}) {
    clearInterval(this.relayPoll);
    this.motion?.stop();
    this.config.unwatch();
    this.config.removeAllListeners('change');
    this.config.removeAllListeners('error');
    await this.closeStatus?.();
    await this.destinations?.stopAll();
    await Promise.all([...this.encoders.values()].map((e) => e.stop()));
    this.encoders.clear();
    await this.renderer?.stop();
    await this.vertical?.stop();
    this.vertical = null;
    await this.relay?.stop();
    await this.pump?.stop();
    this.pump = null;
    if (!keepLock && this.pidFile) rmSync(this.pidFile, { force: true });
  }
}

async function main(argv) {
  const cmd = argv[0];
  const sock = join(RUNTIME_DIR, 'status.sock');
  if (cmd === 'status') {
    console.log(JSON.stringify(await fetchStatus(sock), null, 2));
    return;
  }
  if (cmd === 'reload-stage') {
    console.log(JSON.stringify(await fetchStatus(sock, '/stage/reload', 'POST')));
    return;
  }
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--stage-url') opts.stageUrl = argv[++i];
    else if (argv[i] === '--config') opts.configFile = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  const out = new Out(opts);
  let stopping = false;
  const quit = async () => {
    if (stopping) return;
    stopping = true;
    out.log('stopping');
    await out.stop();
    process.exit(0);
  };
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
  await out.start();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).catch((e) => { process.stderr.write(`[out] ${e.message}\n`); process.exit(1); });
}
