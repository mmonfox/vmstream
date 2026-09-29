import { join, resolve } from 'node:path';
import { mkdir, readFile, readdir, rm, open } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Slots, BASE, VMS } from './slots.js';
import { Disk } from './disk.js';
import { loadProfiles } from './profiles.js';
import { hostLauncher } from './launch.js';
import { runtimeRoot } from './sandbox.js';
import { drainFifo } from './audio.js';
import { bootFiles } from './qemu.js';

const run = promisify(execFile);
const MIN = 60_000;
export const ROOT = fileURLToPath(new URL('../', import.meta.url));

export function parsePpm(buf) {
  const m = buf.toString('latin1', 0, 64).match(/^P6\s+(\d+)\s+(\d+)\s+255\s/);
  if (!m) throw new Error('not a PPM');
  return { w: Number(m[1]), h: Number(m[2]), rgb: buf.subarray(m[0].length) };
}

export function stillRows(h) {
  return [Math.ceil(h * 0.04), h - Math.ceil(h * 0.07)];
}

const CELL = 16;

export function changedCells(a, b) {
  if (!a || !b || a.w !== b.w || a.h !== b.h) return null;
  const [y0, y1] = stillRows(a.h);
  const cols = Math.ceil(a.w / CELL);
  const out = new Set();
  for (let y = y0; y < y1; y++) {
    const row = Math.floor(y / CELL) * cols;
    for (let x = 0, i = y * a.w * 3; x < a.w; x++, i += 3) {
      if (a.rgb[i] !== b.rgb[i] || a.rgb[i + 1] !== b.rgb[i + 1] || a.rgb[i + 2] !== b.rgb[i + 2]) {
        out.add(row + Math.floor(x / CELL));
        const skip = CELL - 1 - (x % CELL);
        x += skip; i += skip * 3;
      }
    }
  }
  return out;
}

export function stillLimit(f) {
  const [y0, y1] = stillRows(f.h);
  const rows = Math.ceil(y1 / CELL) - Math.floor(y0 / CELL);
  return Math.max(2, Math.round(Math.ceil(f.w / CELL) * rows * 0.03));
}

async function settle(next, { quietMs, everyMs, deadline, late }) {
  const seen = [];
  let prev = null;
  const t0 = Date.now();
  for (;;) {
    const f = await next();
    const now = Date.now();
    seen.push([now, changedCells(f, prev)]);
    prev = f;
    while (seen.length && seen[0][0] < now - quietMs) seen.shift();
    if (now - t0 >= quietMs && seen.every(([, c]) => c)) {
      const all = new Set();
      for (const [, c] of seen) for (const x of c) all.add(x);
      if (all.size <= stillLimit(f)) return;
    }
    if (now > deadline) throw await late();
    await sleep(everyMs);
  }
}

