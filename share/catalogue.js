import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { listSystems, systemOf, versionNumber } from '../config/systems.js';

export const platformOf = (s) => ({ windows: 'windows', android: 'android', linux: 'linux', steamos: 'linux' })[s?.family] ?? null;
export const driveSystems = () => listSystems().filter((s) => platformOf(s)).map((s) => s.id);
export const SHARED = Object.freeze(['music', 'pictures']);
export const PLATFORMS = Object.freeze(['windows', 'android', 'linux', ...SHARED]);
const ARCHES = Object.freeze(['x86', 'x86_64']);

export function fits(e, s) {
  if (!s || !platformOf(s)) return false;
  if (e.only) return e.only.includes(s.id);
  if (!SHARED.includes(e.platform) && e.platform !== platformOf(s)) return false;
  const r = e.runs ?? {};
  if (r.arch && r.arch !== s.arch) return false;
  const v = versionNumber(s.version);
  if (r.min && v && v < versionNumber(r.min)) return false;
  if (r.max && v && v > versionNumber(r.max)) return false;
  return true;
}
export const FOLDERS = Object.freeze(['games', 'programs', 'music', 'pictures']);
const KINDS = Object.freeze(['games', 'programs']);

export const DEFAULTS = Object.freeze({
  cacheMaxMB: 4096,
  minFreeMB: 10240,
  fetchesAtOnce: 2,
  fetchesPerHour: 20,
  retryAfterS: 120,
  waitS: 1800,
  sessionsPerSystem: 8,
  idleS: 300,
  fetchMaxMbps: 40,
});

export const FILENAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;
const fail = (path, what) => { throw new Error(`${path} ${what}`); };

export function checkCatalogue(entries, local = []) {
  if (!Array.isArray(entries)) fail('catalogue', 'must be a list');
  if (!Array.isArray(local)) fail('local', 'must be a list');
  const ids = new Set(), names = new Set(), files = new Set();
  [...entries.map((e, i) => [e, `catalogue[${i}]`, false]), ...local.map((e, i) => [e, `local[${i}]`, true])].forEach(([e, p, built]) => {
    if (!e || typeof e !== 'object') fail(p, 'must be an object');
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(e.id ?? '')) fail(`${p}.id`, 'must be lowercase letters, digits, . _ or -');
    if (ids.has(e.id)) fail(`${p}.id`, `repeats '${e.id}'`);
    ids.add(e.id);
    for (const k of ['name', 'version']) if (typeof e[k] !== 'string' || !e[k]) fail(`${p}.${k}`, 'is missing');
    if (!PLATFORMS.includes(e.platform)) fail(`${p}.platform`, `must be one of ${PLATFORMS.join(', ')}`);
    if (e.os !== undefined) fail(`${p}.os`, 'is gone: say what it runs on with runs: { arch, min, max }');
    if (e.only !== undefined && !(Array.isArray(e.only) && e.only.every((x) => typeof x === 'string'))) fail(`${p}.only`, 'must list system ids');
    const r = e.runs ?? {};
    if (typeof r !== 'object' || Array.isArray(r) || Object.keys(r).some((k) => !['arch', 'min', 'max'].includes(k))) fail(`${p}.runs`, 'must be { arch, min, max }');
    if (r.arch !== undefined && !ARCHES.includes(r.arch)) fail(`${p}.runs`, `arch must be ${ARCHES.join(' or ')}`);
    for (const k of ['min', 'max']) if (r[k] !== undefined && !/^\d{1,2}(\.\d{1,2})?$/.test(r[k])) fail(`${p}.runs`, `${k} must be a version like '5.1'`);
    if (SHARED.includes(e.platform) && Object.keys(r).length) fail(`${p}.runs`, `must be left out: ${e.platform} is for every system`);
    if (SHARED.includes(e.platform) ? e.folder !== undefined && e.folder !== e.platform : !KINDS.includes(e.folder)) {
      fail(`${p}.folder`, SHARED.includes(e.platform) ? `must be left out (it is /${e.platform})` : `must be one of ${KINDS.join(', ')}`);
    }
    if (!FILENAME.test(e.filename ?? '')) fail(`${p}.filename`, 'must be letters, digits, . _ + -, at most 100');
    const folder = e.folder ?? e.platform;
    const key = `${e.platform}/${folder}/${e.filename.toLowerCase()}`;
    if (names.has(key)) fail(`${p}.filename`, `repeats '${e.filename}' in /${e.platform}/${folder}`);
    names.add(key);
    if (built) {
      if (e.url !== undefined) fail(`${p}.url`, 'must be left out: a file built here is never downloaded');
      if (!FILENAME.test(e.local ?? '')) fail(`${p}.local`, 'must be its file name in data/apps-local: letters, digits, . _ + -, at most 100');
      if (files.has(e.local)) fail(`${p}.local`, `repeats '${e.local}'`);
      files.add(e.local);
    } else {
      if (e.local !== undefined) fail(`${p}.local`, 'must be left out here: a file built here goes in the local list');
      let url;
      try { url = new URL(e.url); } catch { fail(`${p}.url`, 'must be an https URL'); }
      if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) fail(`${p}.url`, 'must be an https URL without credentials');
    }
    if (!/^[0-9a-f]{64}$/i.test(e.sha256 ?? '')) fail(`${p}.sha256`, 'must be 64 hex digits');
    if (!Number.isSafeInteger(e.size) || e.size < 1) fail(`${p}.size`, 'must be the size in bytes');
    if (e.date !== undefined && !(/^\d{4}-\d{2}-\d{2}$/.test(e.date) && !Number.isNaN(Date.parse(`${e.date}T00:00:00Z`)))) {
      fail(`${p}.date`, "must be 'YYYY-MM-DD'");
    }
  });
}

