import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, cp, readFile, writeFile, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProfiles } from '../../core/profiles.js';
import { Slots } from '../../core/slots.js';
import { Snapshots, parseId } from '../../core/snapshots.js';
import { CoreActions } from '../../core/actions.js';
import { guestInput } from '../../core/ports.js';
import { startCore } from '../../core/main.js';
import { FakeDisk, FakeLauncher, FakeVmctl, FakeStates } from './fakes.js';
import { FakeStage } from '../../bot/tests/fakes.js';

const ROOT = new URL('../../', import.meta.url).pathname;
const profiles = await loadProfiles(join(ROOT, 'config/guests.js'));
const GiB = 1024 ** 3;

class FakeHelper {
  finds = [];
  closed = false;
  pings = 0;
  times = [];
  constructor(path, boxes = {}, clock = {}) { Object.assign(this, { path, boxes, clock }); }
  async find(name) { this.finds.push(name); return this.boxes[name] ?? null; }
  async ping() { this.pings++; return this.pings > (this.clock.bootPings ?? 0) ? 'vmhelper 1' : null; }
  setTime() {
    if (this.clock.hang) return new Promise(() => {});
    const ok = this.clock.takes ?? true;
    this.times.push(ok);
    return Promise.resolve(ok);
  }
  close() { this.closed = true; }
}

class Stage extends FakeStage {
  rows = {};
  marks = [];
  snapshots(vm, items) { this.rows[vm] = items; }
  bookmarks(items) { this.marks = items; }
  report() {}
}

async function rig(t, { bases = ['vista', 'xp', 'templeos'], store = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-orch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataRoot = join(dir, 'data');
  const stageRoot = join(dir, 'stage');
  const disk = new FakeDisk();
  for (const os of bases) disk.put(join(dataRoot, os, 'base.qcow2'));
  const launcher = new FakeLauncher();
  const vmctls = [];
  const helpers = [];
  const hooks = { onVmctl: null, boxes: {}, clock: {} };
  const makeHelper = (path, p, vm) => {
    const h = new FakeHelper(path, hooks.boxes, hooks.clock);
    helpers.push(Object.assign(h, { os: p.os, vm }));
    return h;
  };
  const makeVmctl = (path, p, vm, at, dataDir) => {
    const v = new FakeVmctl({ disk, launcher, dataRoot, profile: p, vm, at });
    if (dataDir) v.dataDir = dataDir;
    if (store) v.stageDir = join(stageRoot, `vm${vm}`);
    vmctls.push(v);
    hooks.onVmctl?.(v);
    return v;
  };
  const time = { t: 1_000_000 };
  const limits = { snapshots: { undoMinutes: 10, diskCapGiB: 400, diskFloorGiB: 100, tiers: [{ everyMinutes: 1, keepMinutes: 15 }] } };
  const stage = new Stage();
  const forgotten = [];
  const logs = [];
  const slots = new Slots({ dataRoot, runRoot: join(dir, 'run'), profiles: () => profiles, launcher, disk, makeVmctl, makeHelper, pathEnv: async () => '/bin',
    log: (m) => logs.push(m), clockRetryMs: [5, 5, 5, 5], stageRoot: store ? stageRoot : null, states: null });
  const states = store ? new FakeStates({ disk, stageRoot }) : null;
  slots.states = states;
  const snaps = new Snapshots({ slots, disk, limits: () => limits, stage, now: () => time.t, onForget: (os, at) => forgotten.push([os, at]), log: (m) => logs.push(m), states, ramCapGiB: 1 });
  const d = (os, ...p) => join(dataRoot, os, ...p);
  const ctl = (vm) => slots.slot(vm).vmctl;
  const calls = (vm, name) => ctl(vm).calls.filter((c) => c[0] === name);
  return { dir, dataRoot, stageRoot, states, disk, launcher, vmctls, helpers, hooks, logs, time, limits, stage, forgotten, slots, snaps, d, ctl, calls };
}

test('snapshot ids round-trip', () => {
  assert.deepEqual(parseId('r-123'), { id: 'r-123', kind: 'rolling', at: 123 });
  assert.deepEqual(parseId('u2-5'), { id: 'u2-5', kind: 'undo', vm: 2, at: 5 });
  assert.deepEqual(parseId('b-home_1-9'), { id: 'b-home_1-9', kind: 'bookmark', name: 'home_1', at: 9 });
  assert.deepEqual(parseId('s-7'), { id: 's-7', kind: 'system', at: 7 });
  assert.deepEqual(parseId('h-8'), { id: 'h-8', kind: 'hib', at: 8 });
  assert.equal(parseId('hib'), null);
  assert.equal(parseId('ov-12'), null);
});

test('a slot boots its system on a new overlay and remembers it', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'vista');
  assert.ok(r.disk.ops.includes(`overlay ${r.d('vista', 'run.qcow2')} base.qcow2`));
  assert.equal(r.slots.slotOf('vista'), 1);
  assert.ok(r.slots.slot(1).ready);
  assert.ok(!r.launcher.started[0].argv.includes('-incoming'), 'a cold boot');
  assert.deepEqual(JSON.parse(await readFile(join(r.dataRoot, 'slots.json'), 'utf8')), { 1: 'vista', 2: null, 3: null, 4: null });
  await assert.rejects(r.slots.boot(2, 'win98'), /no base image/);
  await assert.rejects(r.slots.boot(2, 'nope'), /no system called nope/);
});

test('both VMs run the same system as separate machines, off the shared LAN', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'vista');
  await r.slots.boot(2, 'vista');
  assert.deepEqual([r.slots.slot(1).machine, r.slots.slot(2).machine], ['vista', 'vista@vm2']);
  assert.equal(r.slots.slotOf('vista'), 1);
  assert.equal(r.slots.slotOf('vista@vm2'), 2);
  assert.ok(r.disk.ops.includes(`overlay ${r.d('vista@vm2', 'run.qcow2')} base.qcow2`));
  assert.ok(r.disk.ops.includes(`clone ${r.d('vista', 'base.qcow2')} ${r.d('vista@vm2', 'base.qcow2')}`));
  assert.deepEqual(JSON.parse(await readFile(join(r.dataRoot, 'slots.json'), 'utf8')), { 1: 'vista', 2: 'vista', 3: null, 4: null });
  const a = await r.slots.exclusive(1, () => r.snaps.capture(1, 'rolling'));
  r.time.t += 1;
  const b = await r.slots.exclusive(2, () => r.snaps.capture(2, 'rolling'));
  assert.deepEqual([a.os, b.os], ['vista', 'vista@vm2']);
  assert.deepEqual(r.snaps.rolling('vista').map((x) => x.id), [a.id]);
  assert.deepEqual(r.snaps.rolling('vista@vm2').map((x) => x.id), [b.id]);
});

test('a snapshot swaps in an overlay, copies the frozen disk and merges the overlay back', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'vista');
  const rec = await r.snaps.capture(1, 'rolling');
  const at = r.time.t;
  assert.equal(rec.id, `r-${at}`);
  const ov = r.d('vista', 'state', `ov-${at}.qcow2`);
  const snap = r.d('vista', 'state', `r-${at}.qcow2`);
  assert.deepEqual(r.disk.ops.slice(-5), [
    `overlay ${ov} ../run.qcow2`,
    `clone ${r.d('vista', 'run.qcow2')} ${snap}`,
    `rebase ${snap} ../base.qcow2`,
    `json ${r.d('vista', 'state', `r-${at}.json`)}`,
    `remove ${ov}`,
  ]);
  const seq = r.ctl(1).calls.map((c) => c[0] === 'cmd' ? c[1] : c[0]).filter((c) => ['snapshot', 'commitDown', 'screendump'].includes(c));
  assert.deepEqual(seq, ['snapshot', 'commitDown', 'screendump']);
  assert.deepEqual(r.calls(1, 'snapshot')[0].slice(1), [`/vm/state/r-${at}.mig`, `/vm/state/ov-${at}.qcow2`, `ov${at}`]);
  assert.deepEqual(r.calls(1, 'commitDown')[0].slice(1), [`ov${at}`, 'run-node']);
  assert.deepEqual(await r.ctl(1).chain(), ['/vm/run.qcow2', '/vm/base.qcow2']);
  assert.equal(r.disk.files.get(snap).backing, '../base.qcow2');
  assert.ok(rec.bytes > 0);
  assert.equal(r.slots.slot(1).dangling, null);
  const again = await r.snaps.capture(1, 'rolling');
  assert.equal(again.at, at + 1);
  assert.deepEqual(r.snaps.rolling('vista').map((x) => x.at), [at + 1, at]);
});

