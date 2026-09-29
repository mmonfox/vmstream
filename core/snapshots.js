import { join } from 'node:path';
import { BASE, baseOf, VMS } from './slots.js';

const MIN = 60_000;
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const STAGE_MARGIN = 256 * MiB;
const ID = /^(?:(r)|u([12])|(s)|(h)|b-([a-z0-9_]+))-(\d+)$/;

export function parseId(id) {
  const m = ID.exec(id);
  if (!m) return null;
  const at = Number(m[6]);
  if (m[1]) return { id, kind: 'rolling', at };
  if (m[2]) return { id, kind: 'undo', vm: Number(m[2]), at };
  if (m[3]) return { id, kind: 'system', at };
  if (m[4]) return { id, kind: 'hib', at };
  return { id, kind: 'bookmark', name: m[5], at };
}

const idFor = (kind, at, { vm, name } = {}) =>
  ({ rolling: `r-${at}`, undo: `u${vm}-${at}`, system: `s-${at}`, hib: `h-${at}`, bookmark: `b-${name}-${at}` })[kind];

export class Snapshots {
  #recs = new Map();
  #last = 0;
  #bases = new Map();

  constructor({ slots, disk, limits, stage = {}, now = Date.now, onForget = () => {}, onSystemPoint = () => {}, onForgetPoint = () => {}, log = () => {}, states = null, ramCapGiB = 16 }) {
    Object.assign(this, { slots, disk, limits, stage, now, onForget, onSystemPoint, onForgetPoint, log, states, ramCapGiB });
    this.paused = false;
  }

  files(rec) {
    const st = join(this.slots.dataDir(rec.os), 'state');
    return { mig: join(st, `${rec.id}.mig`), qcow2: join(st, `${rec.id}.qcow2`), png: join(st, `${rec.id}.png`), json: join(st, `${rec.id}.json`) };
  }

  all() {
    return [...this.#recs.values()];
  }

  static key(rec) { return `${rec.os}/${rec.id}`; }

  async #stageFor(vm, kind, id) {
    if (!this.states) return null;
    const file = this.slots.stageFile(vm, `${id}.mig`);
    if (!file) return null;
    if (!await this.states.ping()) return null;
    return file;
  }

