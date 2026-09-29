import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { loadProfiles } from '../../core/profiles.js';
import { Slots, PARK } from '../../core/slots.js';
import { Snapshots } from '../../core/snapshots.js';
import { qemuArgv } from '../../core/qemu.js';
import { bwrap, hostPaths } from '../../core/sandbox.js';
import { grabFrame, pngOf } from '../../core/vncshot.js';
import { FakeVnc } from '../../stage/fakevnc.js';
import { CoreActions } from '../../core/actions.js';
import { FakeDisk, FakeLauncher, FakeVmctl } from './fakes.js';

const ROOT = new URL('../../', import.meta.url).pathname;
const loaded = await loadProfiles(join(ROOT, 'config/guests.js'));
const mc = Object.freeze({ ...loaded.minecraft, gpu: true, needsBaseState: false });
const profiles = { ...loaded, minecraft: mc };
const CONNECT = 'socat - UNIX-CONNECT:{path}';
const GPU = { devices: ['/dev/dri/renderD128', '/dev/nvidiactl'], sys: ['/sys/class/drm'], env: { GBM_BACKEND: 'nvidia-drm' } };

class FakeGame {
  calls = [];
  open = 'New World';
  answers = true;
  constructor(disk, runImg) { Object.assign(this, { disk, runImg }); }
  #copies() { return this.disk.files.get(this.runImg)?.copies ?? []; }
  async ping() { this.calls.push(['ping']); return this.answers ? 'vmhelper-minecraft 1' : null; }
  static frozen = false;
  async find(name) { return this.answers && !FakeGame.frozen && name === 'Singleplayer' && !this.open ? { x: 1, y: 1, w: 1, h: 1 } : null; }
  async mode() { return this.answers && !FakeGame.frozen ? (this.open ? 'play' : 'menu') : null; }
  async lan(n) { this.calls.push(['lan', n]); return this.answers; }
  async setTime() { return false; }
  async saveWorld(copy) {
    this.calls.push(['save', copy]);
    if (!this.answers) return null;
    if (!this.open) return { level: null };
    const f = this.disk.files.get(this.runImg);
    f.copies = [...this.#copies(), { copy, level: this.open }];
    return { level: this.open };
  }
  async loadWorld(copy) {
    this.calls.push(['load', copy]);
    if (!this.answers) return null;
    if (copy == null) { this.open = null; return 'ok'; }
    const c = this.#copies().find((x) => x.copy === copy);
    if (!c) return 'nocopy';
    this.open = c.level;
    this.loaded = copy;
    return 'ok';
  }
  async dropWorld(copy) { this.calls.push(['drop', copy]); return true; }
  close() {}
}

async function rig(t, { park = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-gpu-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataRoot = join(dir, 'data');
  const disk = new FakeDisk();
  const d = (os, ...p) => join(dataRoot, os, ...p);
  for (const os of ['minecraft', 'vista']) disk.put(d(os, 'base.qcow2'), { bytes: 5 * 1024 ** 3 });
  const launcher = new FakeLauncher();
  const start = launcher.start.bind(launcher);
  launcher.start = async (o) => {
    const h = await start(o);
    launcher.active[o.vm] = true;
    if (String(o.vm).endsWith('g')) {
      const run = join(dir, 'run', `vm${o.vm}`), lan = join(dir, 'run', 'lan', `vm${o.vm}`);
      for (const f of [join(run, 'qmp.sock'), join(run, 'vnc.sock'), join(run, 'helper.sock'), join(lan, 'lan.sock')]) {
        await mkdir(dirname(f), { recursive: true });
        await writeFile(f, String(o.vm));
      }
    }
    return h;
  };
  const logs = [];
  const games = [];
  const makeVmctl = (path, p, vm, at, dataDir) => {
    const v = new FakeVmctl({ disk, launcher, dataRoot, profile: p, vm, at });
    if (dataDir) v.dataDir = dataDir;
    return v;
  };
  const makeHelper = (path, p, vm) => {
    const g = new FakeGame(disk, d(vm === 1 ? p.os : `${p.os}@vm2`, 'run.qcow2'));
    games.push(g);
    return g;
  };
  const slots = new Slots({ dataRoot, runRoot: join(dir, 'run'), profiles: () => profiles, launcher, disk, makeVmctl, makeHelper,
    pathEnv: async () => '/bin', qemuVersion: async () => 'QEMU emulator version 11.1.0', log: (m) => logs.push(m),
    gpu: () => GPU, helperUpMs: [1, 1, 1], clockRetryMs: [1], gameUp: { everyMs: 1, stallMs: 30 }, parkMs: () => park?.ms ?? 0 });
  const limits = { snapshots: { undoMinutes: 10, diskCapGiB: 400, diskFloorGiB: 1, tiers: [{ everyMinutes: 1, keepMinutes: 15 }] } };
  let now = 1_000_000;
  const snaps = new Snapshots({ slots, disk, limits: () => limits, now: () => (now += 1000), log: (m) => logs.push(m) });
  const game = () => games.at(-1);
  const argv = () => launcher.started.at(-1).argv;
  const onGpu = () => argv().some((a) => a.startsWith('virtio-vga-gl'));
  return { dir, dataRoot, disk, launcher, logs, games, game, slots, snaps, d, argv, onGpu };
}

test('on the GPU: virtio-vga-gl at the profile\'s size, drawn headless on the render node; in software, the command line it always had', () => {
  const a = qemuArgv(mc, 1, { connect: CONNECT });
  const at = (flag) => a[a.indexOf(flag) + 1];
  assert.equal(at('-vga'), 'none');
  assert.equal(at('-display'), 'egl-headless,rendernode=/dev/dri/renderD128');
  assert.ok(a.includes('virtio-vga-gl,xres=1024,yres=768'));
  assert.ok(!a.some((x) => /^VGA\.[xy]res=/.test(x)), 'the standard VGA\'s EDID size goes with it');
  const soft = qemuArgv({ ...mc, gpu: false }, 1, { connect: CONNECT });
  assert.ok(!soft.some((x) => x.startsWith('virtio-vga-gl')) && soft[soft.indexOf('-display') + 1] === 'none', 'in software: as before the GPU, so saved states of RAM still fit');
  assert.ok(soft.includes('VGA.xres=1024') && soft[soft.indexOf('-vga') + 1] === 'std');
});

test('the game feed: a virtio-serial port on /run/vm/feed.sock on the GPU; none in software, whose states of RAM were made without it', () => {
  assert.equal(mc.feed, true, 'Minecraft has one');
  const a = qemuArgv(mc, 1, { connect: CONNECT });
  assert.ok(a.includes('socket,id=feed,path=/run/vm/feed.sock,server=on,wait=off'));
  assert.ok(a.includes('virtserialport,bus=vser.0,chardev=feed,name=vmstream.feed'));
  const soft = qemuArgv({ ...mc, gpu: false }, 1, { connect: CONNECT });
  assert.ok(!soft.some((x) => /feed|virtio-serial/.test(x)));
});

test('the sandbox binds the GPU\'s nodes, /sys and driver only for a guest on the GPU', () => {
  const hp = hostPaths('/data', 'minecraft', 1, '/run/vs');
  const a = bwrap(['qemu-system-x86_64'], hp, '/bin', GPU);
  const pairs = (flag) => a.flatMap((x, i) => (x === flag ? [`${a[i + 1]}=${a[i + 2]}`] : []));
  assert.deepEqual(pairs('--dev-bind'), ['/dev/kvm=/dev/kvm', '/dev/dri/renderD128=/dev/dri/renderD128', '/dev/nvidiactl=/dev/nvidiactl']);
  assert.ok(pairs('--ro-bind').includes('/sys/class/drm=/sys/class/drm'));
  assert.ok(pairs('--setenv').includes('GBM_BACKEND=nvidia-drm'));
  assert.ok(a.indexOf('--') > a.indexOf('GBM_BACKEND'), 'all before QEMU');
  const plain = bwrap(['qemu-system-x86_64'], hp, '/bin');
  assert.ok(!plain.some((x) => x.startsWith('/dev/dri') || x.startsWith('/sys') || x === 'GBM_BACKEND'));
});

test('a new disk boots on the GPU, cold; a disk on an older image and a state of RAM load in software, as made', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'minecraft');
  assert.ok(r.onGpu(), 'a new disk: on the GPU');
  assert.ok(!r.argv().includes('-incoming'), 'cold: no base state on the GPU');
  assert.equal(r.slots.slot(1).profile.gpu, true);
  assert.ok(!r.logs.some((m) => /boots cold/.test(m)), 'nothing to say about it');
  await r.slots.quit(1);
  r.disk.files.get(r.d('minecraft', 'run.qcow2')).backing = 'base-20260926010400.qcow2';
  await r.slots.boot(1, 'minecraft');
  assert.ok(r.onGpu(), 'made on the GPU, it stays there');
  await r.slots.quit(1);
  await r.disk.remove(r.d('minecraft', 'run.gpu.json'));
  await r.slots.boot(1, 'minecraft');
  assert.ok(!r.onGpu());
  assert.equal(r.slots.slot(1).profile.gpu, false);
  await r.slots.quit(1);
  await r.slots.markGpu('minecraft', true);
  r.disk.put(r.d('minecraft', 'state', 'hib.mig'));
  await r.slots.boot(1, 'minecraft');
  assert.ok(r.argv().includes('-incoming') && !r.onGpu());
  assert.equal(r.slots.slot(1).from, 'hib');
  await r.slots.hibernate(1);
  assert.ok(await r.disk.exists(r.d('minecraft', 'state', 'hib.mig')));
});

