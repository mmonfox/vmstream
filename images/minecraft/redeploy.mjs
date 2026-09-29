#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, readdir, rm, mkdir, rename, stat, readlink, realpath } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runningSystems } from '../../core/base.js';
import { REBUILDING } from '../../core/slots.js';

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DATA = process.env.VMSTREAM_DATA ?? join(ROOT, 'data');
const OS = 'minecraft';
const DIR = join(DATA, OS);
const MACHINES = [OS, `${OS}@vm2`];
const WORK = join(DIR, 'build', 'redeploy');
const HOME = '/home/player/.minecraft';
const KEEP = ['saves', 'vmstream-worlds'];
const WAIT_EVERY_MS = 30_000;
const log = (m) => console.log(`redeploy: ${m}`);
const exists = (p) => stat(p).then(() => true, () => false);
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };

function loud(cmd, args, opts = {}) {
  return new Promise((ok, fail) => {
    const p = spawn(cmd, args, { stdio: 'inherit', ...opts });
    p.on('exit', (code) => (code === 0 ? ok() : fail(new Error(`${cmd} ${args.join(' ')}: exit ${code}`))));
    p.on('error', fail);
  });
}

async function partOffset(raw) {
  const { stdout } = await run('sfdisk', ['-J', raw]);
  const p = JSON.parse(stdout).partitiontable.partitions[0];
  return p.start * 512;
}

const fs = (raw, off) => `${raw}?offset=${off}`;

async function fsck(dev, fix) {
  try {
    await run('e2fsck', [fix ? '-fy' : '-fn', dev]);
  } catch (e) {
    if (fix && e.code === 1) return;
    throw new Error(`e2fsck ${dev}: exit ${e.code}: ${String(e.stdout ?? '').split('\n').slice(-4).join(' ')}`);
  }
}

const dbg = async (dev, req) => (await run('debugfs', ['-R', req, dev], { maxBuffer: 64 * 1024 * 1024 })).stdout;

let image = arg('--image');
if (!image) {
  log('building images/minecraft (nix-build)');
  await loud('nix-build', [join(ROOT, 'images/minecraft'), '-o', join(DIR, 'image.next')]);
  image = join(DIR, 'image.next');
}
const fresh = await realpath(join(image, 'nixos.qcow2'));
const current = await realpath(join(DIR, 'image', 'nixos.qcow2')).catch(() => null);
const swapped = fresh === current;

async function toMove(m) {
  const runDisk = join(DATA, m, 'run.qcow2');
  if (!await exists(runDisk)) return false;
  const hib = await readFile(join(DATA, m, 'state', 'hib.json'), 'utf8').then(JSON.parse, () => null);
  if (hib?.ram) return false;
  const { stdout } = await run('qemu-img', ['info', '-U', '--output=json', runDisk]);
  return !swapped || JSON.parse(stdout)['backing-filename'] !== 'base.qcow2';
}
if (swapped && !(await Promise.all(MACHINES.map(toMove))).some(Boolean)) {
  log(`${fresh} is already the image in use, and every disk is on it; nothing to do`);
  process.exit(0);
}

for (let said = false; ; said = true) {
  const busy = [...await runningSystems()].includes(OS);
  const parked = (await Promise.all(MACHINES.map((m) => exists(join(DATA, m, 'state', 'park.json'))))).some(Boolean);
  if (!busy && !parked) break;
  if (!said) log(`Minecraft ${busy ? 'runs on a VM' : 'is parked'}: waiting until it doesn't (checks every ${WAIT_EVERY_MS / 1000} s)`);
  await sleep(WAIT_EVERY_MS);
}
const lockFile = join(DIR, REBUILDING);
await writeFile(lockFile, JSON.stringify({ pid: process.pid, since: Date.now() }));
const unlock = () => rm(lockFile, { force: true });
process.on('SIGINT', async () => { await unlock(); process.exit(130); });
if ([...await runningSystems()].includes(OS)) {
  await unlock();
  log('Minecraft started just now; run this again once it is switched away');
  process.exit(1);
}