const ZERO_OK = new Set(['minFreeMB', 'fetchMaxMbps']);

export function checkSettings(s) {
  const out = { ...DEFAULTS };
  for (const [k, v] of Object.entries(s ?? {})) {
    if (!Object.hasOwn(DEFAULTS, k)) fail(`share.${k}`, 'is not a known setting');
    if (!(Number.isInteger(v) && v >= (ZERO_OK.has(k) ? 0 : 1))) fail(`share.${k}`, 'must be a whole number');
    out[k] = v;
  }
  return out;
}

function prepare(entries) {
  return Object.freeze(entries.map((e) => Object.freeze({
    id: e.id, name: e.name, version: e.version, platform: e.platform, folder: e.folder ?? e.platform, runs: Object.freeze({ ...(e.runs ?? {}) }), ...(e.only ? { only: Object.freeze([...e.only]) } : {}),
    filename: e.filename, url: e.url ?? null, local: e.local ?? null, sha256: e.sha256.toLowerCase(), size: e.size,
    date: new Date(e.date ? `${e.date}T00:00:00Z` : '2026-01-01T00:00:00Z'),
    host: e.local ? null : new URL(e.url).hostname,
  })));
}

export function droppedEntries(list) {
  return (Array.isArray(list) ? list : []).filter((d) => d?.sha256 && d.size > 0 && FILENAME.test(d.file ?? '')).map((d) => ({
    id: `drop.${d.file.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}`, name: d.file.replace(/\.[^.]+$/, ''), version: d.added ?? 'dropped',
    platform: d.platform, ...(SHARED.includes(d.platform) ? {} : { folder: d.folder ?? 'programs' }),
    ...(SHARED.includes(d.platform) || !d.runs || !Object.keys(d.runs).length ? {} : { runs: d.runs }),
    ...(d.only ? { only: d.only } : {}),
    filename: d.file, local: d.file, sha256: d.sha256, size: d.size, ...(d.added ? { date: d.added } : {}),
  }));
}

export function snapshot(mod, version = 1, dropped = []) {
  const list = mod.default ?? [];
  const local = [...(mod.local ?? []), ...droppedEntries(dropped)];
  checkCatalogue(list, local);
  const entries = prepare([...list, ...local]);
  return Object.freeze({
    version,
    entries,
    byId: new Map(entries.map((e) => [e.id, e])),
    settings: Object.freeze(checkSettings(mod.share)),
  });
}

export class CatalogueStore {
  #checked = 0;
  #mtime = null;
  #hash = null;
  #badHash = null;

  constructor(file, { everyMs = 1000, log = () => {}, dropped = null } = {}) {
    Object.assign(this, { file, everyMs, log, dropped });
    this.current = null;
  }

  async load() {
    await this.#reload(true);
    return this.current;
  }

  async get() {
    const now = Date.now();
    if (!this.current || now - this.#checked >= this.everyMs) {
      this.#checked = now;
      await this.#reload(false).catch((e) => this.log(`catalogue not reloaded: ${e.message}`));
    }
    return this.current;
  }

  async #reload(first) {
    const st = await stat(this.file);
    const dst = this.dropped ? await stat(this.dropped).catch(() => null) : null;
    const mark = `${st.mtimeMs}:${st.size}:${st.ino}:${dst?.mtimeMs ?? 0}:${dst?.size ?? 0}`;
    if (!first && mark === this.#mtime) return;
    const text = await readFile(this.file, 'utf8');
    const droppedText = this.dropped ? await readFile(this.dropped, 'utf8').catch(() => '[]') : '[]';
    const hash = createHash('sha256').update(text).update(droppedText).digest('hex').slice(0, 16);
    this.#mtime = mark;
    if (hash === this.#hash || hash === this.#badHash) return;
    try {
      const mod = await import(`${pathToFileURL(this.file).href}?v=${hash}`);
      let dropped = [];
      try { dropped = JSON.parse(droppedText); } catch { this.log('catalogue: data/apps-local/catalogue.json does not parse; nothing dropped is shown'); }
      this.current = snapshot(mod, (this.current?.version ?? 0) + 1, dropped);
      this.#hash = hash;
      this.#badHash = null;
      if (!first) this.log(`catalogue reloaded: ${this.current.entries.length} entries`);
    } catch (e) {
      this.#badHash = hash;
      throw e;
    }
  }
}

export const staticStore = (snap) => ({ current: snap, get: async () => snap, load: async () => snap });

export function makeView(system) {
  const s = system === null ? null : systemOf(system);
  if (system !== null && !platformOf(s)) throw new Error(`no Apps drive for '${system}'`);
  return Object.freeze({
    name: system ?? 'all',
    system,
    platforms: s ? [platformOf(s)] : PLATFORMS.filter((p) => !SHARED.includes(p)),
    shows: s ? (e) => fits(e, s) : () => true,
  });
}
