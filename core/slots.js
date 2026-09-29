import { join, dirname } from 'node:path';
import { readFile, writeFile, rm, mkdir, link, stat, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { hostPaths, makeDirs, bwrap, toolPath, runtimeRoot, gpuSandbox } from './sandbox.js';
import { qemuArgv, stateFingerprint, bootFiles } from './qemu.js';
import { VMCtl } from './vmctl.js';
import { GuestHelper } from './helper.js';
import { GameFeed } from './feed.js';

export const VMS = [1, 2, 3, 4];
const run = promisify(execFile);

export function sizeBytes(v) {
  if (typeof v === 'number') return v;
  const m = /^(\d+(?:\.\d+)?)([KMGT]?)$/i.exec(String(v ?? '').trim());
  if (!m) throw new Error(`not a size: ${v}`);
  return Math.round(Number(m[1]) * 1024 ** ' KMGT'.indexOf((m[2] || ' ').toUpperCase()));
}

export const machineKey = (os, unit) => (unit === 1 ? os : `${os}@vm${unit}`);
export const baseOf = (machine) => String(machine).split('@')[0];

export const BASE = { state: 'base.state', disk: 'base.state.qcow2', png: 'base.state.png', info: 'base.state.json' };
export const REBUILDING = '.rebuilding';
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
export const GPU_MARK = 'run.gpu.json';
export const PARK = 'park.json';
export const gpuKey = (unit) => `${unit}g`;
const SOCKETS = ['qmp.sock', 'vnc.sock', 'helper.sock', 'feed.sock'];
const centre = (p) => [Math.floor(p.size[0] / 2), Math.floor(p.size[1] / 2)];
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} took over ${ms / 1000} s`)), ms).unref?.())]);

class Slot {
  vm;
  unit;
  os = null;
  machine = null;
  vmctl = null;
  helper = null;
  feed = null;
  profile = null;
  handle = null;
  busy = false;
  held = 0;
  pending = 0;
  dangling = null;
  from = null;
  key = null;
  own = null;
  chain = Promise.resolve();
  waiters = [];

  constructor(vm) { this.vm = vm; this.unit = vm; }

  get ready() { return Boolean(this.vmctl) && !this.busy && !this.held; }
}

export class Slots {
  #slots = Object.fromEntries(VMS.map((vm) => [vm, new Slot(vm)]));
  #pathEnv = null;
  #qemu = null;

  constructor({ dataRoot, runRoot = runtimeRoot(), profiles, launcher, disk, makeVmctl, makeHelper, connect = 'socat - UNIX-CONNECT:{path}', pathEnv, onChange = () => {}, onSwap = () => {}, onLaunch = () => {}, onGuest = () => {}, log = () => {},
    clockRetryMs = [10_000, 10_000, 10_000, 15_000, 15_000, 30_000], qemuVersion, baseStates = true, stageRoot = null, states = null, gpu = gpuSandbox,
    helperUpMs = Array(60).fill(3000), gameUp = { everyMs: 500, stallMs: 100_000 }, parkMs = () => 0 }) {
    Object.assign(this, { dataRoot, runRoot, profiles, launcher, disk, connect, onChange, onSwap, onLaunch, onGuest, log, clockRetryMs, baseStates, stageRoot, states, gpu, helperUpMs, gameUp, parkMs });
    this.qemuVersion = qemuVersion ?? (async (PATH) => (await run('qemu-system-x86_64', ['--version'], { env: { PATH } })).stdout.split('\n')[0].trim());
    this.makeVmctl = makeVmctl ?? ((path, p, unit, at, dataDir) => new VMCtl(`vm${unit}`, path, p.size, p.pointer, { scale: p.mouseScale, bootCentred: p.bootCentred, warps: p.pointerWarps, at, dataDir, gl: Boolean(p.gpu) }));
    this.makeHelper = makeHelper ?? ((path, p) => new GuestHelper(path, { timeoutMs: p.helperTimeoutMs }));
    this.pathEnv = pathEnv ?? (() => toolPath('qemu-system-x86_64', 'socat'));
  }

  slot(vm) {
    const s = this.#slots[vm];
    if (!s) throw new Error(`no VM${vm}`);
    return s;
  }

  paths(vm, machine, isolatedLan = false) {
    return hostPaths(this.dataRoot, machine, this.slot(vm).unit, this.runRoot, { isolatedLan, stageRoot: this.stageRoot });
  }

  units() {
    return Object.fromEntries(VMS.map((vm) => [vm, this.#slots[vm].unit]));
  }

  placeUnits(units) {
    const want = VMS.map((vm) => Number(units?.[vm] ?? vm));
    if (new Set(want).size !== VMS.length || !want.every((u) => VMS.includes(u))) return;
    const byUnit = Object.fromEntries(Object.values(this.#slots).map((s) => [s.unit, s]));
    this.#slots = Object.fromEntries(VMS.map((vm, i) => [vm, byUnit[want[i]]]));
    for (const vm of VMS) this.#slots[vm].vm = vm;
  }

  async swap(a = 1, b = 2) {
    const [sa, sb] = [this.slot(a), this.slot(b)];
    this.#slots[a] = sb;
    this.#slots[b] = sa;
    sb.vm = a;
    sa.vm = b;
    await this.#save();
    this.onSwap();
    for (const s of [sb, sa]) this.#changed(s);
  }

  stageFile(vm, name) {
    const s = this.slot(vm);
    if (!this.stageRoot || !s.stage) return null;
    return { guest: `/run/stage/${name}`, host: join(this.stageRoot, `vm${s.unit}`, name), rel: `vm${s.unit}/${name}` };
  }

  async allowExtraMemory(s, bytes) {
    if (!s.profile || !this.launcher.setMemoryMax) return;
    await this.launcher.setMemoryMax(s.unit, sizeBytes(s.profile.memoryMax) + bytes);
  }

  dataDir(machine) {
    return join(this.dataRoot, machine);
  }

  slotOf(machine) {
    return VMS.find((vm) => this.#slots[vm].machine === machine) ?? null;
  }

  exclusive(vm, fn) {
    const s = this.slot(vm);
    s.pending++;
    const p = s.chain.then(fn, fn).finally(() => { s.pending--; });
    s.chain = p.catch(() => {});
    return p;
  }

  async holdInput(vm, fn) {
    const s = this.slot(vm);
    s.held++;
    try {
      return await fn();
    } finally {
      s.held--;
      if (s.ready) for (const w of s.waiters.splice(0)) w(s);
    }
  }

  whenReady(vm, timeoutMs = 60_000) {
    const s = this.slot(vm);
    if (s.ready) return Promise.resolve(s);
    return withTimeout(new Promise((resolve) => s.waiters.push(resolve)), timeoutMs, `waiting for VM${vm}`);
  }

  #changed(s) {
    if (s.ready) for (const w of s.waiters.splice(0)) w(s);
    this.onChange(s.vm, s.os);
  }

  async saved() {
    try {
      return JSON.parse(await readFile(join(this.dataRoot, 'slots.json'), 'utf8'));
    } catch {
      return { 1: 'vista' };
    }
  }

  async #save() {
    const moved = VMS.some((vm) => this.#slots[vm].unit !== vm);
    const now = { ...Object.fromEntries(VMS.map((vm) => [vm, this.#slots[vm].os])), ...(moved ? { units: this.units() } : {}) };
    await writeFile(join(this.dataRoot, 'slots.json'), `${JSON.stringify(now)}\n`);
  }

  async boot(vm, os, { fresh = false, incoming = null, pointer = null, world = null } = {}) {
    const s = this.slot(vm);
    if (s.vmctl) throw new Error(`VM${vm} is already running ${s.os}`);
    await this.check(vm, os);
    const p = this.profiles()[os];
    const machine = machineKey(os, s.unit);
    const twin = Object.values(this.#slots).some((o) => o !== s && o.os === os && o.vmctl != null);
    const isolatedLan = Boolean(p.lan) && !p.lanPerSlot && twin;
    s.busy = true;
    s.starting = os;
    try {
      const hp = this.paths(vm, machine, isolatedLan);
      await makeDirs(hp);
      if (machine !== os) await this.#prepareMachine(os, machine, hp);
      const plain = !fresh && !incoming && !world;
      const key = plain ? await this.#running(s, machine, p) : null;
      if (key != null) await this.#attach(s, os, machine, p, hp, key);
      else if (!plain || !p.gpu || !await this.#unpark(s, os, machine, p, hp)) await this.#start(s, os, machine, p, hp, { fresh, incoming, pointer, world });
    } finally {
      s.busy = false;
      s.starting = null;
    }
    await this.#save();
    this.#changed(s);
  }

  async check(vm, os) {
    if (!this.profiles()[os]) throw new Error(`no system called ${os}`);
    if (!await this.disk.exists(join(this.dataDir(os), 'base.qcow2'))) throw new Error(`no base image for ${os}`);
    const lock = await readFile(join(this.dataDir(os), REBUILDING), 'utf8').then(JSON.parse, () => null);
    if (lock && pidAlive(lock.pid)) throw new Error(`${this.profiles()[os].label ?? os} is being rebuilt; back in a few minutes`);
  }

  async #prepareMachine(os, machine, hp) {
    const src = this.dataDir(os);
    const dst = hp.data;
    const boots = bootFiles(this.profiles()[os] ?? {});
    for (const f of ['base.qcow2', BASE.state, BASE.disk, BASE.info, ...boots]) {
      const from = join(src, f), to = join(dst, f);
      if (!await this.disk.exists(from)) { await this.disk.remove(to); continue; }
      if (await this.disk.identity(to) !== await this.disk.identity(from)) {
        await this.disk.remove(to);
        await this.disk.clone(from, to);
      }
    }
  }

  async migrateVm2(os) {
    const src = this.dataDir(os);
    const dst = this.dataDir(machineKey(os, 2));
    const already = await this.disk.exists(join(dst, 'run.qcow2')) || (await this.disk.list(join(dst, 'state'))).length > 0;
    if (already) return false;
    const runImg = join(src, 'run.qcow2');
    const stateNames = await this.disk.list(join(src, 'state'));
    if (!await this.disk.exists(runImg) && stateNames.length === 0) return false;
    await mkdir(join(dst, 'state'), { recursive: true, mode: 0o700 });
    if (await this.disk.exists(runImg)) await this.disk.move(runImg, join(dst, 'run.qcow2'));
    for (const n of stateNames) await this.disk.move(join(src, 'state', n), join(dst, 'state', n));
    this.log(`VM2: moved ${os} into its own machine dir (${machineKey(os, 2)})`);
    return true;
  }

  async #start(s, os, machine, p, hp, { fresh, incoming, pointer, world = null }) {
    const runImg = join(hp.data, 'run.qcow2');
    const hib = join(hp.data, 'state', 'hib.mig');
    const hibInfo = join(hp.data, 'state', 'hib.json');
    await this.settleOverlays(machine);
    if (fresh) {
      await this.dropHibernation(machine);
      await this.disk.remove(runImg);
    }
    if (incoming || world) await this.dropHibernation(machine);
    let from = incoming ? 'state' : world ? 'world' : 'disk';
    let saved = pointer;
    let staged = null;
    if (!await this.disk.exists(runImg)) {
      await this.dropHibernation(machine);
      const base = !incoming && await this.#useBase(s, machine, p, runImg);
      if (base) [from, saved] = ['base', base.pointer];
      else await this.disk.overlay(runImg, 'base.qcow2');
      await this.markGpu(machine, !base && Boolean(p.gpu));
    } else if (!incoming && !world) {
      const info = await this.disk.readJson(hibInfo);
      if (await this.disk.exists(hib)) [from, saved] = ['hib', info?.pointer ?? null];
      else if (info?.ram) {
        staged = await this.#hibFromStore(machine, info.ram, hp);
        if (staged) [from, saved] = ['hib', info.pointer ?? null];
        else await this.dropHibernation(machine);
      } else if (info?.world) {
        [from, world] = ['world', info.world];
        await this.dropHibernation(machine);
      }
    }
    const resume = { state: incoming, hib: staged?.guest ?? '/vm/state/hib.mig', base: `/vm/${BASE.state}`, disk: null }[from];
    const cold = p.bootCentred ? centre(p) : null;
    const t0 = Date.now();
    const q = await this.variant(p, runImg, Boolean(resume));
    try {
      await this.#launch(s, os, machine, q, hp, resume, resume ? saved : cold);
    } catch (e) {
      if (from === 'hib') {
        if (staged) await this.disk.remove(staged.host);
        await this.dropHibernation(machine);
      } else if (from === 'base') {
        this.log(`VM${s.vm}: ${os}'s base state didn't load (${e.message}); booting cold`);
        await this.disk.remove(runImg);
        await this.disk.overlay(runImg, 'base.qcow2');
        await this.markGpu(machine, Boolean(p.gpu));
      } else throw e;
      from = 'disk';
      await this.#launch(s, os, machine, await this.variant(p, runImg, false), hp, null, cold);
    }
    if (from === 'hib') {
      if (staged) await this.disk.remove(staged.host);
      await this.dropHibernation(machine);
    }
    if (from === 'base') this.log(`VM${s.vm}: ${os} resumed its base state in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    if (s.profile?.gpu && !resume) await this.#waitGame(s, t0);
    if (from === 'world' && world?.copy && world.level) await this.#openWorld(s, world, t0);
    s.from = from;
  }

  async #waitGame(s, t0) {
    const { helper, vmctl } = s;
    if (typeof helper?.find !== 'function') return;
    for (let tries = 0; tries < 2; tries++) {
      const end = Date.now() + this.gameUp.stallMs;
      while (Date.now() < end) {
        if (s.vmctl !== vmctl) return;
        if (await helper.find('Singleplayer').catch(() => null) || await helper.mode?.().catch(() => null) === 'play') {
          if (tries) this.log(`VM${s.vm}: ${s.os} is up after its restart, ${((Date.now() - t0) / 1000).toFixed(0)} s after it started`);
          return;
        }
        await sleep(this.gameUp.everyMs, undefined, { ref: false });
      }
      if (!tries) {
        this.log(`VM${s.vm}: ${s.os} wasn't at its title screen ${this.gameUp.stallMs / 1000} s after it started; restarting it`);
        await vmctl.reset().catch((e) => this.log(`VM${s.vm}: ${s.os} didn't restart: ${e.message}`));
      }
    }
    this.log(`VM${s.vm}: ${s.os} still wasn't up after a restart`);
  }

  async variant(p, runImg, ram) {
    if (!p.gpu) return p;
    const made = await this.disk.readJson(join(dirname(runImg), GPU_MARK));
    return ram || !made?.gpu ? { ...p, gpu: false } : p;
  }

  async markGpu(machine, on) {
    const file = join(this.dataDir(machine), GPU_MARK);
    if (on) await this.disk.writeJson(file, { gpu: true });
    else await this.disk.remove(file);
  }

  async #openWorld(s, world, t0) {
    const { helper } = s;
    let up = false;
    for (const ms of [0, ...this.helperUpMs]) {
      if (ms) await sleep(ms, undefined, { ref: false });
      if (s.helper !== helper) return;
      if ((up = Boolean(await helper?.ping().catch(() => null)))) break;
    }
    if (up && s.profile?.lanPerSlot) await helper.lan(s.unit).catch(() => false);
    const r = up ? await helper.loadWorld(world.copy).catch(() => null) : null;
    if (r === 'ok') this.log(`VM${s.vm}: ${s.os} opened its world save in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    else this.log(`VM${s.vm}: ${s.os} didn't open its world save ${world.copy} (${!up ? 'its helper never answered' : r ?? 'no answer'}); it is at its title screen`);
  }

  async #useBase(s, machine, p, runImg) {
    if (!this.baseStates) return null;
    const base = await this.baseState(machine, p);
    if (base.why) {
      if (base.gpu) return null;
      this.log(`VM${s.vm}: ${baseOf(machine)} boots cold: ${base.why}; \`bin/vmstream base ${baseOf(machine)}\` makes ${base.stale ? 'a new one' : 'one'}`);
      return null;
    }
    try {
      await this.disk.clone(join(this.dataDir(machine), BASE.disk), runImg);
      await this.disk.rebase(runImg, 'base.qcow2');
    } catch (e) {
      await this.disk.remove(runImg);
      this.log(`VM${s.vm}: ${baseOf(machine)} boots cold: its base state's disk wasn't copied (${e.message})`);
      return null;
    }
    return base;
  }

  async version() {
    this.#pathEnv ??= await this.pathEnv();
    this.#qemu ??= await this.qemuVersion(this.#pathEnv);
    return this.#qemu;
  }

  async fingerprint(p) {
    return stateFingerprint(qemuArgv(p, 1, { connect: this.connect, incoming: true, keepOnShutdown: true }), await this.version());
  }

  async baseState(machine, p = this.profiles()[baseOf(machine)]) {
    if (p?.gpu) return { why: 'it draws on the GPU, whose state QEMU can\'t save', stale: false, gpu: true };
    const dir = this.dataDir(machine);
    const info = await this.disk.readJson(join(dir, BASE.info));
    if (!info) return { why: 'it has no base state', stale: false };
    for (const f of [BASE.state, BASE.disk, 'base.qcow2']) {
      if (!info.files?.[f] || await this.disk.identity(join(dir, f)) !== info.files[f]) {
        return { why: f === 'base.qcow2' ? 'base.qcow2 was rebuilt after its base state was made' : `its ${f} is missing or changed`, stale: true };
      }
    }
    let now;
    try {
      now = await this.fingerprint(p);
    } catch (e) {
      return { why: `QEMU's version isn't known (${e.message})`, stale: false };
    }
    if (info.fingerprint !== now) return { why: 'its QEMU or command line (config/guests.js) changed after its base state was made', stale: true };
    return { pointer: info.pointer ?? null, info };
  }

  async #launch(s, os, machine, p, hp, resume, at) {
    const own = p.gpu && this.parkMs() > 0 ? this.#ownDirs(hp, s.unit) : null;
    const dirs = own ?? hp;
    const key = own ? gpuKey(s.unit) : s.unit;
    if (own) {
      await makeDirs(own);
      await this.dropParked(machine);
      if (await this.launcher.isActive(key)) await this.#stopUnit(key);
    }
    for (const f of [...this.#sockets(hp), ...(own ? this.#sockets(own) : [])]) await rm(f, { force: true });
    await this.disk.remove(join(hp.run, 'pointer.json'));
    if (own) await this.#shareFifo(hp, own);
    this.#pathEnv ??= await this.pathEnv();
    const argv = bwrap(qemuArgv(p, s.unit, { connect: this.connect, incoming: Boolean(resume), keepOnShutdown: true }), dirs, this.#pathEnv, p.gpu ? this.gpu() : null);
    const staged = join(hp.run, 'stage.json');
    if (hp.stage || p.gpu) await this.disk.writeJson(staged, { stage: Boolean(hp.stage), ...(p.gpu ? { gpu: true } : {}) });
    else await this.disk.remove(staged);
    this.onLaunch(s.unit, p);
    const handle = await this.launcher.start({ vm: key, os, profile: p, argv });
    const vmctl = this.makeVmctl(join(dirs.run, 'qmp.sock'), p, key, at ?? null, hp.data, s);
    try {
      await vmctl.connect(15_000);
      if (resume) await vmctl.resumeFrom(resume);
      if (own) await this.#linkIn(own, hp);
    } catch (e) {
      vmctl.close();
      await handle.kill();
      await handle.exited;
      throw e;
    }
    Object.assign(s, { os, machine, profile: p, vmctl, handle, helper: this.#helper(p, dirs, s.vm), feed: this.#feed(p, dirs), stage: Boolean(hp.stage), key, own });
    this.#watch(s, vmctl);
    this.#syncClock(s, !resume);
    this.#joinLan(s, !resume);
  }

  #joinLan(s, cold) {
    const { helper, vmctl } = s;
    if (!s.profile?.lanPerSlot || typeof helper?.lan !== 'function') return;
    const still = () => s.vmctl === vmctl && s.helper === helper;
    (async () => {
      for (const ms of [0, ...this.clockRetryMs]) {
        if (ms) await sleep(ms, undefined, { ref: false });
        if (!still()) return;
        if (await helper.lan(s.unit).catch(() => false)) return;
        if (!cold && !ms) continue;
      }
      if (still()) this.log(`VM${s.vm}: ${s.os} didn't take its LAN place`);
    })();
  }

  #syncClock(s, cold) {
    const { helper, vmctl } = s;
    if (typeof helper?.setTime !== 'function' || s.profile?.setsClock === false) return;
    const still = () => s.vmctl === vmctl && s.helper === helper;
    if (!cold) {
      this.#setClock(s, helper);
      return;
    }
    (async () => {
      for (const ms of this.clockRetryMs) {
        await sleep(ms, undefined, { ref: false });
        if (!still()) return;
        if (await helper.ping().catch(() => null)) return this.#setClock(s, helper);
      }
      if (still()) this.#clockWarn(s, 'its guest helper didn\'t answer after it started');
    })();
  }

  #setClock(s, helper) {
    const os = s.os;
    helper.setTime().then((ok) => { if (!ok && s.helper === helper) this.#clockWarn(s, 'it didn\'t take the time', os); }, () => {});
  }

  #clockWarn(s, why, os = s.os) {
    if (s.clockWarned === os) return;
    s.clockWarned = os;
    this.log(`VM${s.vm}: ${os}'s clock isn't set: ${why}`);
  }

  syncClocks() {
    for (const s of Object.values(this.#slots)) {
      if (s.ready && typeof s.helper?.setTime === 'function' && s.profile?.setsClock !== false) this.#setClock(s, s.helper);
    }
  }

  #letGo = new WeakSet();
  #gone = new WeakSet();

  #watch(s, vmctl) {
    const qmp = vmctl.qmp;
    if (typeof qmp?.on !== 'function') return;
    const mine = () => s.vmctl === vmctl && !s.busy && !this.#letGo.has(vmctl);
    qmp.on('event', (e) => { if (e.event === 'SHUTDOWN' && e.data?.guest && mine()) this.#again(s, vmctl, 'off'); });
    qmp.on('close', () => { this.#gone.add(vmctl); if (mine()) this.#again(s, vmctl, 'gone'); });
  }

  #again(s, vmctl, what) {
    const os = s.os;
    this.exclusive(s.vm, async () => {
      if (s.vmctl !== vmctl) return;
      this.onGuest(s.vm, what, os);
      if (what === 'off') {
        await vmctl.cmd('system_reset');
        await vmctl.cmd('cont');
        this.#syncClock(s, true);
        return;
      }
      this.#letGo.add(vmctl);
      vmctl.close();
      s.helper?.close();
      s.feed?.close();
      await s.handle?.kill().catch(() => {});
      this.#clear(s);
      this.onChange(s.vm, null);
      await this.boot(s.vm, os);
    }).catch((e) => this.onGuest(s.vm, 'failed', os, e));
  }

  #helper(p, hp, vm) {
    return p.helper ? this.makeHelper(join(hp.run, 'helper.sock'), p, vm) : null;
  }

  #feed(p, hp) {
    return p.feed && p.gpu ? new GameFeed(join(hp.run, 'feed.sock')) : null;
  }

  async #running(s, machine, p) {
    if (await this.launcher.isActive(s.unit)) return s.unit;
    const key = gpuKey(s.unit);
    if (p.gpu && await this.launcher.isActive(key) && !await this.disk.readJson(this.#parkFile(machine))) return key;
    return null;
  }

  async #attach(s, os, machine, p, hp, key = s.unit) {
    const own = key === s.unit ? null : this.#ownDirs(hp, s.unit);
    const dirs = own ?? hp;
    const kept = await this.disk.readJson(join(hp.run, 'pointer.json'));
    const vmctl = this.makeVmctl(join(dirs.run, 'qmp.sock'), p, key, kept?.os === os ? kept.pos ?? null : null, hp.data, s);
    await vmctl.connect(5_000);
    const name = (await vmctl.cmd('query-name')).name ?? '';
    if (!name.endsWith(`-${os}`)) {
      vmctl.close();
      throw new Error(`VM${s.vm} is running something else (${name})`);
    }
    const launched = await this.disk.readJson(join(hp.run, 'stage.json'));
    const staged = Boolean(hp.stage) && Boolean(launched?.stage);
    if (p.gpu && !launched?.gpu) p = { ...p, gpu: false };
    if (own) await this.#linkIn(own, hp);
    Object.assign(s, { os, machine, profile: p, vmctl, handle: this.launcher.handle(key), helper: this.#helper(p, dirs, s.vm), feed: this.#feed(p, dirs), stage: staged, key, own });
    this.#watch(s, vmctl);
    this.#syncClock(s, false);
    const [top] = await vmctl.chain();
    if (top?.startsWith('/vm/state/ov-')) {
      const file = join(hp.data, top.slice('/vm/'.length));
      const nodes = await vmctl.cmd('query-named-block-nodes', { flat: true });
      const node = (f) => nodes.find((n) => n.drv === 'qcow2' && n.file === f)?.['node-name'];
      const ovNode = (await vmctl.cmd('query-block')).find((b) => b.inserted)?.inserted['node-name'];
      s.dangling = { file, node: ovNode, base: node('/vm/run.qcow2') };
    }
  }

  async settleOverlays(machine) {
    if (this.slotOf(machine)) return;
    const state = join(this.dataDir(machine), 'state');
    for (const f of (await this.disk.list(state)).filter((n) => /^ov-\d+\.qcow2$/.test(n)).sort()) {
      try {
        await this.disk.commit(join(state, f));
      } catch (e) {
        if (/"write" lock/.test(e.message)) { this.log(`${machine}: ${f} is open in its running guest; left for the takeover`); return; }
        throw e;
      }
      await this.disk.remove(join(state, f));
    }
  }

  async quit(vm) {
    const s = this.slot(vm);
    if (!s.vmctl) return null;
    const os = s.os;
    s.busy = true;
    this.#letGo.add(s.vmctl);
    try {
      await s.vmctl.quit().catch(() => {});
      s.vmctl.close();
      s.helper?.close();
      s.feed?.close();
      try {
        await withTimeout(s.handle.exited, 15_000, `VM${vm} quitting`);
      } catch {
        await s.handle.kill();
        await s.handle.exited;
      }
      if (s.dangling) {
        await this.disk.commit(s.dangling.file);
        await this.disk.remove(s.dangling.file);
      }
    } finally {
      this.#clear(s);
    }
    this.onChange(vm, null);
    return os;
  }

  async savePointers() {
    for (const s of Object.values(this.#slots)) {
      if (!s.vmctl || !s.os) continue;
      const pos = s.vmctl.pointerState?.().pos ?? null;
      const key = `${s.os} ${pos}`;
      if (s.pointerSaved === key) continue;
      await this.disk.writeJson(join(this.paths(s.vm, s.machine).run, 'pointer.json'), { os: s.os, pos });
      s.pointerSaved = key;
    }
  }

  async detach(vm) {
    const s = this.slot(vm);
    if (s.vmctl) {
      s.pointerSaved = null;
      await this.savePointers().catch(() => {});
      this.#letGo.add(s.vmctl);
    }
    s.vmctl?.close();
    s.helper?.close();
    s.feed?.close();
    this.#clear(s);
  }

  async close(vm) {
    const os = await this.hibernate(vm, { park: true });
    await this.#save();
    return os;
  }

  async hibernate(vm, { park = false } = {}) {
    const s = this.slot(vm);
    if (!s.vmctl) return null;
    if (s.profile?.gpu) return park && s.own && this.parkMs() > 0 ? this.#park(s) : this.#hibernateWorld(s);
    s.busy = true;
    const machine = s.machine;
    const at = Date.now();
    const ram = this.states && s.stage && await this.states.ping() ? { id: `hib-${at}`, file: this.stageFile(vm, `hib-${at}.mig`) } : null;
    try {
      if (ram) await this.allowExtraMemory(s, (s.profile?.memoryMb ?? 4096) * 1024 ** 2 + 256 * 1024 ** 2);
      await s.vmctl.hibernate(ram ? ram.file.guest : '/vm/state/hib.mig');
    } catch (e) {
      if (ram) {
        await this.disk.remove(ram.file.host);
        await this.allowExtraMemory(s, 0).catch(() => {});
      }
      s.busy = false;
      this.#changed(s);
      if (this.#gone.has(s.vmctl)) this.#again(s, s.vmctl, 'gone');
      throw e;
    }
    const pointer = s.vmctl.pointerState?.().pos ?? null;
    const stateDir = join(this.dataDir(machine), 'state');
    let key = null;
    if (ram) {
      try {
        await this.states.put(`${machine}/${ram.id}`, ram.file.rel);
        key = ram.id;
      } catch (e) {
        this.log(`VM${vm}: the state store didn't keep ${machine}'s hibernation (${e.message}); on disk instead`);
        await this.disk.copyOut(ram.file.host, join(stateDir, 'hib.mig'));
      } finally {
        await this.disk.remove(ram.file.host);
      }
    }
    await this.disk.writeJson(join(stateDir, 'hib.json'), { pointer, ...(key ? { ram: key } : {}) }).catch(() => {});
    return this.quit(vm);
  }

  async #hibernateWorld(s) {
    s.busy = true;
    await this.#saveWorldAway(s);
    return this.quit(s.vm);
  }

  async #saveWorldAway(s) {
    const copy = `hib-${Date.now()}`;
    const up = (await s.helper?.mode?.().catch(() => null)) != null;
    const saved = up ? await s.helper.saveWorld(copy).catch(() => null) : null;
    if (!saved) this.log(`VM${s.vm}: ${s.os} didn't save its world as it closed; it opens at its title screen`);
    const stateDir = join(this.dataDir(s.machine), 'state');
    await this.disk.writeJson(join(stateDir, 'hib.json'), { world: { copy: saved?.level ? copy : null, level: saved?.level ?? null } }).catch(() => {});
  }

  async dropHibernation(machine) {
    await this.dropParked(machine);
    const stateDir = join(this.dataDir(machine), 'state');
    const info = await this.disk.readJson(join(stateDir, 'hib.json'));
    await this.disk.remove(join(stateDir, 'hib.mig'), join(stateDir, 'hib.json'));
    if (info?.ram && this.states) await this.states.drop(`${machine}/${info.ram}`).catch(() => {});
  }

  #parkTimers = new Map();

  #clear(s) {
    Object.assign(s, { os: null, machine: null, vmctl: null, helper: null, feed: null, profile: null, handle: null, dangling: null, busy: false, key: null, own: null });
  }

  #parkFile(machine) {
    return join(this.dataDir(machine), 'state', PARK);
  }

  #ownDirs(hp, unit) {
    return { ...hp, run: join(this.runRoot, `vm${gpuKey(unit)}`), lanSelf: join(this.runRoot, 'lan', `vm${gpuKey(unit)}`) };
  }

  #sockets(dirs) {
    return [...SOCKETS.map((n) => join(dirs.run, n)), join(dirs.lanSelf, 'lan.sock')];
  }

  async #linkIn(own, hp) {
    const to = this.#sockets(hp);
    for (const [i, from] of this.#sockets(own).entries()) {
      await rm(to[i], { force: true });
      await link(from, to[i]).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    }
  }

  async #linkOut(own, hp) {
    const to = this.#sockets(hp);
    for (const [i, from] of this.#sockets(own).entries()) {
      const [a, b] = await Promise.all([stat(from).catch(() => null), stat(to[i]).catch(() => null)]);
      if (a && b && a.ino === b.ino && a.dev === b.dev) await rm(to[i], { force: true });
    }
  }

  async #shareFifo(hp, own) {
    const mine = join(own.run, 'audio.fifo');
    await rm(mine, { force: true });
    await link(join(hp.run, 'audio.fifo'), mine).catch((e) => { if (e.code !== 'ENOENT') throw e; });
  }

  async #stopUnit(key) {
    const h = this.launcher.handle(key);
    await h.kill();
    await withTimeout(h.exited, 20_000, `stopping ${key}`).catch((e) => this.log(e.message));
  }

  #vmOfKey(key) {
    return VMS.find((v) => this.#slots[v].unit === parseInt(key, 10)) ?? 1;
  }

  async #park(s) {
    const { vm, os, machine, own, key } = s;
    s.busy = true;
    await this.#saveWorldAway(s);
    const pointer = s.vmctl.pointerState?.().pos ?? null;
    try {
      await s.vmctl.stop();
    } catch (e) {
      this.log(`VM${vm}: ${os} didn't pause to park (${e.message}); it quits`);
      return this.quit(vm);
    }
    const at = Date.now();
    await this.disk.writeJson(this.#parkFile(machine), { key, at, pointer });
    this.#letGo.add(s.vmctl);
    s.vmctl.close();
    s.helper?.close();
    s.feed?.close();
    await this.#linkOut(own, this.paths(vm, machine));
    this.#clear(s);
    this.onChange(vm, null);
    const ms = this.parkMs();
    const t = setTimeout(() => {
      this.exclusive(this.#vmOfKey(key), async () => {
        if ((await this.disk.readJson(this.#parkFile(machine)))?.at === at) await this.dropParked(machine);
      }).catch((e) => this.log(`${machine}: its parking didn't end: ${e.message}`));
    }, ms);
    t.unref?.();
    this.#parkTimers.set(machine, t);
    this.log(`VM${vm}: ${os} parked`);
    return os;
  }

  async #unpark(s, os, machine, p, hp) {
    const parked = await this.disk.readJson(this.#parkFile(machine));
    if (!parked) return false;
    const key = gpuKey(s.unit);
    const ms = this.parkMs();
    const late = ms > 0 && Date.now() - parked.at > ms;
    if (late || parked.key !== key || !await this.launcher.isActive(key)) {
      await this.dropParked(machine);
      return false;
    }
    const own = this.#ownDirs(hp, s.unit);
    const t0 = Date.now();
    let vmctl = null;
    try {
      vmctl = this.makeVmctl(join(own.run, 'qmp.sock'), p, key, parked.pointer ?? null, hp.data, s);
      await vmctl.connect(5_000);
      const name = (await vmctl.cmd('query-name')).name ?? '';
      if (!name.endsWith(`-${os}`)) throw new Error(`it runs ${name}`);
      await this.#linkIn(own, hp);
      await this.disk.writeJson(join(hp.run, 'stage.json'), { stage: Boolean(hp.stage), gpu: true });
      this.onLaunch(s.unit, p);
      await vmctl.cont();
    } catch (e) {
      vmctl?.close();
      this.log(`VM${s.vm}: ${os} didn't come back from parking (${e.message}); booting it cold`);
      await this.dropParked(machine);
      return false;
    }
    clearTimeout(this.#parkTimers.get(machine));
    this.#parkTimers.delete(machine);
    await this.disk.remove(this.#parkFile(machine));
    Object.assign(s, { os, machine, profile: p, vmctl, handle: this.launcher.handle(key), helper: this.#helper(p, own, s.vm), feed: this.#feed(p, own), stage: Boolean(hp.stage), key, own, from: 'parked' });
    this.#watch(s, vmctl);
    this.#syncClock(s, false);
    this.#joinLan(s, false);
    const hib = join(hp.data, 'state', 'hib.json');
    const copy = (await this.disk.readJson(hib))?.world?.copy;
    await this.disk.remove(hib);
    if (copy) s.helper?.dropWorld?.(copy).catch(() => {});
    this.log(`VM${s.vm}: ${os} back from parking in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    return true;
  }

  async parked(machine) {
    return Boolean(await this.disk.readJson(this.#parkFile(machine)));
  }

  async dropParked(machine) {
    const file = this.#parkFile(machine);
    const parked = await this.disk.readJson(file);
    if (!parked) return false;
    clearTimeout(this.#parkTimers.get(machine));
    this.#parkTimers.delete(machine);
    if (parked.key != null && !this.slotOf(machine) && await this.launcher.isActive(parked.key)) await this.#stopUnit(parked.key);
    await this.disk.remove(file);
    return true;
  }

  async expireParked({ all = false } = {}) {
    for (const machine of await readdir(this.dataRoot).catch(() => [])) {
      const parked = await this.disk.readJson(this.#parkFile(machine)).catch(() => null);
      if (!parked) continue;
      const ms = this.parkMs();
      if (!all && ms > 0 && Date.now() - parked.at <= ms) continue;
      await this.exclusive(this.#vmOfKey(parked.key), () => this.dropParked(machine)).catch((e) => this.log(`${machine}: ${e.message}`));
    }
  }

  async hibernationKey(machine) {
    const info = await this.disk.readJson(join(this.dataDir(machine), 'state', 'hib.json'));
    return info?.ram ? `${machine}/${info.ram}` : null;
  }

  async #hibFromStore(machine, id, hp) {
    const name = `${id}.mig`;
    const unit = hp.stage ? hp.stage.split('/').at(-1) : null;
    if (!this.states || !hp.stage) {
      this.log(`${machine}: its hibernation is in the state store, which this core doesn't use; booting its disk cold`);
      return null;
    }
    try {
      await this.states.get(`${machine}/${id}`, `${unit}/${name}`);
      return { guest: `/run/stage/${name}`, host: join(hp.stage, name) };
    } catch (e) {
      this.log(`${machine}: its hibernation isn't in the state store (${e.message}); booting its disk cold`);
      await this.disk.remove(join(hp.stage, name));
      return null;
    }
  }
}
