import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProfiles } from '../../core/profiles.js';
import { Slots, BASE } from '../../core/slots.js';
import { Snapshots } from '../../core/snapshots.js';
import { qemuArgv, lanMac, stateFingerprint } from '../../core/qemu.js';
import { makeBase, changedCells, stillRows, stillLimit } from '../../core/base.js';
import { FakeDisk, FakeLauncher, FakeVmctl } from './fakes.js';

const ROOT = new URL('../../', import.meta.url).pathname;
const profiles = await loadProfiles(join(ROOT, 'config/guests.js'));
const QEMU = 'QEMU emulator version 11.1.0';
const CONNECT = 'socat - UNIX-CONNECT:{path}';

class FakeHelper {
  pings = 0;
  times = 0;
  constructor(opts = {}) { this.opts = opts; }
  async ping() { this.pings++; return this.pings > (this.opts.bootPings ?? 0) ? 'vmhelper 1' : null; }
  async setTime() { this.times++; return true; }
  async find() { return null; }
  close() {}
}

function frame(w, h, boxes = []) {
  const rgb = Buffer.alloc(w * h * 3, 90);
  for (const [x, y, bw, bh, v] of boxes) {
    for (let yy = y; yy < y + bh; yy++) for (let xx = x; xx < x + bw; xx++) rgb.fill(v ?? 255, (yy * w + xx) * 3, (yy * w + xx) * 3 + 3);
  }
  return { w, h, rgb };
}

