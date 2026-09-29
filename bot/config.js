import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { VERBS, GAME } from './parser.js';
import { KEY_SET } from './keys.js';
import { OS_LABEL } from './machines.js';
import { settingsFile } from '../config/settings.js';
import { systemsStamp, ID } from '../config/systems.js';
import { POINT_KINDS } from './abuse.js';
import { parseWordList } from './wordfilter.js';

export const CONFIG_DIR = fileURLToPath(new URL('../config/', import.meta.url));
const FILES = ['limits.js', 'aliases.js', 'catalogue.js', 'words.txt'];
const VOTE_KINDS = ['revert', 'unrevert', 'save', 'timeout', 'reset', 'reboot', 'os', 'load', 'close'];

const LIMITS = {
  rate: { commands: 'count', windowS: 'num' },
  queue: { maxWaiting: 'count' },
  turn: { sliceS: 'num' },
  ceilings: {
    repeatPresses: 'count', holdMs: 'count', holdMinMs: 'int', holdDefaultMs: 'count', comboSteps: 'count',
    textChars: 'count', movePx: 'count', scrollNotches: 'count', scrollDefault: 'int', commandMs: 'count',
  },
  timing: { keyMs: 'int', charMs: 'int', clickMs: 'int', dragMs: 'int', pressMs: 'int', moveMs: 'int', scrollMs: 'int' },
  people: { activeMinutes: 'num', newMinutes: 'num' },
  votes: { seconds: 'num', maxOpen: 'count', againS: 'num', idWrap: 'count', size: 'sizes' },
  timeouts: { reportMinutes: 'num', strikes: 'count', strikeWindowMinutes: 'num', strikeMinutes: 'num' },
  names: { maxLen: 'count', reportPrefixMin: 'count', reserved: 'strings' },
  abuse: { halfLifeMinutes: 'pos', gateAt: 'num', releaseAt: 'num', quickMinutes: 'num', workSeconds: 'num', points: 'points' },
  bookmarks: { perSystem: 'count', nameMax: 'count', saveEveryMinutes: 'num' },
  snapshots: { revertDefaultMinutes: 'count', undoMinutes: 'count', diskCapGiB: 'num', diskFloorGiB: 'num', tiers: 'tiers', parkMinutes: 'optInt' },
  words: { linkTlds: 'strings', currentWordMax: 'count' },
  autoClose: { idleMinutes: 'num', favour: 'favour' },
  vms: { max: 'vmCount' },
};

const fail = (path, what) => { throw new Error(`${path} ${what}`); };
const CHECK = {
  int: (v, p) => (Number.isInteger(v) && v >= 0) || fail(p, 'must be a whole number, 0 or more'),
  count: (v, p) => (Number.isInteger(v) && v >= 1) || fail(p, 'must be a whole number, 1 or more'),
  vmCount: (v, p) => (Number.isInteger(v) && v >= 1 && v <= 4) || fail(p, 'must be 1, 2, 3 or 4'),
  optInt: (v, p) => v === undefined || CHECK.int(v, p),
  num: (v, p) => (typeof v === 'number' && Number.isFinite(v) && v >= 0) || fail(p, 'must be a number, 0 or more'),
  pos: (v, p) => (typeof v === 'number' && Number.isFinite(v) && v > 0) || fail(p, 'must be a number over 0'),
  points(v, p) {
    if (!v || typeof v !== 'object') fail(p, 'is missing');
    for (const k of Object.keys(v)) if (!POINT_KINDS.includes(k)) fail(`${p}.${k}`, 'is not a known kind of point');
    for (const k of POINT_KINDS) CHECK.num(v[k], `${p}.${k}`);
  },
  favour(v, p) {
    if (!v || typeof v !== 'object') fail(p, 'is missing');
    for (const [k, n] of Object.entries(v)) {
      if (!ID.test(k)) fail(`${p}.${k}`, 'is not a system id');
      CHECK.pos(n, `${p}.${k}`);
    }
  },
  strings: (v, p) => (Array.isArray(v) && v.every((s) => typeof s === 'string' && s)) || fail(p, 'must be a list of words'),
  sizes(v, p) {
    for (const kind of VOTE_KINDS) {
      const s = v?.[kind];
      if (!s) fail(`${p}.${kind}`, 'is missing');
      if (!(s.share >= 0 && s.share <= 1)) fail(`${p}.${kind}.share`, 'must be between 0 and 1');
      CHECK.count(s.min, `${p}.${kind}.min`);
      if (!(Number.isInteger(s.max) && s.max >= s.min)) fail(`${p}.${kind}.max`, 'must be a whole number, at least min');
    }
  },
  tiers(v, p) {
    if (!Array.isArray(v) || !v.length) fail(p, 'must be a list of tiers');
    v.forEach((t, i) => {
      CHECK.count(t?.everyMinutes, `${p}[${i}].everyMinutes`);
      if (!(Number.isInteger(t.keepMinutes) && t.keepMinutes >= t.everyMinutes)) fail(`${p}[${i}].keepMinutes`, 'must be at least everyMinutes');
    });
  },
};