test('an overlay that will not merge is merged before the next snapshot, or offline at quit', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'vista');
  r.ctl(1).failCommit = 1;
  const first = await r.snaps.capture(1, 'rolling');
  assert.ok(first, 'the snapshot itself is fine');
  const dangling = r.slots.slot(1).dangling;
  assert.equal(dangling.node, `ov${first.at}`);
  assert.ok(r.disk.files.has(dangling.file));
  r.time.t += 60_000;
  await r.snaps.capture(1, 'rolling');
  assert.equal(r.calls(1, 'commitDown').length, 3, 'failed, then the old one, then the new one');
  assert.ok(!r.disk.files.has(dangling.file));

  r.ctl(1).failCommit = 1;
  r.time.t += 60_000;
  await r.snaps.capture(1, 'rolling');
  const left = r.slots.slot(1).dangling.file;
  await r.slots.quit(1);
  assert.ok(r.disk.ops.includes(`commit ${left}`));
  assert.ok(!r.disk.files.has(left));
});

test('a failed snapshot leaves no files behind', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'vista');
  r.ctl(1).failSnapshot = true;
  await assert.rejects(r.snaps.capture(1, 'rolling'), /migration failed/);
  assert.deepEqual(await r.disk.list(r.d('vista', 'state')), []);
  assert.equal(r.slots.slot(1).dangling, null);
  assert.equal(r.snaps.all().length, 0);
  r.ctl(1).failSnapshot = false;
  r.disk.failClone = true;
  await assert.rejects(r.snaps.capture(1, 'rolling'), /reflink/);
  assert.deepEqual(await r.disk.list(r.d('vista', 'state')), [], 'overlay merged, copies removed');
  assert.equal(r.slots.slot(1).dangling, null);
});

test('revert on the same system: undo point, then the old disk and RAM', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'vista');
  const snap = await r.snaps.capture(1, 'rolling');
  r.time.t += 60_000;
  await r.snaps.restore(1, snap);
  const undo = r.snaps.undo(1);
  assert.equal(undo.os, 'vista');
  const runImg = r.d('vista', 'run.qcow2');
  assert.ok(r.disk.ops.includes(`clone ${r.snaps.files(snap).qcow2} ${runImg}`));
  assert.equal(r.disk.files.get(runImg).backing, 'base.qcow2');
  assert.ok(r.launcher.started.at(-1).argv.includes('-incoming'));
  assert.deepEqual(r.calls(1, 'resumeFrom')[0].slice(1), [`/vm/state/${snap.id}.mig`]);
  assert.ok(r.snaps.findRolling('vista', snap.at), 'a rolling snapshot stays after a revert');
  assert.ok(!snap.busy);

  r.time.t += 60_000;
  await r.snaps.restore(1, r.snaps.undo(1));
  assert.deepEqual(r.calls(1, 'resumeFrom')[0].slice(1), [`/vm/state/${undo.id}.mig`]);
  assert.equal(r.snaps.all().filter((x) => x.kind === 'undo').length, 1, 'only one undo point per VM');
  assert.notEqual(r.snaps.undo(1).id, undo.id);
});

test('loading a bookmark of another system hibernates the current one, and it resumes later', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'xp');
  const mark = await r.snaps.capture(1, 'bookmark', 'desk');
  await r.slots.hibernate(1);
  assert.ok(r.disk.files.has(r.d('xp', 'state', 'hib.mig')));
  await r.slots.boot(1, 'vista');
  r.time.t += 60_000;

  await r.snaps.restore(1, mark);
  assert.equal(r.slots.slot(1).os, 'xp');
  assert.ok(r.disk.files.has(r.d('vista', 'state', 'hib.mig')), 'vista hibernated');
  assert.ok(!r.disk.files.has(r.d('xp', 'state', 'hib.mig')), "xp's old hibernation is replaced by the bookmark");
  assert.deepEqual(r.calls(1, 'resumeFrom')[0].slice(1), [`/vm/state/${mark.id}.mig`]);
  assert.equal(r.snaps.undo(1).os, 'vista');

  await r.slots.hibernate(1);
  await r.slots.boot(1, 'vista');
  assert.deepEqual(r.calls(1, 'resumeFrom')[0].slice(1), ['/vm/state/hib.mig']);
  assert.ok(!r.disk.files.has(r.d('vista', 'state', 'hib.mig')), 'a hibernation is used up');
  await r.slots.boot(2, 'templeos');
  const temple = await r.snaps.capture(2, 'bookmark', 'tos');
  await assert.rejects(r.snaps.restore(1, temple), /templeos@vm2 is running in VM2/);
});

test('a snapshot that will not load brings back what was running', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'vista');
  const snap = await r.snaps.capture(1, 'rolling');
  r.time.t += 60_000;
  let n = 0;
  r.hooks.onVmctl = (v) => { if (n++ === 0) v.failResume = true; };
  await assert.rejects(r.snaps.restore(1, snap), /resume failed/);
  const undo = r.snaps.undo(1);
  assert.equal(r.slots.slot(1).os, 'vista');
  assert.ok(r.slots.slot(1).ready);
  assert.deepEqual(r.calls(1, 'resumeFrom')[0].slice(1), [`/vm/state/${undo.id}.mig`]);
});

test('a hibernation that will not resume boots the disk cold', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'vista');
  await r.slots.hibernate(1);
  r.hooks.onVmctl = (v) => { if (!r.vmctls.some((x) => x.failResume)) v.failResume = true; };
  await r.slots.boot(1, 'vista');
  assert.ok(r.slots.slot(1).ready);
  assert.equal(r.calls(1, 'resumeFrom').length, 0);
  assert.ok(!r.disk.files.has(r.d('vista', 'state', 'hib.mig')));
});

test('reset starts over from the base image and can be undone', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'vista');
  await r.slots.hibernate(1);
  await r.slots.boot(1, 'vista');
  await r.snaps.fresh(1);
  const runImg = r.d('vista', 'run.qcow2');
  const i = r.disk.ops.lastIndexOf(`remove ${runImg}`);
  assert.ok(i > 0 && r.disk.ops.indexOf(`overlay ${runImg} base.qcow2`, i) > i, 'a new overlay on base');
  assert.ok(r.snaps.undo(1));
  assert.ok(!r.launcher.started.at(-1).argv.includes('-incoming'));
});

test("a reset keeps the state before as the system's undo point, until its next reset", async (t) => {
  const r = await rig(t);
  const actions = new CoreActions({ slots: r.slots, snaps: r.snaps, stage: r.stage });
  await actions.carryOut({ kind: 'spawn', vm: 1, os: 'vista' });
  await r.slots.exclusive(1, () => r.snaps.capture(1, 'undo'));
  r.time.t += 60_000;
  await actions.carryOut({ kind: 'reset', vm: 1, os: 'vista' });
  const first = r.snaps.systemPoint('vista');
  assert.equal(first.id, `s-${r.time.t}`);
  assert.equal(r.snaps.undo(1), null, "the VM's old undo point went; the bot now points at the system's");
  r.time.t += 60 * 60_000;
  await r.snaps.sweepUndo(1);
  assert.ok(r.snaps.systemPoint('vista'), 'no 10-minute limit');
  await actions.carryOut({ kind: 'unrevert', vm: 1, os: 'vista', at: first.at, point: 'system' });
  assert.equal(r.calls(1, 'resumeFrom')[0][1], `/vm/state/${first.id}.mig`);
  assert.ok(r.snaps.systemPoint('vista'), 'loading it keeps it');
  assert.ok(r.snaps.undo(1), 'and the state before the undo is the VM undo point');
  r.time.t += 60_000;
  await actions.carryOut({ kind: 'reset', vm: 1, os: 'vista' });
  assert.notEqual(r.snaps.systemPoint('vista').id, first.id);
  assert.ok(!r.disk.files.has(r.snaps.files(first).mig), 'the next reset replaces it');
  assert.equal(r.snaps.all().filter((x) => x.kind === 'system').length, 1);
});

