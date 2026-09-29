import { readFileSync } from 'node:fs';
import { writeFile, rename, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { machineKey, baseOf, VMS } from './slots.js';

const MOVE_MS = 1200;
const GUESS_MS = { spawn: 8000, os: 10000, close: 6000, reset: 6000, revert: 5000, unrevert: 5000, load: 5000 };
const GPU_GUESS_MS = { spawn: 35000, os: 40000, reset: 30000, revert: 9000, unrevert: 9000, load: 40000 };
const PARKED_GUESS_MS = 3000;
const WORD = { spawn: 'start', os: 'switch', close: 'close', reset: 'reset', reboot: 'restart', revert: 'revert', unrevert: 'undo', save: 'bookmark', load: 'load' };

export class CoreActions {
  constructor({ slots, snaps, stage = {}, bot = () => null, log = () => {}, timesFile = null }) {
    Object.assign(this, { slots, snaps, stage, bot, log, timesFile });
    this.took = new Map();
    if (timesFile) {
      try {
        for (const [k, v] of Object.entries(JSON.parse(readFileSync(timesFile, 'utf8')))) if (Number.isFinite(v) && v > 0) this.took.set(k, v);
      } catch { }
    }
  }

  async #keepTimes() {
    if (!this.timesFile) return;
    const part = `${this.timesFile}.part`;
    await writeFile(part, `${JSON.stringify(Object.fromEntries(this.took), null, 1)}\n`)
      .then(() => rename(part, this.timesFile))
      .catch((e) => this.log(`switch times not kept: ${e.message}`));
  }

  #target(c) {
    return c.os ?? (c.machine ? baseOf(c.machine) : this.slots.slot(c.vm).os) ?? '';
  }

  #timeKey(c) { return `${c.kind}:${this.#target(c)}`; }

  async #toParked(c) {
    if ((c.kind !== 'os' && c.kind !== 'spawn') || !c.os || !this.slots.profiles()[c.os]?.gpu) return false;
    return Boolean(await this.slots.parked?.(machineKey(c.os, this.slots.slot(c.vm).unit)).catch(() => false));
  }

  async #lastLook(vm) {
    const s = this.slots.slot(vm);
    if (!s.vmctl || !s.os || !s.machine || typeof this.stage.shot !== 'function') return;
    try {
      await s.vmctl.screendump('/vm/state/last.png');
      this.stage.shot(s.os, await readFile(join(this.slots.dataDir(s.machine), 'state', 'last.png')));
    } catch (e) {
      this.log(`VM${vm}: no last picture of ${s.os}: ${e.message}`);
    }
  }

  #guess(c) {
    const gpu = this.slots.profiles()[this.#target(c)]?.gpu;
    return (gpu ? GPU_GUESS_MS[c.kind] : null) ?? GUESS_MS[c.kind] ?? 6000;
  }

  carryOut(change) {
    const vm = change.vm;
    return this.slots.exclusive(vm, async () => {
      const label = this.#busyLabel(change);
      const parked = await this.#toParked(change);
      const key = `${this.#timeKey(change)}${parked ? ':parked' : ''}`;
      const t0 = Date.now();
      const expect = Math.round(this.took.get(key) ?? (parked ? PARKED_GUESS_MS : this.#guess(change)));
      if (label) this.stage.busy?.(vm, label, expect);
      try {
        await (label ? this.slots.holdInput(vm, () => this.#do(change)) : this.#do(change));
        const ms = Date.now() - t0;
        if (label) this.log(`VM${vm}: ${key} took ${(ms / 1000).toFixed(1)} s, the bar expected ${(expect / 1000).toFixed(1)} s`);
        const was = this.took.get(key);
        this.took.set(key, was == null ? ms : was * 0.5 + ms * 0.5);
        await this.#keepTimes();
      } finally {
        if (label) this.stage.busy?.(vm, null);
      }
    }).then(
      () => this.snaps.publish(vm),
      (e) => this.#failed(change, e),
    );
  }

  #lastOpen() {
    return Math.max(0, ...VMS.filter((vm) => this.slots.slot(vm).os ?? this.slots.slot(vm).starting));
  }

  #busyLabel(c) {
    const name = (os) => this.slots.profiles()[os]?.label ?? os;
    switch (c.kind) {
      case 'spawn': return `Starting ${name(c.os)}`;
      case 'os': return `Switching to ${name(c.os)}`;
      case 'close': return c.vm < this.#lastOpen() ? null : 'Closing';
      case 'reset': return 'Loading the base';
      case 'revert': return `Loading ${c.back} min back`;
      case 'unrevert': return 'Undoing';
      case 'load': return `Loading ${c.name}`;
      default: return null;
    }
  }

  async #do(c) {
    const s = this.slots.slot(c.vm);
    switch (c.kind) {
      case 'spawn':
        return this.slots.boot(c.vm, c.os);
      case 'os': {
        await this.slots.check(c.vm, c.os);
        await this.#lastLook(c.vm);
        const old = await this.slots.hibernate(c.vm, { park: true });
        try {
          return await this.slots.boot(c.vm, c.os);
        } catch (e) {
          if (old) await this.slots.boot(c.vm, old).catch((e2) => this.log(`VM${c.vm}: ${old} won't resume: ${e2.message}`));
          throw e;
        }
      }
      case 'close': {
        const last = this.#lastOpen();
        if (last <= 1) throw new Error('VM1 closes only while another VM is open');
        if (c.vm < last) {
          this.stage.moving?.(last, c.vm);
          await this.slots.swap(c.vm, last);
          setTimeout(() => this.stage.moving?.(null), MOVE_MS).unref?.();
          this.log(`VM${c.vm} and VM${last} swapped places`);
        }
        const t0 = Date.now();
        this.stage.slots?.({ [last]: null });
        await this.slots.close(last);
        this.log(`VM${last}: closed in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
        return undefined;
      }
      case 'reboot':
        return s.vmctl.reset();
      case 'reset':
        return this.snaps.fresh(c.vm, { keep: true });
      case 'revert': {
        const rec = c.at == null ? null : this.snaps.findRolling(s.machine, c.at);
        if (!rec) throw new Error(`no snapshot of ${s.machine} at ${c.at}`);
        return this.snaps.restore(c.vm, rec);
      }
      case 'unrevert': {
        const rec = c.point === 'system' ? this.snaps.point(s.machine, c.at) : this.snaps.undo(c.vm);
        if (!rec) throw new Error(c.point === 'system' ? `${s.machine} has no undo point` : `VM${c.vm} has no undo point`);
        if (c.at != null && rec.at !== c.at) this.log(`VM${c.vm}: undo point ${rec.id}, the bot expected ${c.at}`);
        return this.snaps.restore(c.vm, rec);
      }
      case 'save': {
        const rec = await this.snaps.capture(c.vm, 'bookmark', c.name);
        for (const old of this.snaps.bookmarks(rec.os)) {
          if (old !== rec && (old.name === c.name || old.name === c.replaces)) await this.snaps.remove(old);
        }
        return undefined;
      }
      case 'load': {
        const machine = c.machine ?? s.machine;
        if (!machine || machineKey(baseOf(machine), s.unit) !== machine) throw new Error(`${machine} isn't a machine of VM${c.vm}`);
        const rec = this.snaps.bookmark(c.name, machine);
        if (!rec) throw new Error(`no bookmark ${c.name} on ${machine}`);
        return this.snaps.restore(c.vm, rec);
      }
      default:
        throw new Error(`unknown change ${c.kind}`);
    }
  }

  #failed(change, e) {
    this.log(`VM${change.vm}: ${change.kind} failed: ${e.message}`);
    this.stage.system?.(`VM${change.vm} · ${WORD[change.kind] ?? change.kind} failed`);
    const os = (vm) => this.slots.slot(vm).os ?? this.slots.slot(vm).starting ?? null;
    this.bot()?.seed({
      units: this.slots.units(),
      slots: Object.fromEntries(VMS.map((vm) => [vm, os(vm)])),
      bookmarks: this.snaps.bookmarks().map((b) => ({ name: b.name, os: b.os, vm: change.vm, at: b.at })),
    });
    this.snaps.publish(change.vm);
  }
}
