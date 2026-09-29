import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Supervised } from './proc.js';

export const KEYS_DIR = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'vmstream', 'keys');
const BACKOFF = { firstMs: 1000, maxMs: 30000, factor: 2, resetAfterMs: 30000 };
const PUSH = fileURLToPath(new URL('./push.js', import.meta.url));

export function readKey(dir, name) {
  const file = join(dir, name);
  let st;
  try { st = statSync(file); } catch { return { problem: `no key file ${file}` }; }
  if (!st.isFile()) return { problem: `${file} is not a file` };
  if (st.mode & 0o077) return { problem: `${file} is readable by others; chmod 600 it` };
  let key;
  try { key = readFileSync(file, 'utf8').trim(); } catch (e) { return { problem: `cannot read ${file}: ${e.code ?? e.message}` }; }
  if (!key) return { problem: `${file} is empty` };
  if (/\s/.test(key)) return { problem: `${file} must hold just the key, one line` };
  return { key };
}

const fingerprint = (d, profiles) => JSON.stringify({ d, bitrate: profiles[d.profile]?.bitrate, vertical: d.dualFormat ? profiles[d.dualFormat] : null });

const DUAL_WAIT_MS = 20000;
const DUAL_SHORT_MS = 90000;
const DUAL_OFF_MS = 30 * 60000;
const REFUSED_WAIT_MS = 90000;

class Destination {
  constructor(name, owner) {
    this.name = name;
    this.owner = owner;
    this.live = null;
    this.problem = null;
    this.fp = null;
    this.proc = new Supervised(`dest:${name}`, () => this.#plan(), { killAfterMs: 4000, backoff: BACKOFF, cpuWeight: 500 });
    this.proc.on('stdout', (line) => {
      try { this.live = { ...JSON.parse(line), at: Date.now() }; } catch {}
    });
    this.proc.on('spawn', () => { this.live = null; });
    this.dualFails = 0;
    this.dualOffUntil = 0;
    this.proc.on('exit', () => {
      const l = this.live;
      if (!l?.liveSince && l?.state !== 'live') {
        if (l) this.proc.delayNextMs = REFUSED_WAIT_MS;
        return;
      }
      if (l.mode !== 'dual') return;
      if (Date.now() - l.liveSince >= DUAL_SHORT_MS) { this.dualFails = 0; return; }
      if (++this.dualFails >= 2) {
        this.dualFails = 0;
        this.dualOffUntil = Date.now() + DUAL_OFF_MS;
        this.owner.log?.(`${this.name}: dual format keeps failing; one track for ${DUAL_OFF_MS / 60000} min`);
      }
    });
  }

  #plan() {
    const { cfg, relay, tools, env, keysDir, pushScript = PUSH, live = () => true } = this.owner.ctx();
    const d = cfg.destinations[this.name];
    const { key, problem } = readKey(keysDir, d.key);
    this.problem = problem ?? null;
    if (problem) throw new Error(problem);
    this.waiting = !live(d.profile);
    if (this.waiting) throw new Error(`waiting for profile ${d.profile} to be on the relay`);
    const profile = cfg.profiles[d.profile];
    const settings = {
      name: this.name, input: relay.readUrl(d.profile, `dest:${this.name}`), url: d.url, key,
      ffmpeg: tools.ffmpeg, setpriv: tools.setpriv, bitrate: profile.bitrate, env: { PATH: env.PATH },
    };
    this.dual = null;
    if (d.dualFormat && Date.now() >= this.dualOffUntil) {
      if (live(d.dualFormat)) {
        const v = cfg.profiles[d.dualFormat];
        const canvas = (pr) => ({ width: pr.width, height: pr.height, fps: pr.fps });
        settings.dual = { input: relay.readUrl(d.dualFormat, `dest:${this.name}:vertical`), canvases: [canvas(profile), canvas(v)],
          audio: { rate: cfg.audio.sampleRate, channels: cfg.audio.channels } };
        settings.env = { PATH: env.PATH, LD_LIBRARY_PATH: env.LD_LIBRARY_PATH, CUDA_CACHE_PATH: env.CUDA_CACHE_PATH };
        this.dual = 'on';
      } else if (Date.now() - (this.dualWaitSince ??= Date.now()) < DUAL_WAIT_MS) {
        this.waiting = true;
        throw new Error(`waiting for profile ${d.dualFormat} (vertical) to be on the relay`);
      } else this.dual = 'no vertical';
    } else if (d.dualFormat) this.dual = 'off after failures';
    this.dualWaitSince = null;
    return { argv: [tools.node, pushScript], env: { PATH: env.PATH, HOME: env.HOME }, stdin: `${JSON.stringify(settings)}\n`, secrets: [key] };
  }

  snapshot() {
    const s = this.proc.snapshot();
    const l = this.live && Date.now() - this.live.at < 5000 ? this.live : null;
    let state = s.state;
    if (this.problem && s.state !== 'up') state = 'no-key';
    else if (this.waiting && s.state !== 'up') state = 'waiting';
    else if (s.state === 'up') state = l?.state ?? 'starting';
    return {
      state, restarts: s.restarts, since: s.since, lastError: this.problem ?? s.lastError, nextStartAt: s.nextStartAt,
      kbps: l?.kbps ?? null, fps: l?.fps ?? null, frames: l?.frames ?? null, dropped: l?.dropped ?? null,
      queueMs: l?.queueMs ?? null, liveSince: l?.liveSince ?? null, pid: s.pid, cpuPct: s.cpuPct,
      ...(this.owner.ctx().cfg.destinations[this.name]?.dualFormat && {
        mode: l?.mode ?? null, dual: this.dual, tracks: l?.tracks ?? null, dualError: l?.dualError ?? null, warning: l?.warning ?? null,
      }),
    };
  }
}

export class Destinations {
  constructor(ctx) {
    this.ctx = ctx;
    this.running = new Map();
  }

  async apply() {
    const { cfg } = this.ctx();
    const want = new Map();
    for (const [name, d] of Object.entries(cfg.destinations)) {
      if (d.enabled) want.set(name, fingerprint(d, cfg.profiles));
    }
    const did = { started: [], stopped: [], restarted: [] };
    const stops = [];
    for (const [name, dest] of this.running) {
      if (!want.has(name)) {
        stops.push(dest.proc.stop());
        this.running.delete(name);
        did.stopped.push(name);
      } else if (want.get(name) !== dest.fp) {
        await dest.proc.stop();
        dest.fp = want.get(name);
        dest.proc.start();
        did.restarted.push(name);
      }
    }
    await Promise.all(stops);
    for (const [name, fp] of want) {
      if (this.running.has(name)) continue;
      const dest = new Destination(name, this);
      dest.fp = fp;
      this.running.set(name, dest);
      dest.proc.start();
      did.started.push(name);
    }
    return did;
  }

  kick(profiles) {
    const { cfg } = this.ctx();
    for (const [name, d] of this.running) {
      const dest = cfg.destinations[name];
      if (profiles.includes(dest?.profile) || (dest?.dualFormat && profiles.includes(dest.dualFormat) && d.waiting)) d.proc.kick();
    }
  }

  async stopAll() {
    await Promise.all([...this.running.values()].map((d) => d.proc.stop()));
    this.running.clear();
  }

  snapshot() {
    const { cfg } = this.ctx();
    const out = {};
    for (const [name, d] of Object.entries(cfg.destinations)) {
      const r = this.running.get(name);
      out[name] = { enabled: d.enabled, profile: d.profile, ingest: new URL(d.url).host, ...(r ? r.snapshot() : { state: 'off' }) };
    }
    return out;
  }
}
