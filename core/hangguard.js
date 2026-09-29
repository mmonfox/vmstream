export class HangGuard {
  #since = {};

  constructor({ snapshots, recover, hangMs = 90_000, now = Date.now, log = () => {} }) {
    Object.assign(this, { snapshots, recover, hangMs, now, log });
  }

  seen(vm, answered) {
    if (answered !== false) {
      this.#since[vm] = null;
      return;
    }
    const now = this.now();
    this.#since[vm] ??= now;
    const from = this.#since[vm];
    if (now - from < this.hangMs) return;
    this.#since[vm] = null;
    const at = this.snapshots(vm).filter((t) => t < from).sort((a, b) => b - a)[0] ?? null;
    this.log(`VM${vm}: its game hasn't answered for ${Math.round((now - from) / 1000)} s; ${at ? 'back to its snapshot from before' : 'resetting it'}`);
    this.recover(vm, at);
  }
}