test('a snapshot on the GPU is a world save: the game copies its world, the disk with the copy is kept, no RAM', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'minecraft');
  const rec = await r.slots.exclusive(1, () => r.snaps.capture(1, 'rolling'));
  assert.deepEqual(rec.world, { copy: rec.id, level: 'New World' });
  assert.deepEqual(r.game().calls.filter((c) => c[0] === 'save'), [['save', rec.id]]);
  const f = r.snaps.files(rec);
  assert.ok(await r.disk.exists(f.qcow2));
  assert.ok(!await r.disk.exists(f.mig), 'no RAM');
  assert.deepEqual((await r.disk.readJson(f.json)).world, rec.world);
  const calls = r.slots.slot(1).vmctl.calls.map((c) => c[0]);
  assert.deepEqual(calls.slice(calls.indexOf('stop'), calls.indexOf('cont') + 1), ['stop', 'cont'], 'the disk copied in a pause of a moment');
  assert.ok(!calls.includes('snapshot') && !calls.includes('hibernate'));
  assert.ok(r.disk.ops.includes(`clone ${r.d('minecraft', 'run.qcow2')} ${f.qcow2}`));
  r.game().open = null;
  const title = await r.slots.exclusive(1, () => r.snaps.capture(1, 'rolling'));
  assert.deepEqual(title.world, { copy: null, level: null });
  r.game().answers = false;
  await assert.rejects(r.slots.exclusive(1, () => r.snaps.capture(1, 'rolling')), /isn't up yet/);
  await assert.rejects(r.slots.exclusive(1, () => r.snaps.capture(1, 'bookmark', 'x')), /isn't up yet/);
  assert.equal(r.snaps.rolling('minecraft').length, 2);
  const undo = await r.slots.exclusive(1, () => r.snaps.capture(1, 'undo'));
  assert.deepEqual(undo.world, { copy: null, level: null });
  assert.ok(await r.disk.exists(r.snaps.files(undo).qcow2));
  assert.ok(r.logs.some((m) => /isn't up yet; its undo point is its disk as it is/.test(m)));
  const again = new Snapshots({ slots: r.slots, disk: r.disk, limits: () => ({ snapshots: { undoMinutes: 10 } }) });
  await again.scan(['minecraft']);
  assert.deepEqual(again.rolling('minecraft').map((x) => x.world), [title.world, rec.world]);
});

test('going back on the GPU: the running game opens the copy itself; nothing restarts', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'minecraft');
  const back = await r.slots.exclusive(1, () => r.snaps.capture(1, 'rolling'));
  r.game().open = 'Other World';
  const starts = r.launcher.started.length;
  await r.slots.exclusive(1, () => r.snaps.restore(1, back));
  assert.equal(r.launcher.started.length, starts, 'no new QEMU');
  assert.ok(!r.slots.slot(1).vmctl.calls.some((c) => c[0] === 'quit'));
  assert.equal(r.game().loaded, back.id);
  assert.equal(r.game().open, 'New World');
  const undo = r.snaps.undo(1);
  assert.deepEqual(undo.world, { copy: undo.id, level: 'Other World' }, 'the state before is the undo point, a world save too');
  assert.ok(r.logs.some((m) => /opened its world save r-\d+ in/.test(m)));
  await r.slots.exclusive(1, () => r.snaps.restore(1, undo));
  assert.equal(r.game().open, 'Other World');
  assert.equal(r.launcher.started.length, starts);
});

