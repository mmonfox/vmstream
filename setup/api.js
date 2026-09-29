import { join, basename, relative, resolve, sep } from 'node:path';
import { readFile, writeFile, rename, mkdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { tool } from '../out/tools.js';
import { readSettings } from '../config/settings.js';
import { listSystems, listPacks, systemOf, ID, forget } from '../config/systems.js';
import { addProgram, readPrograms, uploads } from './session.js';
import { isTrack, tracksIn } from '../core/music.js';

export const KEYS_DIR = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'vmstream', 'keys');
const KEY_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const MB = 1048576;

async function body(req, max = 256 * 1024) {
  const parts = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > max) throw Object.assign(new Error('too big'), { status: 413 });
    parts.push(c);
  }
  return Buffer.concat(parts).toString('utf8');
}
const json = async (req) => {
  try { return JSON.parse(await body(req) || '{}'); } catch { throw Object.assign(new Error('not JSON'), { status: 400 }); }
};

async function writeAtomic(file, text, mode = 0o600) {
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(`${file}.new`, text, { mode });
  await rename(`${file}.new`, file);
}

export function directWhy(env = process.env, has = existsSync) {
  try {
    for (const t of ['chromium', 'sway', 'wf-recorder', 'ffmpeg', 'mediamtx']) tool(t, env);
  } catch {
    return 'Not in this install: it has no encoder of its own (the Docker image streams through OBS).';
  }
  return has('/dev/nvidiactl') ? null : 'It needs an NVIDIA graphics card, for its encoder.';
}
let noDirect;