  #stageBytes(s) {
    return (s.profile?.memoryMb ?? 4096) * MiB + STAGE_MARGIN;
  }

  async #keep(s, rec, file, { lower = true } = {}) {
    try {
      await this.states.put(Snapshots.key(rec), file.rel, { durable: rec.kind === 'bookmark' });
      rec.ram = true;
    } catch (e) {
      this.log(`VM${s.vm}: the state store didn't keep ${rec.id} (${e.message}); on disk instead`);
      try {
        await this.disk.copyOut(file.host, this.files(rec).mig);
      } catch (e2) {
        this.log(`VM${s.vm}: ${rec.id} is lost: ${e2.message}`);
        throw e2;
      }
      rec.ram = false;
    } finally {
      await this.disk.remove(file.host);
      if (lower) await this.slots.allowExtraMemory(s, 0).catch((e) => this.log(`VM${s.vm}: memory limit not lowered: ${e.message}`));
    }
  }

  rolling(os) {
    return this.all().filter((r) => r.kind === 'rolling' && r.os === os).sort((a, b) => b.at - a.at);
  }

  findRolling(os, at) {
    return this.all().find((r) => r.kind === 'rolling' && r.os === os && r.at === at) ?? null;
  }

  undo(vm) {
    const unit = this.slots.slot(vm).unit;
    return this.all().filter((r) => r.kind === 'undo' && r.vm === unit).sort((a, b) => b.at - a.at)[0] ?? null;
  }

  #newest(kind, os) {
    return this.all().filter((r) => r.kind === kind && r.os === os).sort((a, b) => b.at - a.at)[0] ?? null;
  }

  systemPoint(os) {
    return this.#newest('system', os);
  }

  hibPoint(os) {
    return this.#newest('hib', os);
  }

  point(os, at) {
    const mine = this.all().filter((r) => (r.kind === 'system' || r.kind === 'hib') && r.os === os).sort((a, b) => b.at - a.at);
    return mine.find((r) => r.at === at) ?? mine[0] ?? null;
  }

  bookmark(name, os) {
    return this.all().find((r) => r.kind === 'bookmark' && r.name === name && r.os === os) ?? null;
  }

  bookmarks(os = null) {
    return this.all().filter((r) => r.kind === 'bookmark' && (!os || r.os === os)).sort((a, b) => a.at - b.at);
  }

  #add(rec) {
    this.#recs.set(`${rec.os}/${rec.id}`, rec);
    return rec;
  }

  async #bytes(rec) {
    const f = this.files(rec);
    return (await this.disk.size(f.mig)) + (await this.disk.size(f.qcow2)) + (await this.disk.size(f.png));
  }

  async scan(systems) {
    let inStore = null;
    if (this.states) {
      try { inStore = new Set((await this.states.list()).states.map((x) => x.key)); } catch { inStore = null; }
      for (const vm of VMS) {
        const dir = this.slots.stageRoot ? join(this.slots.stageRoot, `vm${vm}`) : null;
        if (dir) for (const n of await this.disk.list(dir)) await this.disk.remove(join(dir, n));
      }
    }
    for (const os of systems) {
      const st = join(this.slots.dataDir(os), 'state');
      const names = await this.disk.list(st);
      for (const n of names.filter((x) => x.endsWith('.part'))) await this.disk.remove(join(st, n));
      await this.slots.settleOverlays(os);
      const groups = new Map();
      for (const n of names) {
        const m = /^(.+)\.(mig|qcow2|png|json)$/.exec(n);
        if (!m || n === 'hib.mig' || n === 'hib.json' || n.startsWith('ov-')) continue;
        if (!groups.has(m[1])) groups.set(m[1], new Set());
        groups.get(m[1]).add(m[2]);
      }
      for (const [id, exts] of groups) {
        const parsed = parseId(id);
        const rec = parsed && { ...parsed, os };
        const info = exts.has('json') ? await this.disk.readJson(join(st, `${id}.json`)) : null;
        const world = rec && !exts.has('mig') && info?.world ? info.world : null;
        const ram = Boolean(rec) && !world && !exts.has('mig') && this.states != null && (inStore ? inStore.has(Snapshots.key(rec)) : true);
        if (rec && exts.has('qcow2') && (exts.has('mig') || ram || world)) {
          if (ram) rec.ram = true;
          if (world) rec.world = world;
          rec.pointer = info?.pointer ?? null;
          rec.bytes = await this.#bytes(rec);
          this.#add(rec);
        } else {
          for (const e of exts) await this.disk.remove(join(st, `${id}.${e}`));
        }
      }
    }
    for (const vm of VMS) {
      const keep = this.undo(vm);
      const unit = this.slots.slot(vm).unit;
      for (const r of this.all().filter((x) => x.kind === 'undo' && x.vm === unit && x !== keep)) await this.remove(r);
    }
    for (const os of systems) {
      for (const kind of ['system', 'hib']) {
        const keep = this.#newest(kind, os);
        for (const r of this.all().filter((x) => x.kind === kind && x.os === os && x !== keep)) await this.remove(r);
      }
    }
    if (inStore) {
      const mine = new Set(systems);
      const known = new Set(this.all().filter((r) => r.ram).map((r) => Snapshots.key(r)));
      for (const os of systems) { const k = await this.slots.hibernationKey(os); if (k) known.add(k); }
      for (const k of inStore) if (mine.has(k.split('/')[0]) && !known.has(k)) await this.states.drop(k).catch(() => {});
    }
  }

  async scanBases(systems) {
    let changed = false;
    for (const os of systems) {
      const dir = this.slots.dataDir(os);
      const created = (await this.disk.readJson(join(dir, BASE.info)))?.created ?? null;
      if ((this.#bases.get(os)?.created ?? null) === created) continue;
      this.#bases.set(os, { created, png: created ? await this.disk.read(join(dir, BASE.png)) : null });
      changed = true;
    }
    if (changed) for (const vm of VMS) this.publish(vm);
    return changed;
  }

  #stamp() {
    this.#last = Math.max(this.now(), this.#last + 1);
    return this.#last;
  }

  async capture(vm, kind, name = null, { live = true } = {}) {
    const s = this.slots.slot(vm);
    if (!s.vmctl) throw new Error(`VM${vm} isn't running`);
    if (s.dangling) await this.#mergeDown(s);
    const os = s.machine;
    const at = this.#stamp();
    const id = idFor(kind, at, { vm: s.unit, name });
    const rec = { id, kind, os, at, ...(kind === 'undo' ? { vm: s.unit } : {}), ...(kind === 'bookmark' ? { name } : {}) };
    if (s.profile?.gpu) return this.#captureWorld(s, rec);
    const staged = await this.#stageFor(vm, kind, id);
    if (!live) return this.#captureStopped(s, rec, staged);
    const f = this.files(rec);
    const dir = this.slots.dataDir(os);
    const ov = { file: join(dir, 'state', `ov-${at}.qcow2`), node: `ov${at}` };

    const root = (await s.vmctl.cmd('query-block')).find((b) => b.inserted)?.inserted['node-name'];
    await this.disk.overlay(ov.file, '../run.qcow2');
    if (staged) await this.slots.allowExtraMemory(s, this.#stageBytes(s));
    try {
      await s.vmctl.snapshot(staged ? staged.guest : `/vm/state/${id}.mig`, `/vm/state/ov-${at}.qcow2`, ov.node);
    } catch (e) {
      if (staged) {
        await this.disk.remove(staged.host);
        await this.slots.allowExtraMemory(s, 0).catch(() => {});
      }
      const [top] = await s.vmctl.chain().catch(() => []);
      if (top === `/vm/state/ov-${at}.qcow2`) s.dangling = { ...ov, base: root };
      else {
        await s.vmctl.cmd('blockdev-del', { 'node-name': ov.node }).catch(() => {});
        await this.disk.remove(ov.file);
      }
      await this.disk.remove(f.mig);
      throw e;
    }
    s.dangling = { ...ov, base: root };
    rec.pointer = s.vmctl.pointerState?.().pos ?? null;
    try {
      await this.disk.clone(join(dir, 'run.qcow2'), f.qcow2);
      await this.#reroot(f.qcow2, 'state');
      await this.disk.writeJson(f.json, { pointer: rec.pointer });
    } catch (e) {
      await this.disk.remove(f.mig, f.qcow2, f.json, staged?.host);
      if (staged) await this.slots.allowExtraMemory(s, 0).catch(() => {});
      await this.#mergeDown(s).catch((e2) => this.log(`VM${vm}: overlay not merged: ${e2.message}`));
      throw e;
    }
    await this.#mergeDown(s).catch((e) => this.log(`VM${vm}: overlay not merged yet: ${e.message}`));
    if (staged) {
      try {
        await this.#keep(s, rec, staged);
      } catch (e) {
        await this.disk.remove(f.qcow2, f.json);
        throw e;
      }
    }
    await s.vmctl.screendump(`/vm/state/${id}.png`).catch(() => {});
    rec.bytes = await this.#bytes(rec);
    this.#add(rec);
    return rec;
  }

  async #captureStopped(s, rec, staged = null) {
    const f = this.files(rec);
    const dir = this.slots.dataDir(rec.os);
    try {
      if (staged) await this.slots.allowExtraMemory(s, this.#stageBytes(s));
      await s.vmctl.hibernate(staged ? staged.guest : `/vm/state/${rec.id}.mig`);
      rec.pointer = s.vmctl.pointerState?.().pos ?? null;
      await this.disk.clone(join(dir, 'run.qcow2'), f.qcow2);
      await this.#reroot(f.qcow2, 'state');
      await this.disk.writeJson(f.json, { pointer: rec.pointer });
    } catch (e) {
      await this.disk.remove(f.mig, f.qcow2, f.json, staged?.host);
      if (staged) await this.slots.allowExtraMemory(s, 0).catch(() => {});
      await s.vmctl.cont().catch(() => {});
      throw e;
    }
    await s.vmctl.screendump(`/vm/state/${rec.id}.png`).catch(() => {});
    if (staged) {
      rec.pending = this.#keep(s, rec, staged, { lower: false })
        .catch(async () => { this.#recs.delete(`${rec.os}/${rec.id}`); await this.disk.remove(f.qcow2, f.json, f.png); })
        .finally(() => { delete rec.pending; });
    }
    rec.bytes = await this.#bytes(rec);
    this.#add(rec);
    return rec;
  }

  async #captureWorld(s, rec) {
    const f = this.files(rec);
    const t0 = this.now();
    const up = (await s.helper?.mode?.().catch(() => null)) != null;
    const saved = up ? await s.helper.saveWorld(rec.id).catch(() => null) : null;
    if (!saved) {
      const why = up ? 'didn\'t save its world' : 'isn\'t up yet';
      if (rec.kind !== 'undo' && rec.kind !== 'system') throw new Error(`${baseOf(rec.os)} ${why}`);
      this.log(`VM${s.vm}: ${baseOf(rec.os)} ${why}; its undo point is its disk as it is, at its title screen`);
    }
    rec.world = { copy: saved?.level ? rec.id : null, level: saved?.level ?? null };
    rec.pointer = s.vmctl.pointerState?.().pos ?? null;
    try {
      await s.vmctl.stop();
      try {
        await this.disk.clone(join(this.slots.dataDir(rec.os), 'run.qcow2'), f.qcow2);
      } finally {
        await s.vmctl.cont();
      }
      await this.#reroot(f.qcow2, 'state');
      await this.disk.writeJson(f.json, { pointer: rec.pointer, world: rec.world });
    } catch (e) {
      await this.disk.remove(f.qcow2, f.json);
      s.helper?.dropWorld(rec.id).catch(() => {});
      throw e;
    }
    const saveMs = this.now() - t0;
    await s.vmctl.screendump(`/vm/state/${rec.id}.png`).catch(() => {});
    rec.bytes = await this.#bytes(rec);
    if (saveMs > 1500) this.log(`VM${s.vm}: ${baseOf(rec.os)}'s world save ${rec.id} took ${(saveMs / 1000).toFixed(1)} s`);
    return this.#add(rec);
  }

  async #mergeDown(s) {
    const { file, node, base } = s.dangling;
    await s.vmctl.commitDown(node, base);
    await this.disk.remove(file);
    s.dangling = null;
  }

  async #place(rec) {
    const dir = this.slots.dataDir(rec.os);
    const runImg = join(dir, 'run.qcow2');
    await this.slots.dropHibernation(rec.os);
    await this.disk.remove(runImg);
    await this.disk.clone(this.files(rec).qcow2, runImg);
    await this.#reroot(runImg, 'dir');
    await this.slots.markGpu(rec.os, Boolean(rec.world));
  }

  async #reroot(file, into) {
    const was = (await this.disk.backing?.(file)) ?? 'base.qcow2';
    const name = was.replace(/^\.\.\//, '');
    await this.disk.rebase(file, into === 'state' ? `../${name}` : name);
  }

  async restore(vm, rec) {
    const s = this.slots.slot(vm);
    const cur = s.machine;
    if (!cur) throw new Error(`VM${vm} isn't running`);
    const elsewhere = this.slots.slotOf(rec.os);
    if (elsewhere && elsewhere !== vm) throw new Error(`${rec.os} is running in VM${elsewhere}`);
    const prevUndo = this.undo(vm);
    rec.busy = true;
    const load = !rec.world && (rec.ram || rec.pending) ? this.#loadFile(vm, rec) : null;
    try {
      const undo = await this.capture(vm, 'undo', null, { live: rec.os !== cur });
      if (rec.world && rec.os === cur && s.profile?.gpu && await this.#openHere(s, rec)) {
        if (prevUndo && prevUndo !== undo) await this.remove(prevUndo);
        this.publish(vm);
        return;
      }
      if (rec.os !== cur) await this.slots.hibernate(vm);
      else await this.slots.quit(vm);
      try {
        if (rec.kind === 'bookmark') await this.#keepHibernation(rec.os);
        await this.#place(rec);
        await this.#bootRec(vm, rec, load);
      } catch (e) {
        await this.#recover(vm, undo, cur);
        throw e;
      }
      if (prevUndo && prevUndo !== undo) await this.remove(prevUndo);
    } finally {
      rec.busy = false;
      if (load) await load.done();
    }
    this.publish(vm);
  }

  async #openHere(s, rec) {
    const t0 = this.now();
    const up = (await s.helper?.mode?.().catch(() => null)) != null;
    const r = up ? await s.helper.loadWorld(rec.world.level ? rec.world.copy : null).catch(() => null) : 'not up yet';
    if (r === 'ok') {
      this.log(`VM${s.vm}: ${baseOf(rec.os)} opened its world save ${rec.id} in ${((this.now() - t0) / 1000).toFixed(1)} s`);
      return true;
    }
    this.log(`VM${s.vm}: ${baseOf(rec.os)} didn't open ${rec.id} in the running game (${r ?? 'no answer'}); booting its disk`);
    return false;
  }

  async #bootRec(vm, rec, load = null) {
    if (rec.world) return this.slots.boot(vm, baseOf(rec.os), { world: rec.world });
    return this.slots.boot(vm, baseOf(rec.os), { incoming: load ? (await load.ready).guest : `/vm/state/${rec.id}.mig`, pointer: rec.pointer ?? null });
  }

  #loadFile(vm, rec) {
    const name = `load-${rec.id}.mig`;
    const unit = this.slots.slot(vm).unit;
    const file = { guest: `/run/stage/${name}`, host: join(this.slots.stageRoot, `vm${unit}`, name), rel: `vm${unit}/${name}` };
    const ready = (async () => {
      await rec.pending;
      if (!rec.ram) return null;
      await this.states.get(Snapshots.key(rec), file.rel);
      return file;
    })();
    ready.catch(() => {});
    return {
      ready: ready.then((f) => f ?? { guest: `/vm/state/${rec.id}.mig` }),
      done: async () => { await ready.catch(() => {}); await this.disk.remove(file.host); },
    };
  }

  async fresh(vm, { keep = false } = {}) {
    const s = this.slots.slot(vm);
    const os = s.os;
    if (!os) throw new Error(`VM${vm} isn't running`);
    const machine = s.machine;
    const prevUndo = this.undo(vm);
    const prevPoint = keep ? this.systemPoint(machine) : null;
    const undo = await this.capture(vm, keep ? 'system' : 'undo', null, { live: false });
    await this.slots.quit(vm);
    try {
      await this.slots.boot(vm, os, { fresh: true });
    } catch (e) {
      await this.#recover(vm, undo, os);
      throw e;
    }
    if (prevUndo && prevUndo !== undo) await this.remove(prevUndo);
    if (prevPoint && prevPoint !== undo) await this.remove(prevPoint);
    this.publish(vm);
  }

  async #keepHibernation(os) {
    const dir = this.slots.dataDir(os);
    const hib = join(dir, 'state', 'hib.mig');
    const inStore = await this.slots.hibernationKey(os);
    const info = join(dir, 'state', 'hib.json');
    const world = (await this.disk.readJson(info))?.world ?? null;
    if (!inStore && !world && !await this.disk.exists(hib)) return;
    const prev = this.hibPoint(os);
    const at = this.#stamp();
    const rec = { id: idFor('hib', at), kind: 'hib', os, at };
    const f = this.files(rec);
    await this.disk.clone(join(dir, 'run.qcow2'), f.qcow2);
    await this.#reroot(f.qcow2, 'state');
    rec.pointer = (await this.disk.readJson(info))?.pointer ?? null;
    if (world) {
      rec.world = world;
      await this.disk.writeJson(f.json, { pointer: rec.pointer, world });
      await this.disk.remove(info);
    } else if (inStore) {
      try {
        await this.states.copy(inStore, Snapshots.key(rec));
      } catch (e) {
        await this.disk.remove(f.qcow2);
        this.log(`${os}: its hibernation couldn't be kept as an undo point (${e.message})`);
        return;
      }
      rec.ram = true;
      await this.states.drop(inStore).catch(() => {});
      await this.disk.writeJson(f.json, { pointer: rec.pointer });
      await this.disk.remove(info);
    } else {
      await this.disk.move(hib, f.mig);
      if (await this.disk.exists(info)) await this.disk.move(info, f.json);
    }
    rec.bytes = await this.#bytes(rec);
    this.#add(rec);
    if (prev) await this.#forgetPoint(prev);
    this.onSystemPoint(os, rec.at);
  }

  async #forgetPoint(rec) {
    await this.remove(rec);
    this.onForgetPoint(rec.os, rec.at);
  }

  async #recover(vm, undo, machine) {
    try {
      if (this.slots.slot(vm).vmctl) await this.slots.quit(vm);
      await this.#place(undo);
      const load = !undo.world && (undo.ram || undo.pending) ? this.#loadFile(vm, undo) : null;
      try {
        await this.#bootRec(vm, undo, load);
      } finally {
        await load?.done();
      }
    } catch (e) {
      this.log(`VM${vm}: couldn't restore the undo point: ${e.message}; booting ${baseOf(machine)} cold`);
      await this.slots.boot(vm, baseOf(machine)).catch((e2) => this.log(`VM${vm}: ${baseOf(machine)} won't boot: ${e2.message}`));
    }
  }

  async remove(rec) {
    const f = this.files(rec);
    this.#recs.delete(`${rec.os}/${rec.id}`);
    const running = rec.world?.copy ? this.slots.slotOf(rec.os) : null;
    if (running) this.slots.slot(running).helper?.dropWorld(rec.world.copy).catch(() => {});
    await rec.pending;
    await this.disk.remove(f.mig, f.qcow2, f.png, f.json);
    if (rec.ram) await this.states?.drop(Snapshots.key(rec)).catch((e) => this.log(`${rec.os}: ${rec.id} not dropped from the state store: ${e.message}`));
  }

  async forgetRolling(os, times) {
    for (const at of times) {
      const rec = this.findRolling(os, at);
      if (rec && !rec.busy) await this.remove(rec);
    }
  }

  async sweepUndo(vm) {
    const undo = this.undo(vm);
    const keepMs = (this.limits().snapshots.undoMinutes + 1) * MIN;
    if (undo && !undo.busy && this.now() - undo.at > keepMs) await this.remove(undo);
  }

  async sweepPoints() {
    const keepMs = (this.limits().snapshots.undoMinutes + 1) * MIN;
    for (const r of this.all().filter((x) => x.kind === 'hib' && !x.busy && this.now() - x.at > keepMs)) await this.#forgetPoint(r);
  }

  async enforceBudget() {
    const { diskCapGiB, diskFloorGiB } = this.limits().snapshots;
    const dataRoot = this.slots.dataRoot;
    let used = 0;
    for (const r of this.all()) used += r.bytes ?? 0;
    for (const os of new Set(this.all().map((r) => r.os))) used += await this.disk.size(join(this.slots.dataDir(os), 'state', 'hib.mig'));
    let free = await this.disk.free(dataRoot);
    const oldest = this.all().filter((r) => (r.kind === 'rolling' || r.kind === 'hib') && !r.busy).sort((a, b) => a.at - b.at);
    const pruned = [];
    while ((used > diskCapGiB * GiB || free < diskFloorGiB * GiB) && oldest.length) {
      const r = oldest.shift();
      await this.remove(r);
      used -= r.bytes ?? 0;
      free = await this.disk.free(dataRoot);
      pruned.push(r);
      if (r.kind === 'rolling') this.onForget(r.os, r.at);
      else this.onForgetPoint(r.os, r.at);
    }
    if (pruned.length) {
      this.stage.system?.('Disk nearly full · old snapshots cleared');
      for (const vm of VMS) this.publish(vm);
    }
    await this.#ramBudget();
    const paused = free < diskFloorGiB * GiB;
    if (paused !== this.paused) {
      this.paused = paused;
      this.stage.system?.(paused ? 'Snapshots off · disk full' : 'Snapshots back on');
    }
    return { pruned, paused };
  }

  async #ramBudget() {
    if (!this.states || !this.all().some((r) => r.ram)) return;
    let st;
    let keys;
    try {
      [st, keys] = await Promise.all([this.states.stats(), this.states.list()]);
    } catch {
      return;
    }
    keys = new Set(keys.states.map((x) => x.key));
    let changed = false;
    for (const r of this.all().filter((x) => x.ram && !x.busy && !x.pending && !keys.has(Snapshots.key(x)))) {
      this.log(`${r.os}: ${r.id} is gone from the state store`);
      await this.remove(r);
      if (r.kind === 'rolling') this.onForget(r.os, r.at);
      else if (r.kind === 'system' || r.kind === 'hib') this.onForgetPoint(r.os, r.at);
      changed = true;
    }
    const oldest = this.all().filter((r) => r.ram && (r.kind === 'rolling' || r.kind === 'hib') && !r.busy && !r.pending).sort((a, b) => a.at - b.at);
    while (st.bytes > this.ramCapGiB * GiB && oldest.length) {
      const r = oldest.shift();
      await this.remove(r);
      if (r.kind === 'rolling') this.onForget(r.os, r.at);
      else this.onForgetPoint(r.os, r.at);
      changed = true;
      st = await this.states.stats().catch(() => ({ bytes: 0 }));
    }
    if (changed) for (const vm of VMS) this.publish(vm);
  }

  #undoShown(vm) {
    const undoMs = this.limits().snapshots.undoMinutes * MIN;
    const now = this.now();
    const u = this.undo(vm);
    if (u && now - u.at <= undoMs) return u;
    const machine = this.slots.slot(vm).machine;
    if (!machine) return null;
    const hib = this.hibPoint(machine);
    return [this.systemPoint(machine), hib && now - hib.at <= undoMs ? hib : null].filter(Boolean).sort((a, b) => b.at - a.at)[0] ?? null;
  }

  publish(vm) {
    const s = this.slots.slot(vm);
    const machine = s.machine;
    const basePng = s.os ? this.#bases.get(s.os)?.png : null;
    if (machine) this.stage.snapshots?.(vm, [...this.rolling(machine).map((r) => ({ at: r.at, image: this.files(r).png })), { base: true, ...(basePng ? { image: basePng } : {}) }]);
    else this.stage.snapshots?.(vm, []);
    const u = this.#undoShown(vm);
    this.stage.undo?.(vm, u ? { at: u.at, os: u.os, png: this.files(u).png } : null);
    const byOs = {};
    for (const b of this.bookmarks()) (byOs[b.os] ??= []).push({ name: b.name, at: b.at, thumb: this.files(b).png });
    this.stage.bookmarks?.(byOs);
  }
}