test('a copy the running disk hasn\'t: the snapshot\'s disk boots cold and the game opens the copy from it', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'minecraft');
  const back = await r.slots.exclusive(1, () => r.snaps.capture(1, 'bookmark', 'base1'));
  await r.slots.exclusive(1, () => r.snaps.fresh(1, { keep: true }));
  const starts = r.launcher.started.length;
  await r.slots.exclusive(1, () => r.snaps.restore(1, back));
  const g = r.game();
  assert.equal(r.launcher.started.length, starts + 1, 'booted again');
  assert.ok(!r.argv().includes('-incoming') && r.onGpu(), 'cold, on the GPU');
  assert.equal(r.disk.files.get(r.d('minecraft', 'run.qcow2')).from, r.snaps.files(back).qcow2, 'the snapshot\'s disk');
  assert.deepEqual(await r.disk.readJson(r.d('minecraft', 'run.gpu.json')), { gpu: true }, 'marked as made on the GPU');
  const order = g.calls.map((c) => c.join(' '));
  assert.ok(order.indexOf('lan 1') >= 0 && order.indexOf('lan 1') < order.indexOf(`load ${back.id}`), 'its LAN place (its player) first, then the world');
  assert.equal(g.open, 'New World');
  assert.equal(r.slots.slot(1).from, 'world');
  assert.ok(r.logs.some((m) => /didn't open b-base1-\d+ in the running game \(nocopy\); booting its disk/.test(m)));
});