test("loading a bookmark over a hibernation keeps it as a second undo point of that system, for 10 minutes", async (t) => {
  const r = await rig(t);
  const kept = [];
  const gone = [];
  r.snaps.onSystemPoint = (os, at) => kept.push([os, at]);
  r.snaps.onForgetPoint = (os, at) => gone.push([os, at]);
  await r.slots.boot(1, 'xp');
  await r.snaps.fresh(1, { keep: true });
  const resetPoint = r.snaps.systemPoint('xp');
  r.time.t += 60_000;
  const mark = await r.snaps.capture(1, 'bookmark', 'desk');
  r.time.t += 60_000;
  await r.slots.hibernate(1);
  await r.slots.boot(1, 'vista');
  r.time.t += 60_000;
  await r.snaps.restore(1, mark);
  const point = r.snaps.hibPoint('xp');
  assert.equal(r.snaps.systemPoint('xp'), resetPoint, "the reset's point stays");
  assert.equal(r.snaps.point('xp', point.at), point);
  assert.equal(r.snaps.point('xp', resetPoint.at), resetPoint);
  assert.deepEqual(kept, [['xp', point.at]]);
  assert.ok(r.disk.ops.includes(`move ${r.d('xp', 'state', 'hib.mig')} ${r.snaps.files(point).mig}`), 'the hibernation file is renamed, not copied');
  assert.ok(r.disk.ops.indexOf(`clone ${r.d('xp', 'run.qcow2')} ${r.snaps.files(point).qcow2}`) < r.disk.ops.lastIndexOf(`remove ${r.d('xp', 'run.qcow2')}`), 'its disk is copied before the bookmark replaces it');
  assert.equal(r.disk.files.get(r.snaps.files(point).qcow2).backing, '../base.qcow2');
  assert.deepEqual(r.calls(1, 'resumeFrom')[0].slice(1), [`/vm/state/${mark.id}.mig`]);
  await r.snaps.restore(1, r.snaps.undo(1));
  assert.equal(kept.length, 1);
  assert.equal(r.slots.slot(1).os, 'vista');

  r.time.t += 10 * 60_000;
  await r.snaps.sweepPoints();
  assert.ok(r.snaps.hibPoint('xp'));
  r.time.t += 2 * 60_000;
  await r.snaps.sweepPoints();
  assert.equal(r.snaps.hibPoint('xp'), null);
  assert.deepEqual(gone, [['xp', point.at]]);
  assert.equal(r.snaps.systemPoint('xp'), resetPoint);
});

test('the disk budget prunes a kept hibernation, oldest first, but never a reset point', async (t) => {
  const r = await rig(t);
  const gone = [];
  r.snaps.onForgetPoint = (os, at) => gone.push([os, at]);
  await r.slots.boot(1, 'xp');
  await r.snaps.fresh(1, { keep: true });
  const mark = await r.snaps.capture(1, 'bookmark', 'desk');
  await r.slots.hibernate(1);
  await r.slots.boot(1, 'vista');
  r.time.t += 60_000;
  await r.snaps.restore(1, mark);
  r.time.t += 60_000;
  const roll = await r.snaps.capture(1, 'rolling');
  for (const rec of r.snaps.all()) rec.bytes = 100 * GiB;
  r.limits.snapshots.diskCapGiB = 350;
  const hib = r.snaps.hibPoint('xp');
  const out = await r.snaps.enforceBudget();
  assert.deepEqual(out.pruned.map((x) => x.id), [hib.id, roll.id]);
  assert.deepEqual(gone, [['xp', hib.at]]);
  assert.deepEqual(r.forgotten, [['xp', roll.at]]);
  assert.ok(r.snaps.systemPoint('xp') && r.snaps.bookmark('desk', 'xp'));
});

test('a guest shut down from inside starts again, and so does one whose QEMU ended; core\'s own stops are left alone', async (t) => {
  const r = await rig(t);
  const told = [];
  r.slots.onGuest = (vm, what, os) => told.push([vm, what, os]);
  const settle = () => r.slots.exclusive(1, async () => {});
  await r.slots.boot(1, 'vista');
  assert.ok(r.launcher.started[0].argv.includes('-no-shutdown'), 'QEMU stays when the guest powers off');

  r.ctl(1).qmp.emit('event', { event: 'SHUTDOWN', data: { guest: true, reason: 'guest-shutdown' } });
  await settle();
  assert.deepEqual(r.calls(1, 'cmd').map((c) => c[1]).filter((n) => n === 'system_reset' || n === 'cont'), ['system_reset', 'cont']);
  r.ctl(1).qmp.emit('event', { event: 'SHUTDOWN', data: { guest: false, reason: 'host-qmp-quit' } });
  await settle();
  assert.equal(told.length, 1, 'a shutdown core asked for is no news');

  const old = r.ctl(1);
  const launched = r.launcher.started.length;
  r.launcher.procs[1].exit(1);
  old.qmp.emit('close');
  await settle();
  assert.equal(r.launcher.started.length, launched + 1);
  assert.equal(r.slots.slot(1).os, 'vista');
  assert.notEqual(r.ctl(1), old);
  assert.ok(r.slots.slot(1).ready);

  await r.slots.hibernate(1);
  await r.slots.boot(1, 'vista');
  await r.slots.quit(1);
  await settle();
  assert.equal(r.slots.slot(1).os, null);
  assert.deepEqual(told, [[1, 'off', 'vista'], [1, 'gone', 'vista']]);
});

test("each system's helper gets its profile's timeout: Android's slow finds wait, a Windows helper's don't", async (t) => {
  const { createServer } = await import('node:net');
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-helper-'));
  const path = join(dir, 'helper.sock');
  const server = createServer((c) => {
    let buf = '';
    c.setEncoding('utf8');
    c.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const [tag, , name] = buf.slice(0, i).split(' ');
        buf = buf.slice(i + 1);
        setTimeout(() => c.write(`${tag} BOX 10 20 30 40 android.widget.TextView|${name}\n`), 2500);
      }
    });
  });
  await new Promise((ok) => server.listen(path, ok));
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });
  const slots = new Slots({ dataRoot: dir, runRoot: dir, profiles: () => profiles, launcher: new FakeLauncher(), disk: new FakeDisk() });
  assert.equal(profiles.android.helper, true);
  const android = slots.makeHelper(path, profiles.android, 2);
  t.after(() => android.close());
  assert.deepEqual(await android.find('Settings'), { x: 10, y: 20, w: 30, h: 40, role: 'android.widget.TextView', name: 'Settings' });
  android.close();
  const windows = slots.makeHelper(path, profiles.win10, 1);
  t.after(() => windows.close());
  assert.equal(await windows.find('Start'), null, 'a Windows helper gives up after 2 s');
});

