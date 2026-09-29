import { registerHooks } from 'node:module';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { watch } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BOT_DIR = fileURLToPath(new URL('../bot/', import.meta.url));
const PARAM = 'botv';

let hooked = false;
function hookImports() {
  if (hooked) return;
  hooked = true;
  registerHooks({
    resolve(specifier, context, next) {
      const r = next(specifier, context);
      if (!context.parentURL || !/^\.\.?\//.test(specifier) || !r.url.startsWith('file:') || r.url.includes('?')) return r;
      const v = new URL(context.parentURL).searchParams.get(PARAM);
      return v ? { ...r, url: `${r.url}?${PARAM}=${v}` } : r;
    },
  });
}

export async function hashDir(dir) {
  const h = createHash('sha256');
  const walk = async (d, rel) => {
    for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.isDirectory() && e.name !== 'tests' && e.name !== 'node_modules') await walk(join(d, e.name), `${rel}${e.name}/`);
      else if (e.isFile() && e.name.endsWith('.js')) h.update(`${rel}${e.name}\0`).update(await readFile(join(d, e.name))).update('\0');
    }
  };
  await walk(dir, '');
  return h.digest('hex').slice(0, 12);
}

function selfCheck(mod, config) {
  const noop = () => {};
  const stage = new Proxy({}, { get: (t, k) => (k === 'then' ? undefined : noop) });
  const guest = new Proxy({ screen: () => [1024, 768] }, { get: (t, k) => (k === 'then' ? undefined : t[k] ?? (async () => true)) });
  const now = 1e12;
  const g = new mod.Gate({
    config, stage, actions: { carryOut: noop }, moderation: { timeOut: noop, tellMods: noop },
    clock: { now: () => now, sleep: async () => {} }, guests: { 1: guest, 2: guest, 3: guest, 4: guest }, state: mod.upgradeState({}),
  });
  const say = (id, text) => g.handle({ platform: 'youtube', channelId: id, rawName: id, text, ts: now, isMod: false, isOwner: false });
  const out = [...say('check1', '!keys !k a !t hi !aim C7 !click'), ...say('check2', '!revert 1 !reset'), ...say('check1', '!os xp !nope')];
  if (!Array.isArray(out) || out.length < 6 || out.some((l) => !l || typeof l.state !== 'string')) throw new Error('self-check: the gate gave no chat lines');
  g.tick(now + 60_000);
  g.hostRun(1, '!k b');
}

export class BotHost {
  #cur = null;
  #bad = null;
  #signal = null;
  #runs = [];
  #stopConfig = () => {};
  #busy = Promise.resolve();

  constructor({ botDir = BOT_DIR, configDir, state, ports, onStatus = () => {}, onConfig = {} }) {
    Object.assign(this, { botDir, configDir, state, ports, onStatus, onConfig });
    hookImports();
  }

  get gate() { return this.#cur?.gate ?? null; }
  get config() { return this.#cur?.config ?? null; }
  get version() { return this.#cur?.hash ?? null; }

  async start() {
    const r = await this.reload();
    if (!r.ok) throw r.error;
    return this;
  }

  reload() {
    const p = this.#busy.then(() => this.#load());
    this.#busy = p.catch(() => {});
    return p;
  }

  async #load() {
    let hash;
    try {
      hash = await hashDir(this.botDir);
      if (hash === this.#cur?.hash) return { ok: true, changed: false };
      if (hash === this.#bad?.hash) return { ok: false, changed: false, error: this.#bad.error };
      const mod = await import(`${pathToFileURL(join(this.botDir, 'index.js')).href}?${PARAM}=${hash}`);
      for (const name of ['ConfigStore', 'Gate', 'upgradeState']) {
        if (typeof mod[name] !== 'function') throw new Error(`bot/index.js doesn't export ${name}`);
      }
      const config = new mod.ConfigStore(this.configDir);
      await config.load();
      selfCheck(mod, config);
      mod.upgradeState(this.state);
      const gate = new mod.Gate({ ...this.ports, config, state: this.state });
      this.#swap({ hash, mod, config, gate });
      return { ok: true, changed: true };
    } catch (error) {
      this.#bad = { hash, error };
      if (this.#cur) this.onStatus(`bot code refused · ${String(error.message).split('\n')[0]} · the old code keeps running`);
      return { ok: false, changed: false, error };
    }
  }

  #swap(next) {
    const first = !this.#cur;
    this.#cur = next;
    this.#bad = null;
    this.#stopConfig();
    this.#stopConfig = next.config.watch(this.onConfig);
    if (this.#signal) this.#runs.push(next.gate.run(this.#signal));
    if (!first) this.onStatus(`bot code reloaded · ${next.hash.slice(0, 8)}`);
  }

  async run(signal) {
    this.#signal = signal;
    this.#runs.push(this.gate.run(signal));
    if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    await Promise.all(this.#runs);
  }

  handle(msg) { return this.gate.handle(msg); }
  tick() { this.gate.tick(); }

  watch({ debounceMs = 300 } = {}) {
    let timer = null;
    const w = watch(this.botDir, { recursive: true }, (event, name) => {
      if (name && !String(name).endsWith('.js')) return;
      clearTimeout(timer);
      timer = setTimeout(() => this.reload(), debounceMs);
    });
    w.unref?.();
    const poll = setInterval(() => this.reload(), 10_000);
    poll.unref?.();
    return () => {
      clearTimeout(timer);
      clearInterval(poll);
      w.close();
    };
  }

  stop() {
    this.#stopConfig();
  }
}
