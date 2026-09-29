import { spawn } from 'node:child_process';

const W = 64, H = 36, N = W * H;
const CHANGED = 0.05;

export function judge(changed, { smoothRun = 6, choppyRun = 2, minChanged = 4 } = {}) {
  let run = 0, longest = 0, count = 0;
  for (const c of changed) {
    run = c ? run + 1 : 0;
    if (c) count++;
    longest = Math.max(longest, run);
  }
  const verdict = longest >= smoothRun ? 'smooth' : count >= minChanged && longest <= choppyRun ? 'choppy' : 'unclear';
  return { frames: changed.length, changed: count, longestRun: longest, verdict };
}

export function changes(frames) {
  const out = [];
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1], b = frames[i];
    let s = 0;
    for (let k = 0; k < a.length; k++) s += Math.abs(a[k] - b[k]);
    out.push(s > a.length * CHANGED);
  }
  return out;
}

export function sample(url, { ffmpeg = 'ffmpeg', seconds = 15, env } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-timeout', '5000000', '-i', url,
      '-t', String(seconds), '-an', '-vf', `scale=${W}:${H}:flags=area,format=gray`, '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1'],
    { stdio: ['ignore', 'pipe', 'pipe'], env });
    const kill = setTimeout(() => p.kill('SIGKILL'), (seconds + 20) * 1000);
    const frames = [];
    let buf = Buffer.alloc(0), err = '';
    p.stdout.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= N) { frames.push(Buffer.from(buf.subarray(0, N))); buf = buf.subarray(N); }
    });
    p.stderr.on('data', (d) => { err = (err + d).slice(-500); });
    p.on('error', (e) => { clearTimeout(kill); reject(e); });
    p.on('close', (code) => {
      clearTimeout(kill);
      if (frames.length < 2) reject(new Error(`no frames (ffmpeg ${code}): ${err.trim()}`));
      else resolve(changes(frames));
    });
  });
}

export class MotionWatch {
  constructor({ encoders, sample: take, log = () => {}, now = Date.now, settleMs = 60_000, gapMs = 3_600_000, backoffMs = 6 * 3_600_000 }) {
    Object.assign(this, { encoders, take, log, now, settleMs, gapMs, backoffMs });
  }

  last = {};
  #state = {};
  #timer = null;
  #busy = false;

  start(everyMs = 300_000) {
    this.#timer = setInterval(() => {
      if (this.#busy) return;
      this.#busy = true;
      this.tick().catch((e) => this.log(`motion check: ${e.message}`)).finally(() => { this.#busy = false; });
    }, everyMs);
    this.#timer.unref?.();
  }

  stop() { clearInterval(this.#timer); }

  async tick() {
    for (const [name, enc] of this.encoders()) {
      if (enc.spec?.from || !enc.proc.up || this.now() - (enc.proc.since ?? 0) < this.settleMs) continue;
      const st = (this.#state[name] ??= { choppy: 0, restartedAt: -Infinity, afterRestart: false, restUntil: 0 });
      if (this.now() < st.restUntil) continue;
      let j;
      try { j = judge(await this.take(name)); } catch (e) { this.last[name] = { at: this.now(), error: e.message }; continue; }
      this.last[name] = { at: this.now(), ...j };
      if (j.verdict === 'smooth') { st.choppy = 0; st.afterRestart = false; continue; }
      if (j.verdict !== 'choppy') continue;
      st.choppy++;
      if (st.afterRestart) {
        this.log(`${name}: still choppy after its restart (${j.changed} of ${j.frames} frames changed, never more than ${j.longestRun} in a row), so not the recorder; leaving it alone`);
        Object.assign(st, { choppy: 0, afterRestart: false, restUntil: this.now() + this.backoffMs });
        continue;
      }
      if (st.choppy < 2 || this.now() - st.restartedAt < this.gapMs) continue;
      this.log(`${name}: the capture is choppy (${j.changed} of ${j.frames} frames changed, never more than ${j.longestRun} in a row); restarting it`);
      Object.assign(st, { choppy: 0, restartedAt: this.now(), afterRestart: true });
      await enc.restart();
    }
  }

  snapshot() { return this.last; }
}