test("the guest's clock is set from ours after every resume, after a cold boot once its helper answers, and every 10 minutes", async (t) => {
  const r = await rig(t);
  const tick = () => new Promise((ok) => setTimeout(ok, 60));
  const helper = () => r.slots.slot(1).helper;
  r.hooks.clock.bootPings = 2;
  await r.slots.boot(1, 'vista');
  await tick();
  assert.equal(helper().pings, 3);
  assert.deepEqual(helper().times, [true]);
  r.hooks.clock.bootPings = 0;
  await r.slots.hibernate(1);
  await r.slots.boot(1, 'vista');
  await tick();
  assert.equal(helper().pings, 0);
  assert.deepEqual(helper().times, [true]);
  const snap = await r.slots.exclusive(1, () => r.snaps.capture(1, 'rolling'));
  r.time.t += 60_000;
  await r.slots.exclusive(1, () => r.snaps.restore(1, snap));
  await tick();
  assert.deepEqual(helper().times, [true], 'after a revert');
  r.time.t += 1;
  await r.slots.exclusive(1, () => r.snaps.restore(1, r.snaps.undo(1)));
  await tick();
  assert.deepEqual(helper().times, [true], 'after an undo');
  await r.slots.exclusive(1, () => r.snaps.fresh(1, { keep: true }));
  await tick();
  assert.equal(helper().pings, 1);
  assert.deepEqual(helper().times, [true], 'after a reset, once the helper answers');
  r.slots.syncClocks();
  await tick();
  assert.deepEqual(helper().times, [true, true]);

  r.hooks.clock.takes = false;
  await r.slots.hibernate(1);
  await r.slots.boot(1, 'vista');
  r.slots.syncClocks();
  await tick();
  assert.deepEqual(helper().times, [false, false]);
  assert.equal(r.logs.filter((m) => /clock isn't set/.test(m)).length, 1, r.logs.join('\n'));
  assert.ok(r.slots.slot(1).ready);

  r.hooks.clock.hang = true;
  await r.slots.hibernate(1);
  await r.slots.boot(1, 'vista');
  await r.slots.hibernate(1);
  await r.slots.boot(1, 'xp');
  assert.equal(r.slots.slot(1).os, 'xp');

  await r.slots.boot(2, 'templeos');
  await tick();
  assert.equal(r.slots.slot(2).helper, null);
});

test('two VMs can switch to the same system at once, each into its own machine', async (t) => {
  const r = await rig(t);
  const seeds = [];
  const actions = new CoreActions({ slots: r.slots, snaps: r.snaps, stage: r.stage, bot: () => ({ seed: (x) => seeds.push(x) }) });
  await actions.carryOut({ kind: 'spawn', vm: 1, os: 'xp' });
  await actions.carryOut({ kind: 'spawn', vm: 2, os: 'vista' });
  const t0 = Date.now();
  await Promise.all([actions.carryOut({ kind: 'os', vm: 1, os: 'vista' }), actions.carryOut({ kind: 'os', vm: 2, os: 'vista' })]);
  assert.ok(Date.now() - t0 < 10_000, `${Date.now() - t0} ms`);
  assert.deepEqual([r.slots.slot(1).os, r.slots.slot(2).os], ['vista', 'vista'], 'both run vista');
  assert.deepEqual([r.slots.slot(1).machine, r.slots.slot(2).machine], ['vista', 'vista@vm2']);
  assert.equal(r.stage.notices.filter((n) => /failed/.test(n)).length, 0, 'nothing failed');
  assert.equal(seeds.length, 0, 'the bot was never set back');
});

test('actions carry out each change, and a failure sets the bot back to what runs', async (t) => {
  const r = await rig(t);
  const seeds = [];
  const bot = { seed: (s) => seeds.push(s) };
  const actions = new CoreActions({ slots: r.slots, snaps: r.snaps, stage: r.stage, bot: () => bot });
  await actions.carryOut({ kind: 'spawn', vm: 1, os: 'vista' });
  await actions.carryOut({ kind: 'spawn', vm: 2, os: 'templeos' });
  assert.equal(r.slots.slot(2).os, 'templeos');
  await actions.carryOut({ kind: 'reboot', vm: 2 });
  assert.equal(r.calls(2, 'reset').length, 1);
  await actions.carryOut({ kind: 'os', vm: 1, os: 'xp' });
  assert.equal(r.slots.slot(1).os, 'xp');
  assert.ok(r.disk.files.has(r.d('vista', 'state', 'hib.mig')));

  const snap = await r.slots.exclusive(1, () => r.snaps.capture(1, 'rolling'));
  r.time.t += 60_000;
  await actions.carryOut({ kind: 'revert', vm: 1, os: 'xp', back: '1m', at: snap.at });
  assert.equal(r.calls(1, 'resumeFrom')[0][1], `/vm/state/${snap.id}.mig`);
  r.time.t += 1;
  await actions.carryOut({ kind: 'unrevert', vm: 1, os: 'xp' });
  r.time.t += 1;
  await actions.carryOut({ kind: 'save', vm: 1, os: 'xp', name: 'home', replaces: null });
  r.time.t += 1;
  await actions.carryOut({ kind: 'save', vm: 1, os: 'xp', name: 'home', replaces: null });
  assert.equal(r.snaps.bookmarks().length, 1, 'a name saved again replaces the old one');
  assert.deepEqual(r.stage.marks, { xp: [{ name: 'home', at: r.snaps.bookmark('home', 'xp').at, thumb: r.snaps.files(r.snaps.bookmark('home', 'xp')).png }] }, 'grouped by system for the stage');
  r.time.t += 1;
  await actions.carryOut({ kind: 'save', vm: 1, os: 'xp', name: 'desk', replaces: 'home' });
  assert.deepEqual(r.snaps.bookmarks().map((b) => b.name), ['desk']);
  r.time.t += 1;
  await actions.carryOut({ kind: 'load', vm: 1, name: 'desk', os: 'xp' });
  r.time.t += 1;
  await actions.carryOut({ kind: 'reset', vm: 1, os: 'xp' });
  assert.ok(!r.launcher.started.at(-1).argv.includes('-incoming'), 'back to base is a fresh boot');
  assert.deepEqual(seeds, []);
  assert.deepEqual(r.stage.rows[1].at(-1), { base: true });

  await actions.carryOut({ kind: 'os', vm: 1, os: 'templeos' });
  assert.equal(r.slots.slot(1).os, 'templeos');
  assert.deepEqual([r.slots.slot(1).machine, r.slots.slot(2).machine], ['templeos', 'templeos@vm2']);
  assert.deepEqual(seeds, [], 'a change that works never sets the bot back');
  await actions.carryOut({ kind: 'load', vm: 1, name: 'gone', os: 'templeos' });
  assert.equal(r.stage.notices.at(-1), 'VM1 · load failed');
  assert.deepEqual(seeds.at(-1).slots, { 1: 'templeos', 2: 'templeos', 3: null, 4: null });
});

test("load takes a bookmark of another system on the same slot, never another slot's; close frees VM2 only", async (t) => {
  const r = await rig(t);
  const actions = new CoreActions({ slots: r.slots, snaps: r.snaps, stage: r.stage, bot: () => ({ seed: () => {} }) });
  await actions.carryOut({ kind: 'spawn', vm: 1, os: 'xp' });
  await actions.carryOut({ kind: 'save', vm: 1, os: 'xp', name: 'desk', replaces: null });
  r.time.t += 1;
  await actions.carryOut({ kind: 'os', vm: 1, os: 'vista' });
  r.time.t += 60_000;
  await actions.carryOut({ kind: 'load', vm: 1, name: 'desk', os: 'xp', machine: 'xp' });
  assert.equal(r.slots.slot(1).os, 'xp', "VM1's xp bookmark loads while VM1 ran vista");
  await actions.carryOut({ kind: 'spawn', vm: 2, os: 'templeos' });
  r.time.t += 1;
  await actions.carryOut({ kind: 'load', vm: 1, name: 'desk', os: 'xp', machine: 'xp@vm2' });
  assert.equal(r.stage.notices.at(-1), 'VM1 · load failed', "VM2's machines are not VM1's");
  await actions.carryOut({ kind: 'close', vm: 2 });
  assert.equal(r.slots.slot(2).os, null);
  assert.ok(r.disk.files.has(r.d('templeos@vm2', 'state', 'hib.mig')));
  await actions.carryOut({ kind: 'close', vm: 1 });
  assert.equal(r.stage.notices.at(-1), 'VM1 · close failed');
  assert.equal(r.slots.slot(1).os, 'xp');
});

test('a VM2 machine from before is moved once into its own dir, and resumes there', async (t) => {
  const r = await rig(t);
  r.disk.put(r.d('templeos', 'run.qcow2'), { backing: 'base.qcow2' });
  r.disk.put(r.d('templeos', 'state', 'hib.mig'));
  r.disk.put(r.d('templeos', 'state', 'r-5.mig'));
  r.disk.put(r.d('templeos', 'state', 'r-5.qcow2'));
  assert.equal(await r.slots.migrateVm2('templeos'), true);
  assert.ok(!r.disk.files.has(r.d('templeos', 'run.qcow2')));
  for (const f of ['run.qcow2', 'state/hib.mig', 'state/r-5.mig', 'state/r-5.qcow2']) assert.ok(r.disk.files.has(r.d('templeos@vm2', f)), f);
  assert.ok(r.disk.files.has(r.d('templeos', 'base.qcow2')), 'the install stays for both slots');
  assert.equal(await r.slots.migrateVm2('templeos'), false, 'only once');
  await r.slots.boot(2, 'templeos');
  assert.equal(r.slots.slot(2).machine, 'templeos@vm2');
  assert.deepEqual(r.calls(2, 'resumeFrom')[0].slice(1), ['/vm/state/hib.mig'], 'VM2 comes back from its hibernation');
});

test('the disk budget drops the oldest rolling snapshots first and pauses under the floor', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'vista');
  const rolls = [];
  for (let i = 0; i < 4; i++) {
    r.time.t += 60_000;
    rolls.push(await r.snaps.capture(1, 'rolling'));
  }
  await r.snaps.capture(1, 'bookmark', 'keep');
  await r.snaps.capture(1, 'undo');
  for (const rec of r.snaps.all()) rec.bytes = 100 * GiB;
  r.limits.snapshots.diskCapGiB = 450;
  let out = await r.snaps.enforceBudget();
  assert.deepEqual(out.pruned.map((x) => x.at), [rolls[0].at, rolls[1].at]);
  assert.deepEqual(r.forgotten, [['vista', rolls[0].at], ['vista', rolls[1].at]]);
  assert.equal(r.stage.notices.at(-1), 'Disk nearly full · old snapshots cleared');
  assert.ok(!r.disk.files.has(r.snaps.files(rolls[0]).mig));

  r.limits.snapshots.diskCapGiB = 10_000;
  r.disk.freeBytes = 50 * GiB;
  out = await r.snaps.enforceBudget();
  assert.equal(out.pruned.length, 2, 'every rolling snapshot, but nothing else');
  assert.ok(out.paused && r.snaps.paused);
  assert.equal(r.stage.notices.at(-1), 'Snapshots off · disk full');
  assert.ok(r.snaps.bookmark('keep', 'vista') && r.snaps.undo(1));
  r.disk.freeBytes = 500 * GiB;
  out = await r.snaps.enforceBudget();
  assert.ok(!out.paused);
  assert.equal(r.stage.notices.at(-1), 'Snapshots back on');
});