export function setupApi({ setup, minecraft = null, dataRoot, settingsFile = join(dataRoot, 'settings.json'), keysDir = KEYS_DIR, running = () => new Set(), changed = () => {}, pages = () => 0, asleep = () => false }) {
  const exists = (p) => stat(p).then(() => true, () => false);

  async function systems() {
    const off = new Set(readSettings(settingsFile).systems?.off ?? []);
    const list = [];
    for (const s of listSystems(dataRoot)) {
      const dir = join(dataRoot, s.id);
      const own = JSON.parse(await readFile(join(dir, 'system.json'), 'utf8').catch(() => '{}'));
      list.push({
        id: s.id, label: s.label, short: s.short, word: s.word, aliases: s.aliases, icon: s.icon, kind: s.kind,
        family: s.family, version: s.version, arch: s.arch, pack: s.pack, about: s.about,
        memoryMb: s.vm.memoryMb, cpus: s.vm.cpus, gpu: Boolean(s.vm.gpu),
        how: own.setup?.how ?? null,
        disk: await exists(join(dir, 'base.qcow2')),
        base: await exists(join(dir, 'base.state')),
        baseAt: Math.round((await stat(join(dir, 'base.state.png')).catch(() => null))?.mtimeMs ?? 0),
        running: running().has(s.id), offered: !off.has(s.id),
      });
    }
    const made = new Set(list.map((s) => s.pack).filter(Boolean));
    const packs = await Promise.all(Object.values(listPacks()).filter((p) => !made.has(p.id)).map(async (p) => ({ id: p.id, label: p.label, about: p.about, icon: p.icon, requires: p.requires ?? null, needs: await setup.packNeeds(p) })));
    const { default: sources = [] } = await import('../config/sources.js');
    return { systems: list, packs, setup: setup.status(), uploads: await uploads(dataRoot), downloads: setup.downloads(), sources: sources.map(({ id, label, about }) => ({ id, label, about })), minecraft: minecraft?.status() ?? null, onStream: [...running()], asleep: asleep(), pages: pages(), noDirect: noDirect ??= directWhy() };
  }

  async function musicDir() {
    const { default: music } = await import('../config/music.js');
    return resolve(dataRoot, music?.dir ?? 'music');
  }

  async function programs() {
    const { default: builtIn = [], local = [] } = await import(`../config/catalogue.js?v=${Date.now()}`).catch(() => ({}));
    const dropped = await readPrograms(dataRoot);
    return {
      builtIn: [...builtIn, ...local].map((e) => ({ id: e.id, name: e.name, version: e.version, platform: e.platform, runs: e.runs ?? {}, filename: e.filename })),
      dropped,
    };
  }

  const routes = [
    ['GET', /^settings$/, async () => readSettings(settingsFile)],
    ['GET', /^defaults$/, async () => {
      const limits = (await import(`../config/limits.js?v=${Date.now()}`)).default;
      return {
        output: { mode: 'obs' },
        limits: { vms: limits.vms, rate: limits.rate, autoClose: { idleMinutes: limits.autoClose?.idleMinutes } },
        idle: { sleepMinutes: 15 },
        network: { mode: 'off', dns: 'cloudflare-family', blur: true },
        theme: { preset: 'midnight' },
      };
    }],
    ['PUT', /^settings$/, async (req) => {
      const s = await json(req);
      if (!s || typeof s !== 'object' || Array.isArray(s)) throw Object.assign(new Error('settings must be an object'), { status: 400 });
      await writeAtomic(settingsFile, `${JSON.stringify(s, null, 2)}\n`);
      changed();
      return { ok: true };
    }],
    ['GET', /^keys$/, async () => {
      const names = ['youtube', 'youtube-vertical', 'twitch', 'kick'];
      return Object.fromEntries(await Promise.all(names.map(async (n) => [n, await exists(join(keysDir, n))])));
    }],
    ['PUT', /^keys\/([a-z][a-z0-9-]*)$/, async (req, m) => {
      if (!KEY_NAME.test(m[1])) throw Object.assign(new Error('bad key name'), { status: 400 });
      const key = (await body(req, 4096)).trim();
      if (!key) { await rm(join(keysDir, m[1]), { force: true }); return { ok: true, set: false }; }
      if (/\s/.test(key)) throw Object.assign(new Error('a stream key has no spaces'), { status: 400 });
      await mkdir(keysDir, { recursive: true, mode: 0o700 });
      await writeAtomic(join(keysDir, m[1]), `${key}\n`);
      return { ok: true, set: true };
    }],
    ['GET', /^systems$/, systems],
    ['POST', /^systems\/upload$/, async (req, m, url) => setup.receive(url.searchParams.get('name'), req)],
    ['POST', /^sources\/([a-z0-9_-]+)$/, async (req, m) => {
      const { default: sources = [] } = await import('../config/sources.js');
      const src = sources.find((x) => x.id === m[1]);
      if (!src) throw Object.assign(new Error('no such download'), { status: 404 });
      await setup.download(src);
      return { ok: true, file: src.file };
    }],
    ['POST', /^systems\/inspect$/, async (req) => setup.inspect((await json(req)).file)],
    ['POST', /^systems$/, async (req) => { const r = await setup.create(await json(req)); changed(); return r; }],
    ['PATCH', /^systems\/([a-z][a-z0-9_-]*)$/, async (req, m) => {
      const file = join(dataRoot, m[1], 'system.json');
      const own = JSON.parse(await readFile(file, 'utf8'));
      const o = await json(req);
      if (typeof o.label === 'string' && o.label.trim()) own.label = o.label.trim().slice(0, 40);
      if (typeof o.short === 'string' && o.short.trim()) own.short = o.short.trim().slice(0, 20);
      if (typeof o.word === 'string' && /^[a-z0-9]{1,16}$/.test(o.word)) {
        const other = listSystems(dataRoot).find((s) => s.id !== m[1] && (s.word === o.word || s.aliases.includes(o.word)));
        if (other) throw Object.assign(new Error(`${other.label} answers to !os ${o.word} already`), { status: 409 });
        own.word = o.word;
      }
      own.vm ??= {};
      if (Number.isInteger(o.memoryMb) && o.memoryMb >= 64 && o.memoryMb <= 65536) own.vm.memoryMb = o.memoryMb;
      if (Number.isInteger(o.cpus) && o.cpus >= 1 && o.cpus <= 32) own.vm.cpus = o.cpus;
      await writeAtomic(file, `${JSON.stringify(own, null, 2)}\n`, 0o644);
      forget();
      changed();
      return { ok: true };
    }],
    ['GET', /^systems\/([a-z][a-z0-9_-]*)\/picture$/, async (req, m) => ({ __file: join(dataRoot, m[1], 'base.state.png'), type: 'image/png' })],
    ['POST', /^systems\/([a-z][a-z0-9_-]*)\/edit$/, async (req, m) => { setup.start(m[1], 'edit'); return { ok: true }; }],
    ['POST', /^systems\/([a-z][a-z0-9_-]*)\/setup$/, async (req, m) => {
      const own = JSON.parse(await readFile(join(dataRoot, m[1], 'system.json'), 'utf8'));
      setup.start(m[1], own.setup?.how ?? 'live');
      return { ok: true };
    }],
    ['DELETE', /^systems\/([a-z][a-z0-9_-]*)$/, async (req, m) => {
      const id = m[1];
      if (!ID.test(id) || !systemOf(id, dataRoot)) throw Object.assign(new Error(`no system called ${id}`), { status: 404 });
      if (running().has(id)) throw Object.assign(new Error(`${id} is on stream now: switch its VM to another system first`), { status: 409 });
      if (setup.busy() && setup.job.id === id) throw Object.assign(new Error(`${id} is being set up: stop that first`), { status: 409 });
      await rm(join(dataRoot, id), { recursive: true, force: true });
      await rm(join(dataRoot, `${id}@vm2`), { recursive: true, force: true });
      forget();
      changed();
      return { ok: true };
    }],
    ['DELETE', /^uploads\/(.+)$/, async (req, m) => { await rm(join(dataRoot, 'uploads', basename(decodeURIComponent(m[1]))), { force: true }); return { ok: true }; }],
    ['POST', /^packs\/([a-z][a-z0-9_-]*)\/build$/, async (req, m) => {
      const pack = listPacks()[m[1]];
      if (!pack) throw Object.assign(new Error('no such pack'), { status: 404 });
      setup.buildPack(pack, { allowed: (p) => p.requires !== 'minecraft-account' || Boolean(minecraft?.allowed()) });
      return { ok: true };
    }],
    ['POST', /^packs\/([a-z][a-z0-9_-]*)\/needs\/(\d+)$/, async (req, m) => {
      const pack = listPacks()[m[1]];
      if (!pack) throw Object.assign(new Error('no such pack'), { status: 404 });
      return setup.packFile(pack, Number(m[2]), req);
    }],
    ['GET', /^minecraft$/, async () => minecraft?.status() ?? null],
    ['POST', /^minecraft\/signin$/, async () => minecraft.signIn()],
    ['POST', /^minecraft\/check$/, async () => { const r = await minecraft.recheck(); changed(); return r; }],
    ['POST', /^minecraft\/signout$/, async () => { await minecraft.signOut(); changed(); return { ok: true }; }],
    ['GET', /^setup$/, async () => setup.status()],
    ['POST', /^setup\/save$/, async () => { setup.save(); return { ok: true }; }],
    ['POST', /^setup\/manual$/, async () => { setup.manual(); return { ok: true }; }],
    ['POST', /^setup\/stop$/, async () => { await setup.cancel(); return { ok: true }; }],
    ['GET', /^programs$/, programs],
    ['POST', /^programs\/upload$/, async (req, m, url) => {
      const name = url.searchParams.get('name');
      const dir = join(dataRoot, 'apps-local');
      const up = await setup.receive(name, req, { kind: 'program', maxBytes: 8 * 1024 * MB });
      await mkdir(dir, { recursive: true });
      await rename(join(dataRoot, 'uploads', up.file), join(dir, up.file));
      const entry = await addProgram(dataRoot, up.file);
      changed();
      return entry;
    }],
    ['PATCH', /^programs\/(.+)$/, async (req, m) => {
      const o = await json(req);
      const file = basename(decodeURIComponent(m[1]));
      const list = await readPrograms(dataRoot);
      const e = list.find((x) => x.file === file);
      if (!e) throw Object.assign(new Error('no such file'), { status: 404 });
      if (o.runs && typeof o.runs === 'object') e.runs = Object.fromEntries(Object.entries(o.runs).filter(([k, v]) => ['arch', 'min', 'max'].includes(k) && v));
      if (Array.isArray(o.only)) e.only = o.only.filter((x) => ID.test(x));
      await writeAtomic(join(dataRoot, 'apps-local', 'catalogue.json'), `${JSON.stringify(list, null, 2)}\n`, 0o644);
      changed();
      return e;
    }],
    ['DELETE', /^programs\/(.+)$/, async (req, m) => {
      const file = basename(decodeURIComponent(m[1]));
      const list = (await readPrograms(dataRoot)).filter((x) => x.file !== file);
      await writeAtomic(join(dataRoot, 'apps-local', 'catalogue.json'), `${JSON.stringify(list, null, 2)}\n`, 0o644);
      await rm(join(dataRoot, 'apps-local', file), { force: true });
      changed();
      return { ok: true };
    }],
    ['GET', /^music$/, async () => {
      const dir = await musicDir();
      return { songs: await Promise.all(tracksIn(dir).map(async (f) => ({ file: relative(dir, f), bytes: (await stat(f).catch(() => null))?.size ?? 0 }))) };
    }],
    ['POST', /^music\/upload$/, async (req, m, url) => {
      if (!isTrack(url.searchParams.get('name') ?? '')) throw Object.assign(new Error('a song is .mp3, .ogg, .opus, .flac, .wav or .m4a'), { status: 400 });
      const up = await setup.receive(url.searchParams.get('name'), req, { kind: 'file', maxBytes: 512 * MB });
      const dir = await musicDir();
      await mkdir(dir, { recursive: true });
      await rename(join(dataRoot, 'uploads', up.file), join(dir, up.file));
      return { file: up.file, bytes: up.bytes };
    }],
    ['DELETE', /^music\/(.+)$/, async (req, m) => {
      const dir = await musicDir();
      const file = resolve(dir, decodeURIComponent(m[1]));
      if (!file.startsWith(dir + sep) || !isTrack(file)) throw Object.assign(new Error('no such song'), { status: 404 });
      await rm(file, { force: true });
      return { ok: true };
    }],
  ];

  return async function handle(req, res, url) {
    const path = url.pathname.replace(/^\/api\//, '');
    const route = routes.find(([method, re]) => method === req.method && re.test(path));
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(JSON.stringify(obj));
    };
    if (!route) return send(404, { error: 'not found' });
    try {
      const out = await route[2](req, route[1].exec(path), url);
      if (out?.__file) {
        const b = await readFile(out.__file);
        res.writeHead(200, { 'Content-Type': out.type, 'Cache-Control': 'max-age=60', 'X-Content-Type-Options': 'nosniff' });
        return res.end(b);
      }
      send(200, out);
    } catch (e) {
      send(e.status ?? (e.code === 'ENOENT' ? 404 : 400), { error: e.message });
    }
  };
}
