import { VMS } from './slots.js';

export const CHECK_MS = 15_000;
export const WAKE_MS = 45_000;
export const BLACK_MS = 90_000;
export const AGAIN_MS = 10 * 60_000;

export function isBlack({ w, h, rgb }) {
  const LIT = 40;
  const most = Math.floor(w * h * 0.0005);
  let lit = 0;
  for (let i = 0; i + 2 < rgb.length && i < w * h * 3; i += 3) {
    if (rgb[i] > LIT || rgb[i + 1] > LIT || rgb[i + 2] > LIT) {
      if (++lit > most) return false;
    }
  }
  return true;
}

export class BlackGuard {
  constructor({ slot, grab, wake, snapshots, recover, now = Date.now, log = () => {} }) {
    Object.assign(this, { slot, grab, wake, snapshots, recover, now, log });
    this.vms = Object.fromEntries(VMS.map((vm) => [vm, null]));
    this.last = new Map();
  }

  async round() {
    for (const vm of VMS) {
      await this.check(vm).catch((e) => this.log(`VM${vm}: black-screen check: ${e.message}`));
    }
  }

  async check(vm) {
    const s = this.slot(vm);
    const now = this.now();
    if (!s.machine || !s.guarded) { this.vms[vm] = null; return; }
    let v = this.vms[vm];
    if (!v || v.machine !== s.machine) v = this.vms[vm] = { machine: s.machine, lit: null, since: null, woke: false };
    if (s.busy) { v.since = null; v.woke = false; return; }
    const black = isBlack(await this.grab(vm));
    if (!black) { v.lit = now; v.since = null; v.woke = false; return; }
    v.since ??= now;
    const dark = now - v.since;
    if (dark >= WAKE_MS && !v.woke) {
      v.woke = true;
      await this.wake(vm);
      return;
    }
    if (dark < BLACK_MS) return;
    const prev = this.last.get(v.machine);
    if (prev && prev.at == null && now - prev.when < AGAIN_MS) {
      if (!v.gaveUp) this.log(`VM${vm}: ${v.machine}'s screen is black even after starting over; leaving it`);
      v.gaveUp = true;
      return;
    }
    const at = this.#pick(v, now);
    this.log(`VM${vm}: ${v.machine}'s screen black for ${Math.round(dark / 1000)} s: ${at == null ? 'starting over' : `back to its snapshot of ${new Date(at).toISOString()}`}`);
    this.last.set(v.machine, { at, when: now });
    this.vms[vm] = null;
    this.recover(vm, at);
  }

  #pick(v, now) {
    const before = v.lit ?? v.since;
    const prev = this.last.get(v.machine);
    const limit = prev && now - prev.when < AGAIN_MS ? Math.min(before, prev.at ?? -Infinity) : before;
    const older = this.snapshots(v.machine).filter((at) => at < limit);
    return older.length ? Math.max(...older) : null;
  }
}