async function rig(t, { qemu = QEMU, helper = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-base-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataRoot = join(dir, 'data');
  const runRoot = join(dir, 'run');
  const disk = new FakeDisk();
  for (const os of ['vista', 'templeos', 'win10']) disk.put(join(dataRoot, os, 'base.qcow2'), { bytes: 6 * 1024 ** 3 });
  const launcher = new FakeLauncher();
  const vmctls = [];
  const helpers = [];
  const logs = [];
  const version = { qemu };
  const makeHelper = () => { const h = new FakeHelper(helper); helpers.push(h); return h; };
  const ctl = (root) => (path, p, vm, at, dataDir) => {
    const v = new FakeVmctl({ disk, launcher, dataRoot: root(p.os), profile: p, vm, at });
    if (dataDir) v.dataDir = dataDir;
    vmctls.push(v);
    return v;
  };
  const common = { disk, makeHelper, pathEnv: async () => '/bin', qemuVersion: async () => version.qemu };
  const core = (profilesNow = () => profiles) => new Slots({ dataRoot, runRoot, profiles: profilesNow, launcher, makeVmctl: ctl(() => dataRoot), log: (m) => logs.push(m), ...common });
  const base = (os, o = {}) => makeBase(os, {
    root: ROOT, dataRoot, runRoot, profiles, launcher, makeVmctl: ctl((x) => join(dataRoot, x, '.base-build')),
    running: async () => new Set(), busy: async () => null, audio: false, log: (m) => logs.push(m),
    quietMs: 30, everyMs: 2, readyMs: 2000, grab: o.grab ?? (async (s) => frame(...s.profile.size)), ...common, ...o,
  });
  const d = (os, ...p) => join(dataRoot, os, ...p);
  return { dir, dataRoot, runRoot, disk, launcher, vmctls, helpers, logs, version, core, base, d };
}

test('a system has one LAN MAC in either slot, and a state fits a command line whichever slot made it', () => {
  const macs = Object.keys(profiles).map(lanMac);
  assert.equal(new Set(macs).size, macs.length, 'every system its own');
  for (const m of macs) assert.match(m, /^52:54:00:77:[0-9a-f]{2}:[0-9a-f]{2}$/);
  const p = profiles.vista;
  const a1 = qemuArgv(p, 1, { connect: CONNECT, incoming: true, keepOnShutdown: true });
  const a2 = qemuArgv(p, 2, { connect: CONNECT, incoming: true, keepOnShutdown: true });
  assert.deepEqual(a1.filter((x, i) => a1[i - 1] !== '-name'), a2.filter((x, i) => a2[i - 1] !== '-name'), 'only the name differs');
  assert.ok(a1.some((x) => x.includes(`mac=${lanMac('vista')}`)));
  const fp = stateFingerprint(a1, QEMU);
  assert.equal(stateFingerprint(a2, QEMU), fp);
  assert.equal(stateFingerprint(qemuArgv(p, 1, { connect: CONNECT }), QEMU), fp, 'incoming and -no-shutdown don\'t matter');
  assert.notEqual(stateFingerprint(qemuArgv({ ...p, memoryMb: 1024 }, 1, { connect: CONNECT }), QEMU), fp, 'memory does');
  assert.notEqual(stateFingerprint(qemuArgv({ ...p, audio: 'hda' }, 1, { connect: CONNECT }), QEMU), fp, 'devices do');
  assert.notEqual(stateFingerprint(a1, 'QEMU emulator version 11.2.0'), fp, 'the QEMU version does');
  const g = a1.indexOf('-global');
  assert.ok(g > 0, 'the pc machine has its -global');
  assert.notEqual(stateFingerprint([...a1.slice(0, g), ...a1.slice(g + 2)], QEMU), fp, 'and -global lines count');
});

test('a still screen: the clock bands, a blinking cursor and a scrolling title don\'t count, a window does', () => {
  const [w, h] = [1024, 768];
  const [top, bottom] = stillRows(h);
  assert.deepEqual([top, bottom], [31, 714]);
  const a = frame(w, h);
  assert.equal(changedCells(a, frame(w, h, [[900, 740, 100, 20], [0, 0, 60, 20]])).size, 0, 'the taskbar clock and the status bar clock');
  assert.deepEqual([...changedCells(a, frame(w, h, [[500, 400, 8, 16]]))], [25 * 64 + 31], 'a text cursor is one square');
  assert.ok(changedCells(a, frame(w, h, [[384, 96, 240, 8]])).size <= stillLimit(a), 'TempleOS scrolling a window title in place');
  assert.ok(changedCells(a, frame(w, h, [[300, 200, 300, 200]])).size > stillLimit(a), 'a window opening');
  assert.equal(changedCells(a, frame(640, 480)), null, 'a mode change');
  assert.equal(changedCells(a, null), null);
  assert.equal(stillLimit(frame(640, 480)), 32);
});

test('base makes the desktop state with core\'s own command line, and a first start resumes it', async (t) => {
  const r = await rig(t, { helper: { bootPings: 3 } });
  let n = 0;
  const grab = async () => {
    n++;
    if (n < 6) return frame(1024, 768, [[100 * n, 300, 200, 200]]);
    return frame(1024, 768, [[0, 0, 60, 20, n % 250], [960, 740, 60, 20, n % 250], ...(n % 2 ? [[400, 400, 8, 16]] : [])]);
  };
  const info = await r.base('vista', { grab });
  assert.ok(r.helpers[0].pings > 3, 'waited for the guest helper');
  assert.equal(r.helpers[0].times, 1, 'set the clock before saving');
  assert.ok(n >= 7, 'waited for a still screen');
  const qemuStarted = r.launcher.started[0];
  assert.equal(qemuStarted.os, 'vista');
  assert.ok(qemuStarted.argv.includes('-no-shutdown') && !qemuStarted.argv.includes('-incoming'), 'a cold boot with core\'s argv');
  assert.ok(qemuStarted.argv.includes('bwrap') || qemuStarted.argv[0] === 'bwrap', 'in the sandbox');
  assert.ok(qemuStarted.argv.includes(join(r.dataRoot, 'vista', '.base-build', 'vista')), 'on its own copy of the image');
  for (const f of Object.values(BASE)) assert.ok(await r.disk.exists(r.d('vista', f)), f);
  assert.equal(r.disk.files.get(r.d('vista', BASE.disk)).backing, 'base.qcow2');
  assert.ok(!r.disk.ops.some((o) => /^(overlay|rebase|commit|move|remove) \S*\/vista\/base\.qcow2\b/.test(o)), 'base.qcow2 never written');
  assert.ok(!r.disk.files.has(r.d('vista', 'run.qcow2')), 'no run disk of core\'s made');
  await assert.rejects(stat(r.d('vista', '.base-build')), /ENOENT/);
  await assert.rejects(stat(r.d('vista', '.base-build.lock')), /ENOENT/);
  const saved = await r.disk.readJson(r.d('vista', BASE.info));
  assert.deepEqual(saved, info);
  assert.equal(saved.qemu, QEMU);
  assert.deepEqual(Object.keys(saved.files).sort(), ['base.qcow2', 'base.state', 'base.state.qcow2']);
  assert.ok(r.logs.some((m) => /vista: at its desktop/.test(m)));

  const slots = r.core();
  await slots.boot(2, 'vista');
  const s = slots.slot(2);
  assert.equal(s.from, 'base');
  assert.equal(s.machine, 'vista@vm2');
  assert.ok(r.launcher.started.at(-1).argv.includes('-incoming'));
  assert.deepEqual(s.vmctl.calls.find((c) => c[0] === 'resumeFrom'), ['resumeFrom', '/vm/base.state']);
  assert.ok(r.disk.ops.includes(`clone ${r.d('vista', 'base.qcow2')} ${r.d('vista@vm2', 'base.qcow2')}`));
  assert.deepEqual(r.disk.ops.filter((o) => o.includes(r.d('vista@vm2', 'run.qcow2'))).slice(0, 2), [
    `clone ${r.d('vista@vm2', BASE.disk)} ${r.d('vista@vm2', 'run.qcow2')}`,
    `rebase ${r.d('vista@vm2', 'run.qcow2')} base.qcow2`,
  ]);
  assert.ok(!r.disk.files.has(r.d('vista', 'run.qcow2')), "VM1's dir keeps no run disk from VM2's boot");
  assert.ok(r.logs.some((m) => /VM2: vista resumed its base state in/.test(m)));
  assert.ok(!r.logs.some((m) => /boots cold/.test(m)));
});

test('a reset lands on the base state again; a switch back resumes the hibernation instead', async (t) => {
  const r = await rig(t);
  await r.base('vista');
  const slots = r.core();
  const limits = { snapshots: { undoMinutes: 10, diskCapGiB: 400, diskFloorGiB: 1, tiers: [{ everyMinutes: 1, keepMinutes: 15 }] } };
  const snaps = new Snapshots({ slots, disk: r.disk, limits: () => limits });
  await slots.boot(1, 'vista');
  r.disk.files.get(r.d('vista', 'run.qcow2')).bytes += 5000;
  await slots.exclusive(1, () => snaps.fresh(1, { keep: true }));
  assert.equal(slots.slot(1).from, 'base');
  assert.deepEqual(slots.slot(1).vmctl.calls.find((c) => c[0] === 'resumeFrom'), ['resumeFrom', '/vm/base.state']);
  assert.equal(r.disk.files.get(r.d('vista', 'run.qcow2')).from, r.d('vista', BASE.disk), 'a new copy of the base state\'s disk');
  assert.ok(snaps.systemPoint('vista'), 'the state before the reset is kept to undo it');
  await slots.hibernate(1);
  await slots.boot(1, 'vista');
  assert.equal(slots.slot(1).from, 'hib');
  assert.deepEqual(slots.slot(1).vmctl.calls.find((c) => c[0] === 'resumeFrom'), ['resumeFrom', '/vm/state/hib.mig']);
});

test('a relative pointer starts where the base state had it', async (t) => {
  const r = await rig(t);
  let n = 0;
  const grab = async () => {
    n++;
    if (n < 4) return frame(640, 480, [[0, 100 * n, 640, 60]]);
    return frame(640, 480, [[384 + (n % 30) * 8, 96, 8, 8], ...(n % 2 ? [[64, 280, 8, 8]] : [])]);
  };
  await r.base('templeos', { grab });
  assert.ok(n >= 5);
  assert.deepEqual((await r.disk.readJson(r.d('templeos', BASE.info))).pointer, [320, 240], 'TempleOS puts it in the middle as it boots');
  const saved = await r.disk.readJson(r.d('templeos', BASE.info));
  await r.disk.writeJson(r.d('templeos', BASE.info), { ...saved, pointer: [100, 50] });
  const slots = r.core();
  await slots.boot(1, 'templeos');
  assert.equal(slots.slot(1).from, 'base');
  assert.deepEqual(slots.slot(1).vmctl.pointerState().pos, [100, 50]);
});

test('a base state that doesn\'t fit is left alone and the system boots cold, with one line saying why', async (t) => {
  const r = await rig(t);
  await r.base('vista');
  const cases = [
    ['no base state', async () => { await r.disk.remove(r.d('win10', BASE.info)); }, 'win10', /VM1: win10 boots cold: it has no base state; `bin\/vmstream base win10` makes one$/],
    ['a rebuilt image', async () => { r.disk.files.get(r.d('vista', 'base.qcow2')).gen = 1; }, 'vista', /boots cold: base\.qcow2 was rebuilt after its base state was made; `bin\/vmstream base vista` makes a new one$/],
    ['a lost state file', async () => {
      r.disk.files.get(r.d('vista', 'base.qcow2')).gen = 0;
      r.disk.files.get(r.d('vista', BASE.state)).gen = 7;
    }, 'vista', /boots cold: its base\.state is missing or changed/],
    ['another QEMU', async () => { r.disk.files.get(r.d('vista', BASE.state)).gen = 0; r.version.qemu = 'QEMU emulator version 11.2.0'; }, 'vista', /boots cold: its QEMU or command line \(config\/guests\.js\) changed/],
  ];
  for (const [what, change, os, why] of cases) {
    const slots = r.core();
    await change();
    r.logs.length = 0;
    await slots.boot(1, os);
    assert.equal(slots.slot(1).from, 'disk', what);
    assert.ok(!r.launcher.started.at(-1).argv.includes('-incoming'), what);
    assert.equal(r.logs.length, 1, `${what}: ${r.logs.join(' | ')}`);
    assert.match(r.logs[0], why, what);
    assert.equal(r.disk.files.get(r.d(os, 'run.qcow2')).backing, 'base.qcow2', `${what}: a new overlay`);
    await slots.quit(1);
    await r.disk.remove(r.d(os, 'run.qcow2'));
  }
  r.version.qemu = QEMU;
  const bigger = { ...profiles, vista: { ...profiles.vista, memoryMb: 3072 } };
  const slots = r.core(() => bigger);
  r.logs.length = 0;
  await slots.boot(1, 'vista');
  assert.equal(slots.slot(1).from, 'disk');
  assert.match(r.logs[0], /command line/);
  assert.ok(await r.disk.exists(r.d('vista', BASE.state)), 'the base state stays, for when it fits again');
});

test('a base state that won\'t load boots cold instead', async (t) => {
  const r = await rig(t);
  await r.base('vista');
  let first = 1;
  const slots = new Slots({ dataRoot: r.dataRoot, runRoot: r.runRoot, profiles: () => profiles, launcher: r.launcher, disk: r.disk,
    makeVmctl: (path, p, vm, at) => Object.assign(new FakeVmctl({ disk: r.disk, launcher: r.launcher, dataRoot: r.dataRoot, profile: p, vm, at }), { failResume: first-- > 0 }),
    makeHelper: () => new FakeHelper(), pathEnv: async () => '/bin', qemuVersion: async () => QEMU, log: (m) => r.logs.push(m) });
  r.logs.length = 0;
  await slots.boot(1, 'vista');
  assert.equal(slots.slot(1).from, 'disk');
  assert.match(r.logs.join('\n'), /vista's base state didn't load \(resume failed\); booting cold/);
  assert.equal(r.disk.files.get(r.d('vista', 'run.qcow2')).backing, 'base.qcow2');
  assert.ok(!r.disk.files.get(r.d('vista', 'run.qcow2')).from, 'a new overlay, not the base state\'s disk');
});

test('base refuses while core runs the system or its image is being built, and one at a time', async (t) => {
  const r = await rig(t);
  await assert.rejects(r.base('vista', { running: async () => new Set(['vista']) }), /vista is running in vmstream core/);
  await assert.rejects(r.base('vista', { busy: async () => 'vmstream-build-vista-vm1 is running' }), /vista's image is being built: vmstream-build-vista-vm1/);
  await assert.rejects(r.base('xp'), /xp has no image yet/);
  await assert.rejects(r.base('nope'), /no system called nope/);
  let release;
  const held = new Promise((res) => { release = res; });
  const first = r.base('vista', { grab: async (s) => { await held; return frame(...s.profile.size); } });
  await new Promise((res) => setTimeout(res, 50));
  await assert.rejects(r.base('vista'), /being made already/);
  release();
  await first;
  assert.equal(r.launcher.started.length, 1, 'only the first one booted');
});

test('a system that never settles leaves no base state, only a picture of why', async (t) => {
  const r = await rig(t);
  let n = 0;
  await assert.rejects(r.base('vista', { readyMs: 100, grab: async () => frame(1024, 768, [[(n++ * 40) % 800, 300, 200, 200]]) }),
    /vista: the screen never stayed still after 0 s; its screen then: .*base\.failed\.png/);
  for (const f of [BASE.state, BASE.disk, BASE.info]) assert.ok(!await r.disk.exists(r.d('vista', f)), f);
  assert.ok(await r.disk.exists(r.d('vista', 'base.failed.png')));
  assert.ok(r.vmctls.at(-1).calls.some((c) => c[0] === 'quit'), 'its QEMU stopped');
  await assert.rejects(stat(r.d('vista', '.base-build')), /ENOENT/);
  const q = await rig(t, { helper: { bootPings: 1e9 } });
  await assert.rejects(q.base('vista', { readyMs: 50 }), /no answer from its guest helper/);
});

test('a system with its image build\'s desktop waits for that, not for a still boot splash', async (t) => {
  const r = await rig(t);
  const desktop = frame(640, 480, [[0, 0, 640, 40, 200], [100, 100, 120, 80]]);
  await mkdir(r.d('templeos', 'build'), { recursive: true });
  await writeFile(r.d('templeos', 'build', 'desktop.ppm'), Buffer.concat([Buffer.from('P6\n640 480\n255\n'), desktop.rgb]));
  let n = 0;
  const grab = async () => (++n <= 40 ? frame(640, 480, [[300, 220, 40, 40, 220]]) : desktop);
  await r.base('templeos', { grab });
  assert.ok(n > 40, 'not the splash');
  assert.ok(r.logs.some((l) => /templeos: looks like its image build's desktop/.test(l)));
  const q = await rig(t);
  await mkdir(q.d('templeos', 'build'), { recursive: true });
  await writeFile(q.d('templeos', 'build', 'desktop.ppm'), Buffer.concat([Buffer.from('P6\n640 480\n255\n'), desktop.rgb]));
  await assert.rejects(q.base('templeos', { readyMs: 50, grab: async () => frame(640, 480) }), /its desktop never looked like the one its image build kept/);
});

test('a system with baseKeys gets them in order, each after its wait, and its base is where they lead', async (t) => {
  const r = await rig(t);
  const withKeys = { ...profiles, templeos: { ...profiles.templeos, baseKeys: [[5, 'enter'], [5, 'esc'], [5, null]] } };
  let n = 0;
  const grab = async () => frame(640, 480, [[(n++ * 40) % 500, 100, 100, 100]]);
  const info = await r.base('templeos', { profiles: withKeys, grab, readyMs: 500 });
  assert.equal(info.os, 'templeos');
  assert.deepEqual(r.vmctls.flatMap((v) => v.calls.filter((c) => c[0] === 'combo').map((c) => c[1])), ['enter', 'esc']);
  assert.ok(r.logs.some((l) => /templeos: pressed esc/.test(l)));
  assert.ok(r.logs.some((l) => /templeos: where its keys lead/.test(l)));
  assert.equal((await loadProfiles(join(ROOT, 'config/guests.js'))).sm64.baseKeys.at(-1)[1], null, 'Mario 64\'s pass the profile check');
});

test('the base card shows the base state\'s screen, and a new one replaces it', async (t) => {
  const r = await rig(t);
  const rows = {};
  const slots = r.core();
  const limits = { snapshots: { undoMinutes: 10, diskCapGiB: 400, diskFloorGiB: 1, tiers: [{ everyMinutes: 1, keepMinutes: 15 }] } };
  const snaps = new Snapshots({ slots, disk: r.disk, limits: () => limits, stage: { snapshots: (vm, items) => { rows[vm] = items; } } });
  await slots.boot(1, 'vista');
  assert.equal(await snaps.scanBases(['vista']), false, 'none yet');
  snaps.publish(1);
  assert.deepEqual(rows[1].at(-1), { base: true });
  await r.base('vista');
  r.disk.files.get(r.d('vista', BASE.png)).data = Buffer.from('png one');
  assert.equal(await snaps.scanBases(['vista']), true);
  assert.deepEqual(rows[1].at(-1), { base: true, image: Buffer.from('png one') });
  assert.equal(await snaps.scanBases(['vista']), false, 'read once');
  const info = await r.disk.readJson(r.d('vista', BASE.info));
  await r.disk.writeJson(r.d('vista', BASE.info), { ...info, created: info.created + 1 });
  r.disk.files.get(r.d('vista', BASE.png)).data = Buffer.from('png two');
  assert.equal(await snaps.scanBases(['vista']), true);
  assert.deepEqual(rows[1].at(-1), { base: true, image: Buffer.from('png two') });
});

test('an image rebuilt while its base state was being made: nothing is saved', async (t) => {
  const r = await rig(t);
  let n = 0;
  const grab = async (s) => {
    if (n++ === 2) r.disk.files.get(r.d('vista', 'base.qcow2')).gen = 1;
    return frame(...s.profile.size);
  };
  await assert.rejects(r.base('vista', { grab }), /vista's base\.qcow2 was replaced while its base state was being made; nothing saved/);
  for (const f of Object.values(BASE)) assert.ok(!await r.disk.exists(r.d('vista', f)), f);
  await assert.rejects(stat(r.d('vista', '.base-build')), /ENOENT/);
});

test("a reset saves the state it replaces stopped, in one pass, and a failed save leaves the guest running", async (t) => {
  const r = await rig(t);
  await r.base('vista');
  const slots = r.core();
  const limits = { snapshots: { undoMinutes: 10, diskCapGiB: 400, diskFloorGiB: 1, tiers: [{ everyMinutes: 1, keepMinutes: 15 }] } };
  const snaps = new Snapshots({ slots, disk: r.disk, limits: () => limits });
  await slots.boot(1, 'vista');
  const old = slots.slot(1).vmctl;
  await slots.exclusive(1, () => snaps.fresh(1, { keep: true }));
  const point = snaps.systemPoint('vista');
  const names = old.calls.map((c) => (c[0] === 'cmd' ? c[1] : c[0]));
  assert.deepEqual(names.filter((n) => ['snapshot', 'hibernate', 'screendump', 'quit'].includes(n)), ['hibernate', 'screendump', 'quit'], 'no live snapshot');
  assert.deepEqual(old.calls.find((c) => c[0] === 'hibernate'), ['hibernate', `/vm/state/${point.id}.mig`]);
  assert.equal(r.disk.files.get(r.d('vista', 'state', `${point.id}.qcow2`)).backing, '../base.qcow2');
  assert.ok(!r.disk.ops.some((o) => o.includes('/state/ov-')), 'no overlay');
  await slots.exclusive(1, () => snaps.restore(1, point));
  assert.deepEqual(slots.slot(1).vmctl.calls.find((c) => c[0] === 'resumeFrom'), ['resumeFrom', `/vm/state/${point.id}.mig`]);

  const cur = slots.slot(1).vmctl;
  cur.failHibernate = true;
  const before = snaps.all().length;
  await assert.rejects(slots.exclusive(1, () => snaps.fresh(1, { keep: true })), /hibernate failed/);
  assert.equal(slots.slot(1).vmctl, cur, 'the same guest');
  assert.ok(cur.calls.some((c) => c[0] === 'cont'), 'running again');
  assert.equal(snaps.all().length, before);
});
