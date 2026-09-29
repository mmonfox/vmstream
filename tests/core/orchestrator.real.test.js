import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, constants, mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProfiles } from '../../core/profiles.js';
import { Disk } from '../../core/disk.js';
import { Slots } from '../../core/slots.js';
import { Snapshots } from '../../core/snapshots.js';
import { CoreActions } from '../../core/actions.js';
import { systemdLauncher, spawnLauncher } from '../../core/launch.js';

const ROOT = new URL('../../', import.meta.url).pathname;
const has = (cmd) => { try { execFileSync('sh', ['-c', cmd], { stdio: 'ignore' }); return true; } catch { return false; } };

const tmp = tmpdir();
const reflink = await (async () => {
  const a = join(tmp, `vmstream-reflink-${process.pid}`);
  try {
    await writeFile(a, 'x');
    await new Disk().clone(a, `${a}2`);
    return true;
  } catch {
    return false;
  } finally {
    await rm(a, { force: true });
    await rm(`${a}2`, { force: true });
  }
})();
const kvm = await access('/dev/kvm', constants.W_OK).then(() => true, () => false);
const tools = has('command -v bwrap && command -v qemu-img && command -v qemu-system-x86_64 && command -v socat');
const skip = !kvm ? 'needs /dev/kvm' : !tools ? 'needs bwrap, qemu and socat (nix-shell)' : !reflink ? `needs reflink copies in ${tmp} (btrfs or xfs)` : false;
const userSystemd = has('systemctl --user is-system-running || systemctl --user show -p Version');

test('real: snapshot twice, switch away and back, revert, undo, reset, undo the reset, take over', { skip, timeout: 90_000 }, async (t) => {
  const dir = await mkdtemp(join(tmp, 'vmstream-int-'));
  const dataRoot = join(dir, 'data');
  const all = await loadProfiles(join(ROOT, 'config/guests.js'));
  const profiles = { vista: { ...all.vista, memoryMb: 256 }, xp: { ...all.xp, memoryMb: 256 } };
  const disk = new Disk();
  for (const os of Object.keys(profiles)) {
    await mkdir(join(dataRoot, os, 'state'), { recursive: true });
    await disk.create(join(dataRoot, os, 'base.qcow2'), '64M');
  }
  const prefix = `vmstream-test${process.pid}`;
  const launcher = userSystemd ? systemdLauncher({ prefix }) : spawnLauncher();
  const failed = [];
  const stage = { system: (text) => failed.push(text) };
  const log = (m) => { if (!/the bar expected/.test(m)) failed.push(m); };
  const limits = { snapshots: { undoMinutes: 10, diskCapGiB: 400, diskFloorGiB: 1, tiers: [{ everyMinutes: 1, keepMinutes: 15 }] } };
  const newSlots = () => new Slots({ dataRoot, runRoot: join(dir, 'run'), profiles: () => profiles, launcher, disk });
  let slots = newSlots();
  const snaps = new Snapshots({ slots, disk, limits: () => limits, stage, log });
  const actions = new CoreActions({ slots, snaps, stage, log });
  t.after(async () => {
    for (const vm of [1, 2]) await slots.quit(vm).catch(() => {});
    if (userSystemd) for (const vm of [1, 2]) has(`systemctl --user stop ${prefix}-vm${vm}`);
    await rm(dir, { recursive: true, force: true });
  });

  const hmp = (line) => slots.slot(1).vmctl.cmd('human-monitor-command', { 'command-line': line });
  const write = (byte) => hmp(`qemu-io ide0-hd0 "write -P 0x${byte} 0 4096"`);
  const holds = async (byte, file = join(dataRoot, 'vista', 'run.qcow2')) => {
    await hmp('qemu-io ide0-hd0 "flush"');
    try {
      execFileSync('qemu-io', ['-r', '-U', '-f', 'qcow2', '-c', `read -P 0x${byte} 0 4096`, file], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };
  const act = async (change) => {
    await actions.carryOut(change);
    assert.deepEqual(failed, [], `${change.kind} went through`);
  };
  const stateFiles = async (os) => (await readdir(join(dataRoot, os, 'state'))).sort();

  await slots.exclusive(1, () => slots.boot(1, 'vista'));
  assert.equal(await slots.slot(1).vmctl.status(), 'running');

  await write('41');
  const first = await slots.exclusive(1, () => snaps.capture(1, 'rolling'));
  await write('42');
  const second = await slots.exclusive(1, () => snaps.capture(1, 'rolling'));
  await write('43');
  assert.deepEqual(await slots.slot(1).vmctl.chain(), ['/vm/run.qcow2', '/vm/base.qcow2'], 'the chain stays two deep');
  assert.ok(!(await stateFiles('vista')).some((f) => f.startsWith('ov-')), 'no overlay left');
  execFileSync('qemu-io', ['-r', '-U', '-f', 'qcow2', '-c', 'read -P 0x42 0 4096', snaps.files(second).qcow2], { stdio: 'ignore' });

  await act({ kind: 'os', vm: 1, os: 'xp' });
  assert.equal(slots.slot(1).os, 'xp');
  assert.ok((await stateFiles('vista')).includes('hib.mig'), 'vista hibernated');
  await act({ kind: 'os', vm: 1, os: 'vista' });
  assert.equal(slots.slot(1).os, 'vista');
  assert.ok(!(await stateFiles('vista')).includes('hib.mig'), 'the hibernation is used up');
  assert.ok((await stateFiles('xp')).includes('hib.mig'));
  assert.ok(await holds('43'), 'vista resumed where it was');

  await act({ kind: 'revert', vm: 1, os: 'vista', back: '2m', at: first.at });
  assert.equal(await slots.slot(1).vmctl.status(), 'running');
  assert.ok(await holds('41'), 'the disk is back at the first snapshot');
  assert.ok(!await holds('43'));
  assert.deepEqual(await slots.slot(1).vmctl.chain(), ['/vm/run.qcow2', '/vm/base.qcow2']);
  assert.ok(snaps.undo(1), 'an undo point was taken');

  await act({ kind: 'unrevert', vm: 1, os: 'vista' });
  assert.ok(await holds('43'), 'undo brings back the state before the revert');
  assert.equal(await slots.slot(1).vmctl.status(), 'running');

  await act({ kind: 'reset', vm: 1, os: 'vista' });
  assert.ok(await holds('00'), 'a fresh disk from the base');
  const point = snaps.systemPoint('vista');
  await act({ kind: 'unrevert', vm: 1, os: 'vista', at: point.at, point: 'system' });
  assert.ok(await holds('43'), 'the state before the reset is back');

  if (!userSystemd) return;
  await slots.detach(1);
  slots = newSlots();
  await slots.boot(1, 'vista');
  assert.equal(await slots.slot(1).vmctl.status(), 'running');
  assert.deepEqual(await slots.slot(1).vmctl.chain(), ['/vm/run.qcow2', '/vm/base.qcow2']);
  assert.ok(await holds('43'), 'the same guest');
});