test('switching away on the GPU saves the world and quits; switching back boots cold and opens it', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'minecraft');
  r.game().open = 'Castle';
  await r.slots.hibernate(1);
  const info = await r.disk.readJson(r.d('minecraft', 'state', 'hib.json'));
  assert.match(info.world.copy, /^hib-\d+$/);
  assert.equal(info.world.level, 'Castle');
  assert.ok(!await r.disk.exists(r.d('minecraft', 'state', 'hib.mig')));
  assert.equal(r.slots.slot(1).os, null);
  await r.slots.boot(1, 'minecraft');
  assert.ok(!r.argv().includes('-incoming') && r.onGpu());
  assert.equal(r.game().loaded, info.world.copy);
  assert.equal(r.game().open, 'Castle');
  assert.equal(r.slots.slot(1).from, 'world');
  assert.equal(await r.disk.readJson(r.d('minecraft', 'state', 'hib.json')), null, 'used up');
  r.game().open = null;
  await r.slots.hibernate(1);
  await r.slots.boot(1, 'minecraft');
  assert.ok(!r.game().calls.some((c) => c[0] === 'load'));
});

test('a bookmark of a system hibernated on the GPU keeps that world save as the system\'s undo point', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'minecraft');
  const mark = await r.slots.exclusive(1, () => r.snaps.capture(1, 'bookmark', 'farm'));
  r.game().open = 'Later';
  await r.slots.exclusive(1, async () => { await r.slots.hibernate(1); await r.slots.boot(1, 'vista'); });
  const hib = await r.disk.readJson(r.d('minecraft', 'state', 'hib.json'));
  await r.slots.exclusive(1, () => r.snaps.restore(1, mark));
  const point = r.snaps.hibPoint('minecraft');
  assert.deepEqual(point.world, hib.world, 'the hibernation, kept');
  assert.equal(r.slots.slot(1).os, 'minecraft');
  assert.equal(r.game().loaded, mark.id);
  await r.slots.exclusive(1, () => r.snaps.restore(1, point));
  assert.equal(r.game().open, 'Later');
});