test('a scan finds whole snapshots and clears half-written ones and leftovers', async (t) => {
  const r = await rig(t);
  const st = (n) => r.d('vista', 'state', n);
  for (const n of ['r-100.mig', 'r-100.qcow2', 'r-100.png', 'r-200.mig', 'u1-300.mig', 'u1-300.qcow2', 'u1-400.mig', 'u1-400.qcow2',
    'b-home-500.mig', 'b-home-500.qcow2', 'x.qcow2.part', 'ov-600.qcow2', 'hib.mig', 'junk.mig', 's-50.mig', 's-50.qcow2', 's-70.mig', 's-70.qcow2',
    'h-80.mig', 'h-80.qcow2', 'h-90.mig', 'h-90.qcow2']) r.disk.put(st(n));
  await r.snaps.scan(['vista', 'xp']);
  assert.deepEqual(r.snaps.all().map((x) => x.id).sort(), ['b-home-500', 'h-90', 'r-100', 's-70', 'u1-400']);
  assert.deepEqual((await r.disk.list(r.d('vista', 'state'))).sort(),
    ['b-home-500.mig', 'b-home-500.qcow2', 'h-90.mig', 'h-90.qcow2', 'hib.mig', 'r-100.mig', 'r-100.png', 'r-100.qcow2', 's-70.mig', 's-70.qcow2', 'u1-400.mig', 'u1-400.qcow2']);
  assert.ok(r.disk.ops.includes(`commit ${st('ov-600.qcow2')}`), 'a leftover overlay is merged into run.qcow2');
  assert.equal(r.snaps.bookmark('home', 'vista').at, 500);
});

test('rolling snapshots in use are kept; undo points expire', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'vista');
  const a = await r.snaps.capture(1, 'rolling');
  a.busy = true;
  await r.snaps.forgetRolling('vista', [a.at]);
  assert.ok(r.snaps.findRolling('vista', a.at));
  a.busy = false;
  await r.snaps.forgetRolling('vista', [a.at]);
  assert.equal(r.snaps.findRolling('vista', a.at), null);
  await r.snaps.capture(1, 'undo');
  r.time.t += 10 * 60_000;
  await r.snaps.sweepUndo(1);
  assert.ok(r.snaps.undo(1));
  r.time.t += 2 * 60_000;
  await r.snaps.sweepUndo(1);
  assert.equal(r.snaps.undo(1), null);
});

test('a guest left running by an earlier core is taken over, with its overlay merged', async (t) => {
  const r = await rig(t);
  r.launcher.active[1] = true;
  r.disk.put(r.d('vista', 'run.qcow2'));
  r.hooks.onVmctl = (v) => { v.top = '/vm/state/ov-77.qcow2'; };
  await r.slots.boot(1, 'vista');
  assert.equal(r.launcher.started.length, 0, 'nothing new started');
  assert.deepEqual(r.slots.slot(1).dangling, { file: r.d('vista', 'state', 'ov-77.qcow2'), node: 'node:/vm/state/ov-77.qcow2', base: 'run-node' });
  r.disk.put(r.slots.slot(1).dangling.file);
  await r.snaps.capture(1, 'rolling');
  assert.deepEqual(r.calls(1, 'commitDown')[0].slice(1), ['node:/vm/state/ov-77.qcow2', 'run-node']);

  const other = await rig(t);
  other.launcher.active[2] = true;
  other.hooks.onVmctl = (v) => { v.name = 'xp'; };
  await assert.rejects(other.slots.boot(2, 'vista'), /running something else/);
});

test('guest input goes to the slot and waits during a switch', async (t) => {
  const r = await rig(t);
  const g = guestInput(r.slots, 1, { timeoutMs: 2000 });
  const early = g.tap(['l_ctrl', 'esc']);
  await r.slots.boot(1, 'vista');
  await early;
  await g.typeChar('A');
  await g.typeChar('é');
  await g.move(10, -4);
  await g.scroll(-2);
  await g.click(5, 6, 'left', 2);
  await g.keyDown('l_shift');
  const seen = r.ctl(1).calls.filter((c) => c[0] !== 'connect' && c[0] !== 'cmd');
  assert.deepEqual(seen, [
    ['combo', 'l_ctrl', 'esc'], ['combo', 'l_shift', 'a'], ['move', 522, 380], ['scroll', -2], ['click', 5, 6, 'left', 2], ['key', 'l_shift', true],
  ]);
  assert.deepEqual(g.screen(), [1024, 768]);
  assert.deepEqual(guestInput(r.slots, 2).screen(), [1024, 768]);
  await assert.rejects(guestInput(r.slots, 2, { timeoutMs: 50 }).tap(['a']), /waiting for VM2/);
});

