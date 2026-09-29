import { readdirSync, readFileSync, statSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from './settings.js';
import { hardware, versionNumber } from './hardware.js';

export { versionNumber };

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const PACKS_DIR = join(ROOT, 'packs');
export const ID = /^[a-z][a-z0-9_-]{0,23}$/;
export const FAMILIES = Object.freeze(['windows', 'linux', 'android', 'steamos', 'dos', 'templeos', 'other']);

export function systemsDir() {
  if (process.env.VMSTREAM_SYSTEMS) return process.env.VMSTREAM_SYSTEMS;
  return process.env.NODE_TEST_CONTEXT ? join(ROOT, 'tests', 'fixtures', 'systems') : DATA_DIR;
}

const readJson = (file) => {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw new Error(`${file}: ${e.message}`); }
};

export function listPacks(dir = PACKS_DIR) {
  const out = {};
  for (const id of safeDir(dir)) {
    if (!ID.test(id)) continue;
    const p = readJson(join(dir, id, 'pack.json'));
    if (p) out[id] = { id, ...p };
  }
  return out;
}

function safeDir(dir) {
  try { return readdirSync(dir).sort(); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

export function complete(id, own, packs = {}) {
  const pack = own.pack ? packs[own.pack] : null;
  if (own.pack && !pack) throw new Error(`${id}: no pack '${own.pack}' in packs/`);
  const s = { ...(pack ?? {}), ...own, vm: { ...(pack?.vm ?? {}), ...(own.vm ?? {}) }, game: { ...(pack?.game ?? {}), ...(own.game ?? {}) } };
  delete s.image; delete s.notes; delete s.id;
  const label = String(s.label || id);
  const family = FAMILIES.includes(s.family) ? s.family : 'other';
  return Object.freeze({
    id,
    label,
    short: String(s.short || label),
    name: String(s.name || label),
    word: String(s.word || id).toLowerCase(),
    aliases: [...new Set([id, ...(s.aliases ?? [])].map((a) => String(a).toLowerCase()))],
    icon: String(s.icon || (family === 'windows' ? 'hourglass' : family === 'android' ? 'smartphone' : family === 'linux' ? 'disc-3' : family === 'steamos' ? 'gamepad-2' : 'monitor')),
    kind: s.kind === 'game' ? 'game' : 'desktop',
    family,
    version: String(s.version ?? ''),
    distro: String(s.distro ?? ''),
    arch: s.arch === 'x86' ? 'x86' : 'x86_64',
    order: Number.isFinite(s.order) ? s.order : 100,
    pack: s.pack ?? null,
    game: s.game,
    about: String(s.about ?? ''),
    requires: s.requires ?? null,
    install: s.install ?? null,
    vm: { ...hardware(s), ...s.vm },
  });
}

let cache = { at: 0, dir: null, list: null, stamp: '' };

export function listSystems(dir = systemsDir()) {
  const now = Date.now();
  if (cache.dir === dir && now - cache.at < 1000 && cache.list) return cache.list;
  const stamp = systemsStamp(dir);
  if (cache.dir === dir && cache.stamp === stamp && cache.list) { cache.at = now; return cache.list; }
  const list = [];
  if (dir.endsWith('.json')) {
    for (const x of readJson(dir) ?? []) if (ID.test(x?.id ?? '')) list.push(Object.freeze(x));
  } else {
    const packs = listPacks();
    for (const id of safeDir(dir)) {
      if (!ID.test(id)) continue;
      const own = readJson(join(dir, id, 'system.json'));
      if (!own) continue;
      try { list.push(complete(id, own, packs)); } catch (e) { console.error(`systems: ${e.message}`); }
    }
  }
  list.sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
  cache = { at: now, dir, list: Object.freeze(list), stamp };
  return cache.list;
}

export function forget() { cache = { at: 0, dir: null, list: null, stamp: '' }; }

export function systemsStamp(dir = systemsDir()) {
  if (dir.endsWith('.json')) { try { const s = statSync(dir); return `${s.mtimeMs}:${s.size}`; } catch { return ''; } }
  return safeDir(dir).filter((id) => ID.test(id)).map((id) => {
    try { const s = statSync(join(dir, id, 'system.json')); return `${id}:${s.mtimeMs}:${s.size}`; } catch { return ''; }
  }).filter(Boolean).join('|');
}

export function writeSystemsFile(file, list = listSystems()) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(list)}\n`, { mode: 0o644 });
  renameSync(tmp, file);
}

export const systemOf = (id, dir) => listSystems(dir).find((s) => s.id === id) ?? null;

export const byId = (pick, dir) => Object.fromEntries(listSystems(dir).map((s) => [s.id, pick(s)]));

export function liveTable(pick) {
  const now = () => byId(pick);
  return new Proxy({}, {
    get: (_, k) => now()[k],
    has: (_, k) => k in now(),
    ownKeys: () => Reflect.ownKeys(now()),
    getOwnPropertyDescriptor: (_, k) => {
      const t = now();
      return k in t ? { value: t[k], enumerable: true, configurable: true, writable: false } : undefined;
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
  });
}