export function pixelsDiffering(a, b) {
  if (!a || !b || a.w !== b.w || a.h !== b.h) return Infinity;
  let n = 0;
  for (let i = 0; i < a.rgb.length; i += 3) if (a.rgb[i] !== b.rgb[i] || a.rgb[i + 1] !== b.rgb[i + 1] || a.rgb[i + 2] !== b.rgb[i + 2]) n++;
  return n;
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

export async function runningSystems(runRoot = runtimeRoot()) {
  const out = new Set();
  try {
    const info = JSON.parse(await readFile(join(runRoot, 'core.json'), 'utf8'));
    if (info.pid && alive(info.pid)) for (const os of Object.values(info.vms ?? {})) if (os) out.add(os);
  } catch { }
  for (const vm of VMS) {
    const r = await run('systemctl', ['--user', 'show', '-p', 'ActiveState', '-p', 'ExecStart', `vmstream-vm${vm}`]).catch(() => null);
    if (!r || !/ActiveState=(active|activating|reloading)/.test(r.stdout)) continue;
    const m = / -name vmstream-vm\d+-([a-z0-9_]+)/.exec(r.stdout);
    if (m) out.add(m[1]);
  }
  return out;
}

export async function imageBusy(dataRoot, os, root = ROOT) {
  const dir = join(dataRoot, os);
  if ((await readdir(dir).catch(() => [])).includes('base.qcow2.part')) return 'its base.qcow2 is being written';
  for (const unit of [`vmstream-build-${os}-vm1`, `vmstream-prove-${os}-vm1`]) {
    const r = await run('systemctl', ['--user', 'show', '-p', 'ActiveState', '-p', 'ExecStart', unit]).catch(() => null);
    if (r && /ActiveState=(active|activating|reloading)/.test(r.stdout) && r.stdout.includes(`${dir}/`)) return `${unit} is running`;
  }
  for (const pid of await readdir('/proc').catch(() => [])) {
    if (!/^\d+$/.test(pid)) continue;
    const argv = (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).split('\0');
    if (!argv.some((a) => /images\/.*(build|prove)\.mjs$/.test(a)) || !argv.includes(os)) continue;
    const env = (await readFile(`/proc/${pid}/environ`, 'utf8').catch(() => '')).split('\0');
    const data = env.find((e) => e.startsWith('VMSTREAM_DATA='))?.slice('VMSTREAM_DATA='.length) || join(root, 'data');
    if (resolve(data) === resolve(dataRoot)) return `its image build is running (pid ${pid})`;
  }
  return null;
}

async function lock(file) {
  for (let i = 0; i < 2; i++) {
    try {
      const fh = await open(file, 'wx');
      await fh.writeFile(`${process.pid}\n`);
      await fh.close();
      return () => rm(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number((await readFile(file, 'utf8').catch(() => '')).trim());
      if (pid && alive(pid)) throw new Error(`its base state is being made already (pid ${pid})`);
      await rm(file, { force: true });
    }
  }
  throw new Error(`couldn't take ${file}`);
}

async function grabPpm(s, work) {
  await s.vmctl.cmd('screendump', { filename: '/vm/.still.ppm', format: 'ppm' });
  return parsePpm(await readFile(join(work, '.still.ppm')));
}

export async function makeBase(os, {
  root = ROOT,
  dataRoot = process.env.VMSTREAM_DATA ?? join(root, 'data'),
  runRoot = runtimeRoot(),
  profiles = null,
  disk = new Disk(),
  launcher = hostLauncher({ prefix: `vmstream-base-${os}` }),
  makeVmctl, makeHelper, pathEnv, qemuVersion,
  running = () => runningSystems(runRoot),
  busy = () => imageBusy(dataRoot, os, root),
  grab = grabPpm,
  audio = true,
  log = (m) => console.log(m),
  readyMs = 15 * MIN, quietMs = 10_000, everyMs = 1000,
  ready = null, resume = false, started = () => {},
} = {}) {
  profiles ??= await loadProfiles(join(root, 'config', 'guests.js'));
  const p = profiles[os];
  if (!p) throw new Error(`no system called ${os}`);
  if (p.gpu) throw new Error(`${os} draws on the GPU, and QEMU can't save a GPU's state: it has no base state, and a new disk boots cold`);
  const dir = join(dataRoot, os);
  if (!await disk.exists(join(dir, 'base.qcow2'))) throw new Error(`${os} has no image yet (${join(dir, 'base.qcow2')})`);
  if ((await running()).has(os)) throw new Error(`${os} is running in vmstream core: switch its VM to another system, or stop core, first`);
  const why = await busy();
  if (why) throw new Error(`${os}'s image is being built: ${why}`);

  await mkdir(dir, { recursive: true });
  const unlock = await lock(join(dir, '.base-build.lock'));
  const build = join(dir, '.base-build');
  const work = join(build, os);
  const runDir = join(runRoot, 'base', os);
  let slots = null, drain = null;
  const t0 = Date.now();
  const secs = () => Math.round((Date.now() - t0) / 1000);
  try {
    if (await launcher.isActive(1)) {
      log(`${os}: stopping the QEMU of a base build that didn't finish`);
      await launcher.handle(1).kill();
    }
    await rm(build, { recursive: true, force: true });
    await rm(runDir, { recursive: true, force: true });
    await mkdir(join(work, 'state'), { recursive: true, mode: 0o700 });
    const image = await disk.identity(join(dir, 'base.qcow2'));
    await disk.clone(join(dir, 'base.qcow2'), join(work, 'base.qcow2'));
    for (const f of bootFiles(p)) await disk.clone(join(dir, f), join(work, f));
    if (resume) for (const f of [BASE.state, BASE.disk, BASE.info]) if (await disk.exists(join(dir, f))) await disk.clone(join(dir, f), join(work, f));
    if (audio && p.audio && p.audio !== 'none') drain = drainFifo(join(runDir, 'vm1', 'audio.fifo'));
    slots = new Slots({
      dataRoot: build, runRoot: runDir, profiles: () => ({ [os]: p }), launcher, disk, makeVmctl, makeHelper, pathEnv, qemuVersion,
      baseStates: resume, clockRetryMs: [],
    });
    await slots.exclusive(1, () => slots.boot(1, os));
    const s = slots.slot(1);
    log(`${os}: ${resume ? 'resuming its base state' : 'booting'}${launcher.unit ? ` (${launcher.unit(1)})` : ''}`);
    started(join(runDir, 'vm1'));
    const deadline = t0 + readyMs;
    const failed = async (what) => {
      await s.vmctl.screendump('/vm/base.failed.png').catch(() => {});
      await disk.move(join(work, 'base.failed.png'), join(dir, 'base.failed.png')).catch(() => {});
      return new Error(`${os}: ${what} after ${Math.round(readyMs / 1000)} s; its screen then: ${join(dir, 'base.failed.png')}`);
    };

    if (ready) {
      await ready({ slot: s, screen: () => grab(s, work), still: (ms = quietMs) => settle(() => grab(s, work), { quietMs: ms, everyMs, deadline: Infinity, late: () => failed('the screen never stayed still') }) });
    } else if (s.helper) {
      while (!await s.helper.ping().catch(() => null)) {
        if (Date.now() > deadline) throw await failed('no answer from its guest helper');
        await sleep(everyMs);
      }
      log(`${os}: its guest helper answers (${secs()} s)`);
    }
    const ref = ready ? null : await readFile(join(dir, 'build', 'desktop.ppm')).then(parsePpm, () => null);
    if (ref) {
      while (pixelsDiffering(await grab(s, work), ref) > ref.w * ref.h * 0.01) {
        if (Date.now() > deadline) throw await failed('its desktop never looked like the one its image build kept');
        await sleep(everyMs);
      }
      log(`${os}: looks like its image build's desktop (${secs()} s)`);
    }
    for (const [ms, key] of ready ? [] : p.baseKeys ?? []) {
      await sleep(ms);
      if (!key) continue;
      await s.vmctl.combo([key], 120);
      log(`${os}: pressed ${key} (${secs()} s)`);
    }
    if (!ready && !p.baseKeys?.length) await settle(() => grab(s, work), { quietMs, everyMs, deadline, late: () => failed('the screen never stayed still') });
    const readyS = secs();
    log(`${os}: ${p.baseKeys?.length ? 'where its keys lead' : 'at its desktop'} (${readyS} s)`);

    if (s.helper && !await s.helper.setTime().catch(() => false)) log(`${os}: its clock wasn't set; core sets it after every resume anyway`);
    await s.vmctl.screendump(`/vm/${BASE.png}`);
    const fingerprint = await slots.fingerprint(p);
    const qemu = await slots.version();
    await slots.exclusive(1, () => slots.hibernate(1));
    const pointer = (await disk.readJson(join(work, 'state', 'hib.json')))?.pointer ?? null;

    if ((await running()).has(os)) log(`${os}: core started it meanwhile; its next reset resumes this base state`);
    if (await disk.identity(join(dir, 'base.qcow2')) !== image) throw new Error(`${os}'s base.qcow2 was replaced while its base state was being made; nothing saved`);
    await disk.remove(join(dir, BASE.info));
    await disk.move(join(work, 'run.qcow2'), join(dir, BASE.disk));
    await disk.move(join(work, 'state', 'hib.mig'), join(dir, BASE.state));
    await disk.move(join(work, BASE.png), join(dir, BASE.png));
    await disk.remove(join(dir, 'base.failed.png'));
    const files = {};
    for (const f of [BASE.state, BASE.disk]) files[f] = await disk.identity(join(dir, f));
    files['base.qcow2'] = image;
    const info = {
      os, created: Date.now(), readyS, pointer, fingerprint, qemu, files,
      bytes: { state: await disk.size(join(dir, BASE.state)), disk: await disk.size(join(dir, BASE.disk)) },
    };
    await disk.writeJson(join(dir, BASE.info), info);
    log(`${os}: base state saved (${secs()} s in all)`);
    return info;
  } finally {
    if (slots?.slot(1).vmctl) await slots.quit(1).catch(() => {});
    drain?.close();
    await rm(build, { recursive: true, force: true }).catch(() => {});
    await rm(runDir, { recursive: true, force: true }).catch(() => {});
    await unlock();
  }
}

export async function baseStates({ root = ROOT, dataRoot = process.env.VMSTREAM_DATA ?? join(root, 'data'), disk = new Disk(), pathEnv, qemuVersion } = {}) {
  const profiles = await loadProfiles(join(root, 'config', 'guests.js'));
  const slots = new Slots({ dataRoot, profiles: () => profiles, launcher: null, disk, pathEnv, qemuVersion });
  const out = [];
  for (const os of Object.keys(profiles)) {
    if (!await disk.exists(join(dataRoot, os, 'base.qcow2'))) continue;
    out.push({ os, ...await slots.baseState(os) });
  }
  return out;
}
