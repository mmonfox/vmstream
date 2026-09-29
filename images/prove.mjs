#!/usr/bin/env node
import { copyFile, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Slots } from '../core/slots.js';
import { Snapshots } from '../core/snapshots.js';
import { Disk } from '../core/disk.js';
import { systemdLauncher } from '../core/launch.js';
import { runtimeRoot } from '../core/sandbox.js';
import { Frame, profile, DATA } from './vm.js';

const MiB = 1048576;
const limits = { snapshots: { undoMinutes: 10, diskCapGiB: 400, diskFloorGiB: 1, tiers: [{ everyMinutes: 1, keepMinutes: 15 }] } };

export async function prove(os, sys, { log = console.log } = {}) {
  const p = await profile(os);
  const disk = new Disk();
  const dataRoot = join(DATA, os, 'build', 'prove');
  const shots = join(DATA, os, 'build');
  await rm(dataRoot, { recursive: true, force: true });
  await mkdir(join(dataRoot, os, 'state'), { recursive: true });
  await disk.clone(join(DATA, os, 'base.qcow2'), join(dataRoot, os, 'base.qcow2'));
  const launcher = systemdLauncher({ prefix: `vmstream-prove-${os}` });
  const slots = new Slots({ dataRoot, runRoot: join(runtimeRoot(), 'build', `prove-${os}`), profiles: () => ({ [os]: p }), launcher, disk });
  const errors = [];
  const snaps = new Snapshots({ slots, disk, limits: () => limits, log: (m) => errors.push(m) });
  const dir = join(dataRoot, os);
  const vmctl = () => slots.slot(1).vmctl;
  const frame = async () => {
    await vmctl().cmd('screendump', { filename: '/vm/.frame.ppm', format: 'ppm' });
    return Frame.parse(await readFile(join(dir, '.frame.ppm')));
  };
  const shot = async (name) => {
    await vmctl().screendump(`/vm/proof-${name}.png`);
    await copyFile(join(dir, `proof-${name}.png`), join(shots, `proof-${name}.png`));
  };
  const waitReady = async (what, timeoutMs) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const f = await frame();
      if (await sys.ready(f)) return f;
      if (Date.now() > end) { await shot(`timeout-${what}`).catch(() => {}); throw new Error(`${os}: not ready after ${what} (${timeoutMs / 1000} s)`); }
      await sleep(500);
    }
  };
  const pointer = async (what) => {
    const [w, h] = p.size, from = [Math.floor(w / 2), Math.floor(h / 2)], to = [Math.floor(w / 4), Math.floor(h / 4)];
    const near = (a, b, [x, y]) => a.diff(b, [x - 2, y - 2, 18, 24]);
    const before = await frame();
    await vmctl().move(...to);
    await sleep(1000);
    const moved = await frame();
    await vmctl().move(...from);
    await sleep(1000);
    const back = await frame();
    const r = { left: near(moved, before, from), arrived: near(moved, before, to), backAtStart: near(back, before, to) === 0 && near(back, before, from) === 0 };
    out[`pointer${what}`] = r;
    if (r.left < 10 || r.arrived < 10 || !r.backAtStart) throw new Error(`${os}: the pointer didn't start in the middle after ${what}: ${JSON.stringify(r)}`);
    log(`${os}: pointer started in the middle after ${what}`);
  };
  const size = async (f) => ((await stat(f).catch(() => ({ size: 0 }))).size / MiB).toFixed(1);
  const timed = async (fn) => { const t = Date.now(); const r = await fn(); return [r, +((Date.now() - t) / 1000).toFixed(1)]; };
  const out = { os, base: `${await size(join(DATA, os, 'base.qcow2'))} MiB` };

  try {
    let [, s] = await timed(() => slots.exclusive(1, () => slots.boot(1, os)));
    const [, readyS] = await timed(() => waitReady('boot', sys.bootMs ?? 300_000));
    out.coldBoot = { qemuS: s, readyS: +(s + readyS).toFixed(1) };
    await shot('1-booted');
    log(`${os}: booted and ready in ${out.coldBoot.readyS} s`);
    if (sys.pointerCheck) await pointer('the cold boot');

    const [rec, snapS] = await timed(() => slots.exclusive(1, () => snaps.capture(1, 'bookmark', 'proof')));
    const files = snaps.files(rec);
    out.snapshot = { s: snapS, mig: `${await size(files.mig)} MiB`, qcow2: `${await size(files.qcow2)} MiB` };
    if ((await vmctl().status()) !== 'running') throw new Error(`${os}: not running after the snapshot`);
    const chain = await vmctl().chain();
    if (chain.length !== 2) throw new Error(`${os}: disk chain after the snapshot is ${chain.join(' <- ')}`);
    await waitReady('snapshot', 30_000);
    log(`${os}: live snapshot ${rec.id} in ${snapS} s (RAM ${out.snapshot.mig}, disk ${out.snapshot.qcow2})`);

    const still = await frame();
    [, s] = await timed(() => slots.exclusive(1, () => slots.hibernate(1)));
    out.hibernate = { s, mig: `${await size(join(dir, 'state', 'hib.mig'))} MiB` };
    [, s] = await timed(() => slots.exclusive(1, () => slots.boot(1, os)));
    const after = await waitReady('resume', 60_000);
    const moved = after.diff(still, sys.box ?? [0, 0, 1, 1]);
    out.resume = { s, pixelsChanged: moved };
    await shot('2-resumed');
    if (moved > (sys.tolerance ?? 0)) throw new Error(`${os}: the screen after the resume differs from before it (${moved} pixels)`);
    log(`${os}: hibernated in ${out.hibernate.s} s (${out.hibernate.mig}), resumed in ${s} s, same screen`);

    [, s] = await timed(() => slots.exclusive(1, () => snaps.fresh(1, { keep: true })));
    const [, resetReadyS] = await timed(() => waitReady('reset', sys.bootMs ?? 300_000));
    out.reset = { s, readyS: +(s + resetReadyS).toFixed(1) };
    await shot('3-reset');
    log(`${os}: reset and ready in ${out.reset.readyS} s`);
    if (sys.pointerCheck) await pointer('the reset');

    [, s] = await timed(() => slots.exclusive(1, () => snaps.restore(1, rec)));
    await waitReady('restore', 60_000);
    out.restore = { s };
    await shot('4-restored');
    log(`${os}: snapshot restored in ${s} s`);
  } finally {
    await slots.quit(1).catch(() => {});
    await rm(dataRoot, { recursive: true, force: true });
  }
  if (errors.length) throw new Error(`${os}: core reported: ${errors.join('; ')}`);
  return out;
}

if (import.meta.main) {
  const os = process.argv[2];
  const mod = { templeos: './templeos.js', android: './android.js', tinycore: './tinycore.js', ubuntu: './ubuntu.js' }[os];
  if (!mod) { console.error('usage: prove.mjs templeos | tinycore | ubuntu | android'); process.exit(2); }
  const t0 = Date.now();
  const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s] ${m}`);
  const sys = (await import(mod)).proof(os);
  log(`proof: ${JSON.stringify(await prove(os, sys, { log }))}`);
}