test('a bookmark loaded right after a reset, while the game is still starting, goes through', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'minecraft');
  const mark = await r.slots.exclusive(1, () => r.snaps.capture(1, 'bookmark', 'farm'));
  await r.slots.exclusive(1, () => r.snaps.fresh(1, { keep: true }));
  r.game().answers = false;
  const starting = r.game();
  await r.slots.exclusive(1, () => r.snaps.restore(1, mark));
  assert.ok(!starting.calls.some((c) => c[0] === 'load'), 'no load asked of a game still starting');
  assert.notEqual(r.game(), starting, 'booted again');
  assert.equal(r.game().loaded, mark.id);
  assert.equal(r.slots.slot(1).from, 'world');
});

test('the clock resync leaves a guest whose helper has no clock to set (Minecraft) alone', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'minecraft');
  let asked = 0;
  r.game().setTime = async () => { asked++; return false; };
  r.slots.syncClocks();
  await new Promise((res) => setTimeout(res, 10));
  assert.equal(asked, 0);
  assert.ok(!r.logs.some((m) => /clock isn't set/.test(m)));
});

test('a game that freezes while it starts on the GPU is restarted once; the slot is busy until it is up', async (t) => {
  const r = await rig(t);
  FakeGame.frozen = true;
  t.after(() => { FakeGame.frozen = false; });
  const booting = r.slots.boot(1, 'minecraft');
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(r.slots.slot(1).busy, true, 'input waits meanwhile');
  FakeGame.frozen = false;
  await booting;
  assert.ok(r.slots.slot(1).vmctl.calls.some((c) => c[0] === 'reset'), 'restarted');
  assert.ok(r.logs.some((m) => /wasn't at its title screen 0.03 s after it started; restarting it/.test(m)));
  assert.ok(r.logs.some((m) => /is up after its restart/.test(m)));
});

test('a snapshot deleted while its game runs has the game drop its copy', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'minecraft');
  const rec = await r.slots.exclusive(1, () => r.snaps.capture(1, 'rolling'));
  await r.snaps.forgetRolling('minecraft', [rec.at]);
  assert.deepEqual(r.game().calls.at(-1), ['drop', rec.id]);
});

test('a picture over VNC: one whole frame as a PNG', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-vnc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vnc = new FakeVnc({ w: 64, h: 48, bg: [10, 200, 30], name: 'gpu' });
  const sock = join(dir, 'vnc.sock');
  await vnc.listen(sock);
  t.after(() => vnc.close());
  const f = await grabFrame(sock, 5000);
  assert.equal(f.w, 64);
  assert.equal(f.h, 48);
  assert.ok(f.rgb.equals(Buffer.from(vnc.px)), 'every pixel as the server has it');
  const png = pngOf(f);
  assert.deepEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47]);
  assert.equal(png.readUInt32BE(16), 64);
});

