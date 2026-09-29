import { accessSync, constants, readFileSync } from 'node:fs';
import { join, delimiter, isAbsolute } from 'node:path';

const TOOLS = {
  ffmpeg: 'VMSTREAM_FFMPEG',
  mediamtx: 'VMSTREAM_MEDIAMTX',
  sway: 'VMSTREAM_SWAY',
  chromium: 'VMSTREAM_CHROMIUM',
  'wf-recorder': 'VMSTREAM_WF_RECORDER',
  setpriv: 'VMSTREAM_SETPRIV',
  sh: 'VMSTREAM_SH',
  'systemd-run': 'VMSTREAM_SYSTEMD_RUN',
};

const executable = (p) => { try { accessSync(p, constants.X_OK); return true; } catch { return false; } };

export function tool(name, env = process.env) {
  const override = env[TOOLS[name] ?? ''];
  if (override) {
    if (isAbsolute(override) && executable(override)) return override;
    throw new Error(`${TOOLS[name]}=${override} is not an executable file`);
  }
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, name);
    if (executable(p)) return p;
  }
  if (name === 'setpriv' && executable('/run/current-system/sw/bin/setpriv')) return '/run/current-system/sw/bin/setpriv';
  if (name === 'sh' && executable('/bin/sh')) return '/bin/sh';
  throw new Error(`${name} not found on PATH; run inside nix-shell (shell.nix lists it) or set ${TOOLS[name] ?? 'its path'}`);
}

export function unwrapSway(p) {
  let head;
  try { head = readFileSync(p, { encoding: 'latin1' }).slice(0, 4096); } catch { return p; }
  if (!head.startsWith('#!')) return p;
  const m = /(\/nix\/store\/[^\s'"]*sway-unwrapped[^\s'"]*\/bin\/sway)\b/.exec(head);
  if (m) return m[1];
  const next = /exec[^\n]*?(\/nix\/store\/[^\s'"]+)/.exec(head);
  return next && next[1] !== p ? unwrapSway(next[1]) : p;
}

export function childPath(env = process.env) {
  const dirs = new Set();
  for (const n of Object.keys(TOOLS)) {
    try { dirs.add(tool(n, env).replace(/\/[^/]+$/, '')); } catch {}
  }
  dirs.add('/run/current-system/sw/bin');
  return [...dirs].join(delimiter);
}