test('!p presses by name through the guest helper, only on systems that have one', async (t) => {
  const r = await rig(t);
  r.hooks.boxes.Start = { x: 0, y: 738, w: 54, h: 30, role: 'push button', name: 'Start' };
  r.hooks.boxes.Edge = { x: 1000, y: 100, w: 80, h: 20, role: '43', name: 'Edge' };
  r.hooks.boxes.Apps = { x: 20, y: 20, w: 48, h: 60, role: '34', name: 'Apps' };
  r.hooks.boxes.Games = { x: 10, y: 200, w: 90, h: 18, role: '36', name: 'Games' };
  r.hooks.boxes.Settings = { x: 100, y: 100, w: 40, h: 40, role: 'android.widget.TextView', name: 'Settings' };
  await r.slots.boot(1, 'vista');
  await r.slots.boot(2, 'templeos');
  assert.deepEqual(r.helpers.map((h) => [h.vm, h.os, h.path]), [[1, 'vista', join(r.dir, 'run', 'vm1', 'helper.sock')]], 'a helper for vista, none for TempleOS');
  const clicks = (vm) => r.calls(vm, 'click').map((c) => c.slice(1));

  const g = guestInput(r.slots, 1, { timeoutMs: 2000 });
  assert.equal(await g.press('Start'), true);
  assert.deepEqual(clicks(1), [[27, 753, 'left', 1]], 'the centre of the box');
  assert.equal(await g.press('Edge'), true);
  assert.deepEqual(clicks(1)[1], [1023, 110, 'left', 1], 'clamped to the screen');
  assert.equal(await g.press('Apps'), true);
  assert.equal(await g.press('Games'), true);
  assert.deepEqual(clicks(1).slice(2), [[44, 50, 'left', 2], [55, 209, 'left', 2]], 'icons and tree items open with a double-click');
  assert.equal(await g.press('Settings'), true);
  assert.deepEqual(clicks(1)[4], [120, 120, 'left', 1], "an Android class name is one tap");
  assert.equal(await g.press('Nope'), false, 'NONE: nothing has that name');
  assert.equal(clicks(1).length, 5, 'no click for a name that is not there');
  assert.deepEqual(r.helpers[0].finds, ['Start', 'Edge', 'Apps', 'Games', 'Settings', 'Nope']);

  assert.equal(await guestInput(r.slots, 2, { timeoutMs: 2000 }).press('Start'), "can't press by name on TempleOS", 'no helper on TempleOS');
  assert.equal(clicks(2).length, 0);

  r.slots.slot(1).helper = null;
  assert.equal(await g.press('Start'), "can't press by name on Windows Vista");
  r.slots.slot(1).helper = r.helpers[0];

  await r.slots.quit(1);
  assert.equal(r.helpers[0].closed, true, 'closed with its vmctl');
  assert.equal(r.slots.slot(1).helper, null);
  r.launcher.active[1] = true;
  await r.slots.boot(1, 'xp');
  assert.deepEqual(r.helpers.map((h) => h.os), ['vista', 'xp']);
  await r.slots.detach(1);
  assert.equal(r.helpers[1].closed, true);
});

test("a relative pointer's place goes with every snapshot, bookmark and hibernation, and across a core restart", async (t) => {
  const r = await rig(t, { bases: ['vista', 'xp', 'templeos', 'win98'] });
  const pos = (vm) => r.ctl(vm).pointerState().pos;
  const moveTo = (vm, x, y) => r.ctl(vm).move(x, y);
  await r.slots.boot(1, 'templeos');
  assert.deepEqual(r.ctl(1).at, [320, 240], 'TempleOS starts in the middle of 640x480');
  await r.slots.boot(2, 'win98');
  assert.equal(pos(2), null, "98's pointer isn't known after a cold boot");
  const blind = await r.snaps.capture(2, 'rolling');
  assert.equal(blind.pointer, null);

  await moveTo(1, 100, 50);
  r.time.t += 60_000;
  const snap = await r.snaps.capture(1, 'rolling');
  assert.deepEqual(snap.pointer, [100, 50]);
  assert.deepEqual(await r.disk.readJson(r.snaps.files(snap).json), { pointer: [100, 50] });
  await moveTo(1, 500, 400);
  r.time.t += 60_000;
  await r.snaps.restore(1, snap);
  assert.deepEqual(pos(1), [100, 50], 'back where it was in the snapshot');
  assert.deepEqual(r.snaps.undo(1).pointer, [500, 400]);
  r.time.t += 60_000;
  await r.snaps.restore(1, r.snaps.undo(1));
  assert.deepEqual(pos(1), [500, 400], 'and the undo puts it back');

  const mark = await r.snaps.capture(1, 'bookmark', 'desk');
  await moveTo(1, 7, 9);
  await r.slots.hibernate(1);
  assert.deepEqual(await r.disk.readJson(r.d('templeos', 'state', 'hib.json')), { pointer: [7, 9] });
  await r.slots.boot(1, 'templeos');
  assert.deepEqual(pos(1), [7, 9], 'resumed from its hibernation');
  assert.ok(!r.disk.files.has(r.d('templeos', 'state', 'hib.json')), 'used up with the hibernation');
  await moveTo(1, 11, 12);
  await r.slots.hibernate(1);
  await r.slots.boot(1, 'vista');
  r.time.t += 60_000;
  await r.snaps.restore(1, mark);
  assert.deepEqual(pos(1), [500, 400], 'the bookmark');
  assert.deepEqual(r.snaps.hibPoint('templeos').pointer, [11, 12], 'the hibernation it replaced, kept with its pointer');
  assert.deepEqual(await r.disk.readJson(r.snaps.files(r.snaps.hibPoint('templeos')).json), { pointer: [11, 12] });

  const again = new Snapshots({ slots: r.slots, disk: r.disk, limits: () => r.limits, now: () => r.time.t });
  await again.scan(['templeos', 'win98@vm2']);
  assert.deepEqual(again.all().find((x) => x.id === snap.id).pointer, [100, 50]);
  assert.equal(again.all().find((x) => x.id === blind.id).pointer, null);

  await moveTo(1, 33, 44);
  await r.slots.savePointers();
  assert.deepEqual(await r.disk.readJson(join(r.dir, 'run', 'vm1', 'pointer.json')), { os: 'templeos', pos: [33, 44] });
  await moveTo(1, 35, 46);
  await r.slots.detach(1);
  r.launcher.active[1] = true;
  const next = new Slots({ dataRoot: r.dataRoot, runRoot: join(r.dir, 'run'), profiles: () => profiles, launcher: r.launcher, disk: r.disk,
    makeVmctl: (path, p, vm, at) => new FakeVmctl({ disk: r.disk, launcher: r.launcher, dataRoot: r.dataRoot, profile: p, vm, at }), pathEnv: async () => '/bin' });
  const launched = r.launcher.started.length;
  await next.boot(1, 'templeos');
  assert.equal(r.launcher.started.length, launched, 'taken over, not started again');
  assert.deepEqual(next.slot(1).vmctl.pointerState().pos, [35, 46], 'where the last core left it');
});

test('startCore wires chat to the VMs, keeps state through a config reload, and hibernates on stop', async (t) => {
  const r = await rig(t);
  const root = join(r.dir, 'repo');
  await cp(join(ROOT, 'config'), join(root, 'config'), { recursive: true });
  await mkdir(join(root, 'tests'), { recursive: true });
  await symlink(join(ROOT, 'tests', 'fixtures'), join(root, 'tests', 'fixtures'));
  await symlink(join(ROOT, 'packs'), join(root, 'packs'));
  const logs = [];
  const core = await startCore({
    root, dataRoot: r.dataRoot, runRoot: join(r.dir, 'run'), stage: r.stage, launcher: r.launcher, disk: r.disk,
    makeVmctl: (path, p, vm) => new FakeVmctl({ disk: r.disk, launcher: r.launcher, dataRoot: r.dataRoot, profile: p, vm }),
    pathEnv: async () => '/bin', timers: false, log: (m) => logs.push(m),
  });
  t.after(() => core.stop({ vms: 'quit' }));
  assert.equal(core.slots.slot(1).os, 'vista', 'VM1 starts with Vista');
  assert.equal(core.gate.machines.osOf(1), 'vista');

  const owner = { platform: 'youtube', channelId: 'UCowner', rawName: 'Owner', isOwner: true, isMod: false };
  core.gate.handle({ ...owner, text: '!os xp', ts: Date.now() });
  await core.slots.exclusive(1, () => {});
  assert.equal(core.slots.slot(1).os, 'xp');

  await core.snapshotRound();
  const rolls = core.snaps.rolling('xp');
  assert.equal(rolls.length, 1);
  assert.deepEqual(r.stage.rows[1], [{ at: rolls[0].at, image: core.snaps.files(rolls[0]).png }, { base: true }]);

  const limitsFile = join(root, 'config', 'limits.js');
  await writeFile(limitsFile, `${await readFile(limitsFile, 'utf8')}\n// touched\n`);
  const reloaded = await core.config.reload();
  assert.ok(reloaded.changed);
  assert.equal(core.gate.machines.osOf(1), 'xp', 'the bot keeps its state');
  assert.equal(core.slots.slot(1).os, 'xp');

  await core.stop();
  assert.equal(core.slots.slot(1).os, null);
  assert.ok(r.disk.files.has(r.d('xp', 'state', 'hib.mig')), 'stop hibernates');
  assert.deepEqual(JSON.parse(await readFile(join(r.dataRoot, 'slots.json'), 'utf8')), { 1: 'xp', 2: null, 3: null, 4: null }, 'the next start resumes xp');
});