test('the tile\'s loading line expects a GPU system\'s cold boots, and learns each system\'s own times', async (t) => {
  const r = await rig(t);
  const busy = [];
  const actions = new CoreActions({ slots: r.slots, snaps: r.snaps, stage: { busy: (vm, label, ms) => { if (label) busy.push([label, ms]); } } });
  await actions.carryOut({ kind: 'spawn', vm: 1, os: 'minecraft' });
  assert.deepEqual(busy.at(-1), ['Starting Minecraft', 35000], 'a cold boot, not a resume');
  const rec = await r.slots.exclusive(1, () => r.snaps.capture(1, 'rolling'));
  await actions.carryOut({ kind: 'revert', vm: 1, at: rec.at, back: 1 });
  assert.deepEqual(busy.at(-1), ['Loading 1 min back', 9000]);
  await actions.carryOut({ kind: 'revert', vm: 1, at: rec.at, back: 1 });
  assert.ok(busy.at(-1)[1] < 9000, 'then what it took (fakes take no time)');
  await actions.carryOut({ kind: 'os', vm: 1, os: 'vista' });
  assert.deepEqual(busy.at(-1), ['Switching to Windows Vista', 10000]);
  const v = await r.slots.exclusive(1, () => r.snaps.capture(1, 'rolling'));
  await actions.carryOut({ kind: 'revert', vm: 1, at: v.at, back: 1 });
  assert.deepEqual(busy.at(-1), ['Loading 1 min back', 5000], 'Vista\'s reverts aren\'t Minecraft\'s');
});

const ino = async (f) => (await stat(f).catch(() => null))?.ino ?? null;

test('parking: a switch away pauses the game in its own unit; a switch back resumes it at once, world open', async (t) => {
  const r = await rig(t, { park: { ms: 60_000 } });
  const own = join(r.dir, 'run', 'vm1g'), slotRun = join(r.dir, 'run', 'vm1');
  await r.slots.boot(1, 'minecraft');
  assert.equal(r.launcher.started.at(-1).vm, '1g', 'a unit of its own');
  const a = r.argv();
  assert.equal(a[a.indexOf('/run/vm') - 1], own, 'and a run dir of its own');
  for (const f of ['qmp.sock', 'vnc.sock', 'helper.sock']) assert.equal(await ino(join(slotRun, f)), await ino(join(own, f)), `${f}: linked where the stage looks`);
  assert.equal(await ino(join(r.dir, 'run', 'lan', 'vm1', 'lan.sock')), await ino(join(r.dir, 'run', 'lan', 'vm1g', 'lan.sock')), 'and where the other VM sends');
  r.game().open = 'Castle';
  const mc = r.slots.slot(1).vmctl;
  await r.slots.exclusive(1, () => r.slots.hibernate(1, { park: true }));
  assert.ok(mc.calls.some((c) => c[0] === 'stop') && !mc.calls.some((c) => c[0] === 'quit'), 'paused, not quit');
  assert.equal(r.launcher.active['1g'], true);
  assert.equal(r.slots.slot(1).os, null);
  const parked = await r.disk.readJson(r.d('minecraft', 'state', PARK));
  assert.equal(parked.key, '1g');
  const hib = await r.disk.readJson(r.d('minecraft', 'state', 'hib.json'));
  assert.equal(hib.world.level, 'Castle', 'its world saved all the same');
  assert.equal(await ino(join(slotRun, 'vnc.sock')), null, 'out of the slot\'s dir');
  await r.slots.exclusive(1, () => r.slots.boot(1, 'vista'));
  assert.equal(r.launcher.started.at(-1).vm, 1);
  await r.slots.exclusive(1, () => r.slots.hibernate(1, { park: true }));
  assert.ok(await r.disk.exists(r.d('vista', 'state', 'hib.mig')), 'a system in software hibernates as before');
  const starts = r.launcher.started.length;
  await r.slots.exclusive(1, () => r.slots.boot(1, 'minecraft'));
  assert.equal(r.launcher.started.length, starts, 'no new QEMU');
  assert.equal(r.slots.slot(1).from, 'parked');
  assert.equal(r.slots.slot(1).vmctl.calls.at(-1)?.[0], 'cont');
  assert.equal(await ino(join(slotRun, 'vnc.sock')), await ino(join(own, 'vnc.sock')), 'linked in again');
  assert.equal(await r.disk.readJson(r.d('minecraft', 'state', PARK)), null);
  assert.equal(await r.disk.readJson(r.d('minecraft', 'state', 'hib.json')), null, 'its world save isn\'t needed');
  assert.deepEqual(r.game().calls.filter((c) => c[0] === 'drop'), [['drop', hib.world.copy]]);
  assert.ok(r.game().calls.some((c) => c[0] === 'lan'), 'its LAN place again');
  assert.ok(!r.game().calls.some((c) => c[0] === 'load'), 'no world to open: it is open');
  assert.ok(r.logs.some((m) => /minecraft back from parking in/.test(m)));
});

