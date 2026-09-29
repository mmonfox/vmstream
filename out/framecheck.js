import { spawn } from 'node:child_process';

const SLOT_MS = 1000 / 60;

export function decodeBars(bytes) {
  let frame = 0, slot = 0;
  for (let b = 0; b < 16; b++) {
    frame = (frame << 1) | (bytes[b] > 127 ? 1 : 0);
    slot = (slot << 1) | (bytes[16 + b] > 127 ? 1 : 0);
  }
  return { frame, slot };
}

const wrapDiff = (a, b) => (b - a + 0x10000) & 0xffff;

export function summarise(samples) {
  const n = samples.length;
  const out = { frames: n, seconds: 0, fps: 0, repeats: 0, missing: 0, pageSkips: 0, steady: 0, worstGapMs: 0, histogram: {} };
  if (n < 2) return out;
  out.seconds = samples[n - 1].t - samples[0].t;
  out.fps = out.seconds > 0 ? (n - 1) / out.seconds : 0;
  let steady = 0;
  for (let i = 1; i < n; i++) {
    const a = samples[i - 1], b = samples[i];
    const df = wrapDiff(a.frame, b.frame), ds = wrapDiff(a.slot, b.slot);
    if (df === 0) out.repeats++;
    else if (ds > 1 && ds < 0x8000) out.missing += ds - 1;
    if (df > 0 && ds > df) out.pageSkips += ds - df;
    if (df === 1 && ds === 1) steady++;
    const key = df > 4 ? '>4' : String(df);
    out.histogram[key] = (out.histogram[key] ?? 0) + 1;
    out.worstGapMs = Math.max(out.worstGapMs, (b.t - a.t) * 1000);
  }
  out.steady = steady / (n - 1);
  out.fps = Math.round(out.fps * 100) / 100;
  out.seconds = Math.round(out.seconds * 100) / 100;
  out.steady = Math.round(out.steady * 10000) / 100;
  out.worstGapMs = Math.round(out.worstGapMs * 10) / 10;
  return out;
}

export function readBars(input, { ffmpeg = 'ffmpeg', skipS = 0, durationS, inputArgs = [], signal } = {}) {
  const args = ['-hide_banner', '-nostats', '-loglevel', 'info', ...inputArgs];
  if (skipS) args.push('-ss', String(skipS));
  args.push('-i', input);
  if (durationS) args.push('-t', String(durationS));
  args.push('-an', '-vf', 'crop=w=iw*0.15:h=ih/30:x=0:y=0,scale=16:2:flags=area,format=gray,showinfo',
    '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1');
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], signal });
    const times = [];
    const chunks = [];
    let errTail = '';
    let lineBuf = '';
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', (d) => {
      lineBuf += d;
      let i;
      while ((i = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, i);
        lineBuf = lineBuf.slice(i + 1);
        const m = / n:\s*\d+ pts:\s*-?\d+ pts_time:(-?[\d.e+-]+)/.exec(line);
        if (m) times.push(Number(m[1]));
        else errTail = (errTail + line + '\n').slice(-2000);
      }
    });
    p.stdout.on('data', (d) => chunks.push(d));
    p.on('error', reject);
    p.on('close', (code, sig) => {
      const buf = Buffer.concat(chunks);
      const count = Math.min(Math.floor(buf.length / 32), times.length);
      if (!count && code !== 0) return reject(new Error(`ffmpeg exited ${code ?? sig}: ${errTail}`));
      const samples = [];
      for (let i = 0; i < count; i++) samples.push({ ...decodeBars(buf.subarray(i * 32, i * 32 + 32)), t: times[i] });
      resolve({ samples, summary: summarise(samples) });
    });
  });
}

export async function recordAndRead(url, { ffmpeg = 'ffmpeg', seconds = 10, file, inputArgs = ['-rtsp_transport', 'tcp'] } = {}) {
  await new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', ...inputArgs, '-i', url, '-t', String(seconds),
      '-map', '0:v:0', '-c', 'copy', '-y', '-f', 'matroska', file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`recording ${url} failed: ${err.slice(-500)}`))));
  });
  return readBars(file, { ffmpeg });
}

export { SLOT_MS };