function checkLimits(l) {
  for (const [section, fields] of Object.entries(LIMITS)) {
    const s = l?.[section];
    if (!s || typeof s !== 'object') fail(`limits.${section}`, 'is missing');
    for (const k of Object.keys(s)) if (!Object.hasOwn(fields, k)) fail(`limits.${section}.${k}`, 'is not a known setting');
    for (const [k, type] of Object.entries(fields)) CHECK[type](s[k], `limits.${section}.${k}`);
  }
}

function checkAliases(a) {
  const table = (name, ok) => {
    const t = a?.[name];
    if (!t || typeof t !== 'object') fail(`aliases.${name}`, 'is missing');
    for (const [from, to] of Object.entries(t)) if (!ok(to)) fail(`aliases.${name}.${from}`, `points at unknown '${to}'`);
  };
  table('verbs', (v) => VERBS.has(v) || GAME.has(v));
  table('keys', (k) => KEY_SET.has(k));
  table('os', (o) => Object.hasOwn(OS_LABEL, o));
}

function checkCatalogue(entries) {
  if (!Array.isArray(entries)) fail('catalogue', 'must be a list');
  const ids = new Set();
  entries.forEach((e, i) => {
    const p = `catalogue[${i}]`;
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(e?.id ?? '')) fail(`${p}.id`, 'must be lowercase letters, digits, . _ or -');
    if (ids.has(e.id)) fail(`${p}.id`, `repeats '${e.id}'`);
    ids.add(e.id);
    if (typeof e.name !== 'string' || !e.name) fail(`${p}.name`, 'is missing');
    if (typeof e.version !== 'string' || !e.version) fail(`${p}.version`, 'is missing');
    if (!/^https:\/\/[^\s]+$/.test(e.url ?? '')) fail(`${p}.url`, 'must be an https URL');
    if (!/^[0-9a-f]{64}$/i.test(e.sha256 ?? '')) fail(`${p}.sha256`, 'must be 64 hex digits');
  });
}

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

export class ConfigStore {
  #hashes = null;
  #badHashes = null;

  constructor(dir = CONFIG_DIR) {
    this.dir = dir;
    this.version = 0;
    this.current = null;
  }

  async load() {
    const r = await this.reload();
    if (r.error) throw r.error;
    return this.current;
  }

  async reload() {
    let hashes = null;
    try {
      const texts = await Promise.all(FILES.map((f) => readFile(join(this.dir, f), 'utf8')));
      const file = settingsFile();
      const settings = file ? await readFile(file, 'utf8').catch((e) => (e.code === 'ENOENT' ? '' : Promise.reject(e))) : '';
      const sh = createHash('sha256').update(settings).update(systemsStamp()).digest('hex').slice(0, 8);
      hashes = texts.map((t) => `${createHash('sha256').update(t).digest('hex').slice(0, 16)}-${sh}`);
      const same = (a) => a && a.every((h, i) => h === hashes[i]);
      if (same(this.#hashes) || same(this.#badHashes)) return { changed: false };
      const fresh = (i) => import(`${pathToFileURL(join(this.dir, FILES[i])).href}?v=${hashes[i]}`);
      const [limits, aliases, catalogue] = await Promise.all([fresh(0), fresh(1), fresh(2)]);
      const next = {
        limits: limits.default,
        aliases: aliases.default,
        catalogue: catalogue.default ?? [],
        words: parseWordList(texts[3]),
      };
      checkLimits(next.limits);
      checkAliases(next.aliases);
      checkCatalogue(next.catalogue);
      this.version += 1;
      this.current = deepFreeze({ ...next, version: this.version });
      this.#hashes = hashes;
      this.#badHashes = null;
      return { changed: true };
    } catch (error) {
      this.#badHashes = hashes;
      return { changed: false, error };
    }
  }

  watch({ everyMs = 1000, onChange = () => {}, onError = () => {} } = {}) {
    let busy = false;
    const timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const r = await this.reload();
        if (r.error) onError(r.error);
        else if (r.changed) onChange(this.current);
      } finally {
        busy = false;
      }
    }, everyMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }
}