test('parking off (the default): a switch away saves the world and quits, as before', async (t) => {
  const r = await rig(t);
  await r.slots.boot(1, 'minecraft');
  assert.equal(r.launcher.started.at(-1).vm, 1, 'the slot\'s own unit');
  await r.slots.exclusive(1, () => r.slots.close(1));
  assert.equal(r.launcher.active[1], false);
  assert.equal(await r.disk.readJson(r.d('minecraft', 'state', PARK)), null);
});

test('a parked machine whose disk is replaced (a bookmark loaded) stops first, then boots the bookmark', async (t) => {
  const r = await rig(t, { park: { ms: 60_000 } });
  await r.slots.boot(1, 'minecraft');
  const mark = await r.slots.exclusive(1, () => r.snaps.capture(1, 'bookmark', 'farm'));
  r.game().open = 'Later';
  await r.slots.exclusive(1, async () => { await r.slots.hibernate(1, { park: true }); await r.slots.boot(1, 'vista'); });
  const parkedProc = r.launcher.procs['1g'];
  await r.slots.exclusive(1, () => r.snaps.restore(1, mark));
  assert.equal(await parkedProc.handle.exited, 'killed', 'the parked QEMU stopped before its disk went');
  assert.equal(r.slots.slot(1).os, 'minecraft');
  assert.equal(r.slots.slot(1).from, 'world');
  assert.equal(r.game().loaded, mark.id);
  assert.equal(await r.disk.readJson(r.d('minecraft', 'state', PARK)), null);
  const point = r.snaps.hibPoint('minecraft');
  assert.equal(point.world.level, 'Later', 'the parked world is the system\'s undo point, as a hibernation\'s');
});

test('a parking whose time is up stops; the switch back boots cold into the world it saved', async (t) => {
  const r = await rig(t, { park: { ms: 20 } });
  await r.slots.boot(1, 'minecraft');
  r.game().open = 'Castle';
  await r.slots.exclusive(1, () => r.slots.hibernate(1, { park: true }));
  await new Promise((res) => setTimeout(res, 60));
  assert.equal(r.launcher.active['1g'], false, 'stopped by its timer');
  assert.equal(await r.disk.readJson(r.d('minecraft', 'state', PARK)), null);
  const starts = r.launcher.started.length;
  await r.slots.exclusive(1, () => r.slots.boot(1, 'minecraft'));
  assert.equal(r.launcher.started.length, starts + 1, 'a cold boot');
  assert.equal(r.slots.slot(1).from, 'world');
  assert.equal(r.game().open, 'Castle');
});