test('close VM1 while VM2 is open: the two swap places, and nothing is moved or copied', async (t) => {
  const r = await rig(t);
  const actions = new CoreActions({ slots: r.slots, snaps: r.snaps, stage: r.stage, bot: () => ({ seed: () => {} }) });
  await actions.carryOut({ kind: 'spawn', vm: 1, os: 'xp' });
  await actions.carryOut({ kind: 'spawn', vm: 2, os: 'templeos' });
  const guest2 = r.ctl(2);
  r.time.t += 60_000;
  await actions.carryOut({ kind: 'close', vm: 1, os: 'templeos' });
  assert.deepEqual([r.slots.slot(1).os, r.slots.slot(1).machine, r.slots.slot(2).os], ['templeos', 'templeos@vm2', null]);
  assert.equal(r.ctl(1), guest2, "VM2's guest runs on where it is, as VM1");
  assert.deepEqual(r.slots.units(), { 1: 2, 2: 1, 3: 3, 4: 4 });
  assert.ok(r.disk.files.has(r.d('xp', 'state', 'hib.mig')), 'what VM1 ran is hibernated in its own machine');
  assert.equal(r.snaps.all().length, 0, 'no copy, no undo point');
  assert.deepEqual(JSON.parse(await readFile(join(r.dataRoot, 'slots.json'), 'utf8')), { 1: 'templeos', 2: null, 3: null, 4: null, units: { 1: 2, 2: 1, 3: 3, 4: 4 } });

  const snap = await r.slots.exclusive(1, () => r.snaps.capture(1, 'rolling'));
  assert.equal(snap.os, 'templeos@vm2');
  await actions.carryOut({ kind: 'spawn', vm: 2, os: 'xp' });
  assert.equal(r.slots.slot(2).machine, 'xp');
  assert.deepEqual(r.calls(2, 'resumeFrom').at(-1).slice(1), ['/vm/state/hib.mig']);
  r.time.t += 60_000;
  await actions.carryOut({ kind: 'revert', vm: 1, os: 'templeos', back: 1, at: snap.at });
  assert.equal(r.snaps.undo(1).os, 'templeos@vm2');
  assert.equal(r.snaps.undo(1).vm, 2, 'kept by unit');
  assert.equal(r.snaps.undo(2), null);

  const again = new Slots({ dataRoot: r.dataRoot, runRoot: join(r.dir, 'run'), profiles: () => profiles, launcher: r.launcher, disk: r.disk, pathEnv: async () => '/bin' });
  again.placeUnits((await again.saved()).units);
  assert.deepEqual(again.units(), { 1: 2, 2: 1, 3: 3, 4: 4 });
  const old = new Slots({ dataRoot: r.dataRoot, runRoot: join(r.dir, 'run'), profiles: () => profiles, launcher: r.launcher, disk: r.disk, pathEnv: async () => '/bin' });
  old.placeUnits({ 1: 2, 2: 1 });
  assert.deepEqual(old.units(), { 1: 2, 2: 1, 3: 3, 4: 4 });
  old.placeUnits({ 1: 2, 2: 2 });
  assert.deepEqual(old.units(), { 1: 2, 2: 1, 3: 3, 4: 4 }, 'not one of each: left as it was');

  await actions.carryOut({ kind: 'close', vm: 1 });
  assert.deepEqual(r.slots.units(), { 1: 1, 2: 2, 3: 3, 4: 4 });
  assert.deepEqual([r.slots.slot(1).machine, r.slots.slot(2).os], ['xp', null]);
  assert.equal(r.snaps.undo(2).os, 'templeos@vm2', "unit 2's undo point is VM2's again");
  assert.ok(!r.stage.notices.some((n) => /failed/.test(n)), r.stage.notices.join(' | '));
});

test('with the state store, a snapshot and an undo point go to RAM; a revert loads through the stage folder', async (t) => {
  const r = await rig(t, { store: true });
  await r.slots.boot(1, 'vista');
  assert.equal(r.slots.slot(1).stage, true, 'this QEMU sees a stage folder');
  assert.ok(r.launcher.started[0].argv.join(' ').includes(`--bind ${join(r.stageRoot, 'vm1')} /run/stage`));
  const snap = await r.snaps.capture(1, 'rolling');
  const at = r.time.t;
  assert.deepEqual(r.calls(1, 'snapshot')[0].slice(1, 2), [`/run/stage/r-${at}.mig`]);
  assert.equal(snap.ram, true);
  assert.deepEqual([...r.states.kept.keys()], [`vista/r-${at}`]);
  assert.ok(!r.disk.files.has(r.d('vista', 'state', `r-${at}.mig`)), 'no RAM file on disk');
  assert.ok(r.disk.files.has(r.d('vista', 'state', `r-${at}.qcow2`)), 'the disk part is a reflink as ever');
  assert.deepEqual(await r.disk.list(join(r.stageRoot, 'vm1')), [], 'the staged file is gone');
  const vista = profiles.vista;
  assert.equal(r.launcher.memoryMax[1], 3 * GiB, "the sandbox's own limit again (it was raised while QEMU wrote)");

  r.time.t += 60_000;
  await r.snaps.restore(1, snap);
  const undo = r.snaps.undo(1);
  assert.equal(undo.ram, true, 'the undo point went to the store too');
  assert.ok(r.states.kept.has(`vista/${undo.id}`));
  const load = r.calls(1, 'resumeFrom').at(-1);
  assert.deepEqual(load.slice(1), [`/run/stage/load-r-${at}.mig`]);
  assert.ok(r.states.calls.some((c) => c[0] === 'get' && c[1] === `vista/r-${at}` && c[2] === `vm1/load-r-${at}.mig`));
  assert.deepEqual(await r.disk.list(join(r.stageRoot, 'vm1')), [], 'the loaded file is gone once QEMU has it');

  r.time.t += 1000;
  await r.snaps.restore(1, undo);
  assert.deepEqual(r.calls(1, 'resumeFrom').at(-1).slice(1), [`/run/stage/load-${undo.id}.mig`]);
  await r.snaps.remove(snap);
  assert.ok(!r.states.kept.has(`vista/r-${at}`));
  assert.ok(vista);
});

test('a bookmark goes to the store too, durable; everything while the store is down stays on disk; a state the store refuses goes to disk', async (t) => {
  const r = await rig(t, { store: true });
  await r.slots.boot(1, 'vista');
  const mark = await r.snaps.capture(1, 'bookmark', 'castle');
  assert.equal(mark.ram, true);
  assert.ok(!r.disk.files.has(r.d('vista', 'state', `${mark.id}.mig`)));
  assert.deepEqual(r.states.calls.find((c) => c[0] === 'put' && c[1] === `vista/${mark.id}`).at(-1), 'durable', 'in the checkpoint within a minute');
  r.states.up = false;
  r.time.t += 60_000;
  const down = await r.snaps.capture(1, 'rolling');
  assert.ok(!down.ram);
  assert.ok(r.disk.files.has(r.d('vista', 'state', `${down.id}.mig`)));
  r.states.up = true;
  r.states.failPut = true;
  r.time.t += 60_000;
  const refused = await r.snaps.capture(1, 'rolling');
  assert.equal(refused.ram, false);
  assert.ok(r.disk.files.has(r.d('vista', 'state', `${refused.id}.mig`)), 'copied out of the stage folder');
  assert.deepEqual(await r.disk.list(join(r.stageRoot, 'vm1')), []);
  assert.ok(r.logs.some((m) => m.includes("didn't keep")));
  r.states.failPut = false;
  r.time.t += 60_000;
  await r.snaps.restore(1, refused);
  assert.deepEqual(r.calls(1, 'resumeFrom').at(-1).slice(1), [`/vm/state/${refused.id}.mig`]);
});