try {
  await rm(WORK, { recursive: true, force: true });
  await mkdir(WORK, { recursive: true });

  const machines = [];
  for (const m of MACHINES) {
    const runDisk = join(DATA, m, 'run.qcow2');
    if (!await exists(runDisk)) continue;
    if (!await toMove(m)) { log(`${m}: hibernated with its RAM, or on the new image already; left as it is`); continue; }
    const w = join(WORK, m);
    await mkdir(join(w, 'out'), { recursive: true });
    const raw = join(w, 'old.raw');
    log(`${m}: reading its disk`);
    await loud('nice', ['-n', '10', 'qemu-img', 'convert', '-O', 'raw', runDisk, raw]);
    const dev = join(w, 'old.part');
    await run('dd', [`if=${raw}`, `of=${dev}`, 'bs=512', `skip=${(await partOffset(raw)) / 512}`, 'conv=sparse', 'status=none']);
    await rm(raw);
    await fsck(dev, true);
    const got = [];
    for (const k of KEEP) {
      if (!/^Inode:/.test(await dbg(dev, `stat ${HOME}/${k}`).catch(() => ''))) continue;
      await dbg(dev, `rdump ${HOME}/${k} ${join(w, 'out')}`);
      got.push(k);
    }
    await rm(dev);
    const worlds = got.includes('saves') ? await readdir(join(w, 'out', 'saves')) : [];
    const copies = got.includes('vmstream-worlds') ? await readdir(join(w, 'out', 'vmstream-worlds')) : [];
    log(`${m}: ${worlds.length} worlds (${worlds.join(', ') || 'none'}), ${copies.length} world copies`);
    machines.push({ m, w, got });
  }

  if (!swapped) {
    await loud('cp', ['--reflink=auto', fresh, join(DIR, 'base.qcow2.new')]);
    await run('chmod', ['644', join(DIR, 'base.qcow2.new')]);
    await loud(process.execPath, [join(ROOT, 'images/swapbase.mjs'), OS]);
    await rm(join(DIR, 'image'), { force: true });
    await run('ln', ['-s', await readlink(image).catch(() => image), join(DIR, 'image')]);
  }

  const base = join(WORK, 'base.qcow2');
  await loud('cp', ['--reflink=auto', join(DIR, 'base.qcow2'), base]);
  const q = (s) => `"${s.replace(/"/g, '\\"')}"`;
  for (const { m, w, got } of machines) {
    const raw = join(w, 'new.raw');
    await loud('nice', ['-n', '10', 'qemu-img', 'convert', '-O', 'raw', base, raw]);
    const dev = fs(raw, await partOffset(raw));
    const cmds = [];
    const own = [];
    const put = (dir, into) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const from = join(dir, e.name), to = `${into}/${e.name}`;
        if (e.isDirectory()) { cmds.push(`mkdir ${q(to)}`); own.push(to); put(from, to); }
        else if (e.isFile()) { cmds.push(`write ${q(from)} ${q(to)}`); own.push(to); }
      }
    };
    cmds.push(`mkdir ${HOME}`); own.push(HOME);
    for (const k of got) { cmds.push(`mkdir ${HOME}/${k}`); own.push(`${HOME}/${k}`); put(join(w, 'out', k), `${HOME}/${k}`); }
    for (const p of own) cmds.push(`sif ${q(p)} uid 1000`, `sif ${q(p)} gid 100`);
    await writeFile(join(w, 'cmds.txt'), `${cmds.join('\n')}\n`);
    const { stdout, stderr } = await run('debugfs', ['-w', '-f', join(w, 'cmds.txt'), dev], { maxBuffer: 256 * 1024 * 1024 });
    const bad = `${stdout}\n${stderr}`.split('\n').filter((l) => /error|Could not|not found|No free space/i.test(l) && !/File exists/.test(l));
    if (bad.length) throw new Error(`${m}: writing the worlds: ${bad.slice(0, 3).join(' | ')}`);
    await fsck(dev, false);
    const newRun = join(WORK, `${m}.run.qcow2`);
    await loud('nice', ['-n', '10', 'qemu-img', 'convert', '-f', 'raw', '-O', 'qcow2', '-B', 'base.qcow2', '-F', 'qcow2', raw, newRun], { cwd: WORK });
    await rm(raw);
    const into = join(DATA, m);
    for (const n of await readdir(into)) if (/^run-before-\d+\.qcow2$/.test(n)) await rm(join(into, n));
    const stamp = new Date().toISOString().slice(0, 19).replace(/\D/g, '');
    await rename(join(into, 'run.qcow2'), join(into, `run-before-${stamp}.qcow2`));
    await rename(newRun, join(into, 'run.qcow2'));
    await run('chmod', ['644', join(into, 'run.qcow2')]);
    log(`${m}: run.qcow2 is on the new image, with its worlds; the old one is run-before-${stamp}.qcow2`);
  }
  await rm(WORK, { recursive: true, force: true });
  log(`done: ${relative(ROOT, fresh)} is Minecraft's image`);
} catch (e) {
  log(`stopped: ${e.message}`);
  process.exitCode = 1;
} finally {
  await unlock();
}