test('a parked machine that doesn\'t answer boots cold instead; expireParked stops what is left', async (t) => {
  const r = await rig(t, { park: { ms: 60_000 } });
  await r.slots.boot(1, 'minecraft');
  r.game().open = 'Castle';
  await r.slots.exclusive(1, () => r.slots.hibernate(1, { park: true }));
  const make = r.slots.makeVmctl;
  let broken = true;
  r.slots.makeVmctl = (...a) => {
    const v = make(...a);
    if (broken) { broken = false; v.connect = async () => { throw new Error('no answer'); }; }
    return v;
  };
  const parkedProc = r.launcher.procs['1g'];
  await r.slots.exclusive(1, () => r.slots.boot(1, 'minecraft'));
  assert.equal(await parkedProc.handle.exited, 'killed');
  assert.equal(r.slots.slot(1).from, 'world');
  assert.equal(r.game().open, 'Castle');
  assert.ok(r.logs.some((m) => /didn't come back from parking \(no answer\); booting it cold/.test(m)));
  await r.slots.exclusive(1, () => r.slots.hibernate(1, { park: true }));
  await r.slots.expireParked();
  assert.equal(r.launcher.active['1g'], true, 'its time isn\'t up');
  await r.slots.expireParked({ all: true });
  assert.equal(r.launcher.active['1g'], false);
  assert.equal(await r.disk.readJson(r.d('minecraft', 'state', PARK)), null);
});

test('a core started later brings a parked machine back, and takes over one on the GPU running in its own unit', async (t) => {
  const r = await rig(t, { park: { ms: 60_000 } });
  await r.slots.boot(1, 'minecraft');
  await r.slots.exclusive(1, () => r.slots.hibernate(1, { park: true }));
  const again = () => new Slots({ dataRoot: r.dataRoot, runRoot: join(r.dir, 'run'), profiles: () => profiles, launcher: r.launcher, disk: r.disk,
    makeVmctl: r.slots.makeVmctl, makeHelper: r.slots.makeHelper, pathEnv: async () => '/bin', qemuVersion: async () => 'QEMU emulator version 11.1.0',
    log: (m) => r.logs.push(m), gpu: () => GPU, helperUpMs: [1], clockRetryMs: [1], gameUp: { everyMs: 1, stallMs: 30 }, parkMs: () => 60_000 });
  const next = again();
  const starts = r.launcher.started.length;
  await next.boot(1, 'minecraft');
  assert.equal(next.slot(1).from, 'parked');
  next.detach(1);
  const third = again();
  await third.boot(1, 'minecraft');
  assert.equal(r.launcher.started.length, starts, 'no new QEMU either time');
  assert.equal(third.slot(1).key, '1g', 'taken over in its own unit');
  assert.equal(third.slot(1).os, 'minecraft');
});

test('parking turned off in the config: what is parked stops at the next expireParked; the next start is in the slot\'s unit', async (t) => {
  const park = { ms: 60_000 };
  const r = await rig(t, { park });
  await r.slots.boot(1, 'minecraft');
  await r.slots.exclusive(1, () => r.slots.hibernate(1, { park: true }));
  assert.equal(await r.slots.parked('minecraft'), true);
  park.ms = 0;
  await r.slots.expireParked();
  assert.equal(r.launcher.active['1g'], false);
  assert.equal(await r.slots.parked('minecraft'), false);
  await r.slots.exclusive(1, () => r.slots.boot(1, 'minecraft'));
  assert.equal(r.launcher.started.at(-1).vm, 1);
  assert.equal(r.slots.slot(1).from, 'world');
});

test('switching away from Minecraft parks it (parking on); the tile expects the switch back to take a moment', async (t) => {
  const r = await rig(t, { park: { ms: 60_000 } });
  const busy = [];
  const actions = new CoreActions({ slots: r.slots, snaps: r.snaps, stage: { busy: (vm, label, ms) => { if (label) busy.push([label, ms]); } } });
  await actions.carryOut({ kind: 'spawn', vm: 1, os: 'minecraft' });
  await actions.carryOut({ kind: 'os', vm: 1, os: 'vista' });
  assert.equal(await r.slots.parked('minecraft'), true);
  const starts = r.launcher.started.length;
  await actions.carryOut({ kind: 'os', vm: 1, os: 'minecraft' });
  assert.deepEqual(busy.at(-1), ['Switching to Minecraft', 3000]);
  assert.equal(r.launcher.started.length, starts, 'resumed, not booted');
  assert.equal(r.slots.slot(1).from, 'parked');
  await actions.carryOut({ kind: 'os', vm: 1, os: 'vista' });
  await r.slots.expireParked({ all: true });
  await actions.carryOut({ kind: 'os', vm: 1, os: 'minecraft' });
  assert.deepEqual(busy.at(-1), ['Switching to Minecraft', 40000]);
});