test('with the store, a switch hibernates into RAM: hib.json names the key, a resume uses it up', async (t) => {
  const r = await rig(t, { store: true });
  const actions = new CoreActions({ slots: r.slots, snaps: r.snaps, stage: r.stage, bot: () => ({ seed: () => {} }) });
  await r.slots.boot(1, 'vista');
  await actions.carryOut({ kind: 'os', vm: 1, os: 'xp' });
  const info = await r.disk.readJson(r.d('vista', 'state', 'hib.json'));
  assert.match(info.ram, /^hib-\d+$/);
  assert.ok(r.states.kept.has(`vista/${info.ram}`), 'in the store');
  assert.ok(!r.disk.files.has(r.d('vista', 'state', 'hib.mig')), 'nothing on disk but hib.json');
  assert.deepEqual(await r.disk.list(join(r.stageRoot, 'vm1')), [], 'the staged file is gone');
  assert.equal(await r.slots.hibernationKey('vista'), `vista/${info.ram}`);
  await r.snaps.scan(['vista', 'xp']);
  assert.ok(r.states.kept.has(`vista/${info.ram}`));

  await actions.carryOut({ kind: 'os', vm: 1, os: 'vista' });
  assert.deepEqual(r.calls(1, 'resumeFrom').at(-1).slice(1), [`/run/stage/${info.ram}.mig`]);
  assert.ok(!r.states.kept.has(`vista/${info.ram}`), 'used up');
  assert.ok(!r.disk.files.has(r.d('vista', 'state', 'hib.json')));
  assert.deepEqual(await r.disk.list(join(r.stageRoot, 'vm1')), []);

  const xp = await r.slots.hibernationKey('xp');
  assert.ok(xp);
  r.states.kept.delete(xp);
  await actions.carryOut({ kind: 'os', vm: 1, os: 'xp' });
  assert.equal(r.slots.slot(1).os, 'xp');
  assert.equal(r.slots.slot(1).from, 'disk');
  assert.deepEqual(r.calls(1, 'resumeFrom'), [], "this QEMU resumed nothing: it booted xp's disk");
  assert.ok(r.logs.some((m) => m.includes("isn't in the state store")));
  assert.equal(await r.slots.hibernationKey('xp'), null);
  assert.ok(!r.stage.notices.some((n) => /failed/.test(n)), r.stage.notices.join(' | '));
});

test("a bookmark loaded over a system hibernated in RAM keeps that hibernation as the system's undo point, in RAM", async (t) => {
  const r = await rig(t, { store: true });
  const actions = new CoreActions({ slots: r.slots, snaps: r.snaps, stage: r.stage, bot: () => ({ seed: () => {} }) });
  await r.slots.boot(1, 'xp');
  await actions.carryOut({ kind: 'save', vm: 1, os: 'xp', name: 'desk', replaces: null });
  r.time.t += 60_000;
  await actions.carryOut({ kind: 'os', vm: 1, os: 'vista' });
  const hib = await r.slots.hibernationKey('xp');
  r.time.t += 60_000;
  await actions.carryOut({ kind: 'load', vm: 1, name: 'desk', os: 'xp', machine: 'xp' });
  const point = r.snaps.hibPoint('xp');
  assert.ok(point?.ram, 'the undo point is in RAM');
  assert.ok(r.states.kept.has(`xp/${point.id}`));
  assert.ok(!r.states.kept.has(hib), 'under its own key now');
  assert.ok(r.states.calls.some((c) => c[0] === 'copy' && c[1] === hib));
  assert.equal(r.slots.slot(1).os, 'xp');
  assert.ok(!r.stage.notices.some((n) => /failed/.test(n)), r.stage.notices.join(' | '));
});

test('a scan keeps snapshots the store has, drops the ones it lost and what it keeps for no snapshot', async (t) => {
  const r = await rig(t, { store: true });
  await r.slots.boot(1, 'vista');
  const a = await r.snaps.capture(1, 'rolling');
  r.time.t += 60_000;
  const b = await r.snaps.capture(1, 'rolling');
  r.states.kept.delete(`vista/${b.id}`);
  r.states.kept.set('vista/r-1', { bytes: 1 });
  r.states.kept.set('win10/r-1', { bytes: 1 });
  r.disk.put(join(r.stageRoot, 'vm1', 'r-5.mig'));
  const again = new Snapshots({ slots: r.slots, disk: r.disk, limits: () => r.limits, now: () => r.time.t, states: r.states });
  await again.scan(['vista']);
  assert.deepEqual(again.all().map((x) => [x.id, x.ram]), [[a.id, true]]);
  assert.ok(!r.disk.files.has(r.d('vista', 'state', `${b.id}.qcow2`)), "the lost one's disk goes too");
  assert.deepEqual([...r.states.kept.keys()].sort(), [`vista/${a.id}`, 'win10/r-1']);
  assert.deepEqual(await r.disk.list(join(r.stageRoot, 'vm1')), []);
});

test('over its RAM cap, the oldest rolling snapshots in the store go first', async (t) => {
  const r = await rig(t, { store: true });
  await r.slots.boot(1, 'vista');
  r.states.bytesEach = 0.4 * GiB;
  const recs = [];
  for (let i = 0; i < 4; i++) {
    recs.push(await r.snaps.capture(1, 'rolling'));
    r.time.t += 60_000;
  }
  await r.snaps.enforceBudget();
  assert.deepEqual(r.snaps.rolling('vista').map((x) => x.id), [recs[3].id, recs[2].id]);
  assert.deepEqual(r.forgotten.map(([, at]) => at), [recs[0].at, recs[1].at]);
  assert.equal(r.states.kept.size, 2);
});

test('input that comes during a load waits for the loaded guest instead of reaching the paused one', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'vista');
  const actions = new CoreActions({ slots: r.slots, snaps: r.snaps });
  await r.snaps.capture(1, 'bookmark', 'music');
  r.time.t += 60_000;
  const keys = guestInput(r.slots, 1);
  let tapped = null;
  const old = r.ctl(1);
  const loading = actions.carryOut({ kind: 'load', vm: 1, name: 'music' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(r.slots.slot(1).ready, false, 'held while it loads');
  const tap = keys.tap(['meta_l']).then(() => { tapped = r.slots.slot(1).vmctl; });
  await loading;
  await tap;
  assert.ok(tapped, 'the key went through');
  assert.notEqual(tapped, old, 'to the guest that was loaded, not the one being saved');
  assert.ok(!old.calls.some((c) => c[0] === 'combo'));
});

test('three VMs: !close 1 has the last move over into its place, and the next VM opens in the unit it left', async (t) => {
  const r = await rig(t);
  const actions = new CoreActions({ slots: r.slots, snaps: r.snaps, stage: r.stage, bot: () => ({ seed: () => {} }) });
  await actions.carryOut({ kind: 'spawn', vm: 1, os: 'xp' });
  await actions.carryOut({ kind: 'spawn', vm: 2, os: 'templeos' });
  await actions.carryOut({ kind: 'spawn', vm: 3, os: 'vista' });
  assert.deepEqual([1, 2, 3].map((vm) => r.slots.slot(vm).machine), ['xp', 'templeos@vm2', 'vista@vm3']);
  const guest3 = r.ctl(3);
  r.time.t += 60_000;
  await actions.carryOut({ kind: 'close', vm: 1, os: 'vista' });
  assert.deepEqual([1, 2, 3].map((vm) => r.slots.slot(vm).os), ['vista', 'templeos', null]);
  assert.equal(r.ctl(1), guest3, "VM3's guest runs on where it is, as VM1");
  assert.deepEqual(r.slots.units(), { 1: 3, 2: 2, 3: 1, 4: 4 });
  assert.ok(r.disk.files.has(r.d('xp', 'state', 'hib.mig')), 'what VM1 ran is hibernated in its own machine');
  assert.deepEqual(JSON.parse(await readFile(join(r.dataRoot, 'slots.json'), 'utf8')), { 1: 'vista', 2: 'templeos', 3: null, 4: null, units: { 1: 3, 2: 2, 3: 1, 4: 4 } });
  await actions.carryOut({ kind: 'spawn', vm: 3, os: 'xp' });
  assert.equal(r.slots.slot(3).machine, 'xp');
  await actions.carryOut({ kind: 'close', vm: 3 });
  assert.deepEqual(r.slots.units(), { 1: 3, 2: 2, 3: 1, 4: 4 });
  assert.equal(r.slots.slot(3).os, null);
  assert.ok(!r.stage.notices.some((n) => /failed/.test(n)), r.stage.notices.join(' | '));
});
