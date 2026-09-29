import { join, basename, extname } from 'node:path';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { mkdir, rename, rm, stat, readFile, writeFile, readdir, open, copyFile, chmod } from 'node:fs/promises';
import { ovmfVars } from '../core/qemu.js';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { systemInfo, programInfo } from './detect.js';
import { Image, files } from './iso.js';
import { ID, systemOf, listSystems, forget, ROOT, versionNumber } from '../config/systems.js';
import { hardware } from '../config/hardware.js';
import { charKeys } from '../core/keys.js';

const run = promisify(execFile);
const ANDROID_PARAMS = 'video=1024x768 HWACCEL=0 VIRT_WIFI=0 SETUPWIZARD=0';
const STILL_MS = 30_000;

const HOME_LINE = `printf '\\033[44m\\033[2J'; until [ "$(getprop sys.boot_completed)" = 1 ]; do sleep 1; done; `
  + 'h=$(cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.HOME'
  + ` | grep / | grep -v FallbackHome | sed '/launcher3/!s/^/~/' | sort | head -n 1 | tr -d '~ '); `
  + `cmd package set-home-activity $h && input keyevent 3 && printf '\\033[47m\\033[2J'\n`;
const BLUE = [0, 0, 170], GREY = [170, 170, 170];
const share = (f, [r, g, b]) => {
  let n = 0;
  for (let i = 0; i < f.rgb.length; i += 3) if (f.rgb[i] === r && f.rgb[i + 1] === g && f.rgb[i + 2] === b) n++;
  return n / (f.rgb.length / 3);
};
const colours = (f) => {
  let n = 0;
  for (let i = 0; i < f.rgb.length; i += 3) if (Math.max(f.rgb[i], f.rgb[i + 1], f.rgb[i + 2]) - Math.min(f.rgb[i], f.rgb[i + 1], f.rgb[i + 2]) > 60) n++;
  return n;
};

export async function androidHome({ slot, screen }) {
  const until = async (test, ms) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (test(await screen())) return true;
      await sleep(1000);
    }
    return false;
  };
  if (!await until((f) => colours(f) > 200, 10 * 60_000)) return false;
  const c = slot.vmctl;
  await c.combo(['l_alt', 'f1'], 120);
  await sleep(1000);
  for (const ch of HOME_LINE) await c.combo(charKeys(ch), 20);
  const ok = await until((f) => share(f, BLUE) > 0.8 || share(f, GREY) > 0.8, 10_000)
    && await until((f) => share(f, GREY) > 0.8, 3 * 60_000);
  await c.combo(['l_alt', 'f7'], 120);
  return ok;
}

export const PRODUCT_KEY = /^[A-Z0-9]{5}(-[A-Z0-9]{5}){4}$/;
export function winntSif(key = '') {
  const k = String(key).trim().toUpperCase();
  return `[Data]
AutoPartition=1
MsDosInitiated="0"
UnattendedInstall="Yes"
AutomaticUpdates=No

[Unattended]
UnattendMode=${PRODUCT_KEY.test(k) ? 'FullUnattended' : 'DefaultHide'}
OemSkipEula=Yes
OemPreinstall=No
TargetPath=\\WINDOWS
Repartition=Yes
UnattendSwitch=Yes
WaitForReboot=No
DriverSigningPolicy=Ignore
NonDriverSigningPolicy=Ignore

[GuiUnattended]
AdminPassword=*
EncryptedAdminPassword=No
AutoLogon=Yes
AutoLogonCount=9999
OEMSkipRegional=1
OemSkipWelcome=1
TimeZone=85

[UserData]
${PRODUCT_KEY.test(k) ? `ProductKey="${k}"\n` : ''}FullName="Player"
OrgName=""
ComputerName=VMSTREAM

[Display]
BitsPerPel=16
Xresolution=1024
YResolution=768

[Identification]
JoinWorkgroup=WORKGROUP

[Networking]
InstallDefaultComponents=Yes
`.replaceAll('\n', '\r\n');
}

export const slug = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '').replace(/^[^a-z]+/, '').slice(0, 20);

const PACKED = { '.gz': ['gzip', '-dc'], '.bz2': ['bzip2', '-dc'], '.xz': ['xz', '-dc', '-T0'] };

export class Setup {
  constructor({ dataRoot, log = () => {}, running = () => new Set(), tools = {}, ended = () => {} }) {
    Object.assign(this, { dataRoot, log, running, tools, ended });
    this.job = null;
    this.waiters = null;
  }

  get uploads() { return join(this.dataRoot, 'uploads'); }

  status() {
    const j = this.job;
    if (!j) return null;
    return { id: j.id, how: j.how, phase: j.phase, say: j.say, since: j.since, live: Boolean(j.vnc), auto: j.auto, error: j.error, lines: j.lines.slice(-8), done: j.phase === 'done' || j.phase === 'failed' };
  }

  vncPath() { return this.job?.vnc ? join(this.job.vnc, 'vnc.sock') : null; }

  #say(phase, say) {
    const j = this.job;
    Object.assign(j, { phase, say, since: Date.now() });
    j.lines.push(`${new Date().toISOString().slice(11, 19)} ${say}`);
    this.log(`setup ${j.id}: ${say}`);
  }

  async receive(name, body, { kind = 'system', maxBytes = 64 * 1024 ** 3 } = {}) {
    const safe = basename(String(name ?? '')).replace(/[^\w.+-]+/g, '_').replace(/^[^A-Za-z0-9]+/, '').slice(0, 100);
    if (!safe) throw new Error('a file needs a name');
    await mkdir(this.uploads, { recursive: true });
    const dest = join(this.uploads, safe);
    const part = `${dest}.part`;
    const fh = await open(part, 'w', 0o600);
    let n = 0;
    try {
      for await (const chunk of body) {
        n += chunk.length;
        if (n > maxBytes) throw new Error('too big');
        await fh.write(chunk);
      }
    } catch (e) {
      await fh.close();
      await rm(part, { force: true });
      throw e;
    }
    await fh.close();
    await rename(part, dest);
    if (kind === 'system' && PACKED[extname(safe).toLowerCase()]) {
      const file = await this.#unpack(safe, maxBytes);
      return { file, bytes: n, ...await this.inspect(file) };
    }
    return { file: safe, bytes: n, ...(kind === 'system' ? await this.inspect(safe) : {}) };
  }

  async #unpack(name, maxBytes) {
    const src = join(this.uploads, name);
    const out = src.slice(0, -extname(name).length);
    const [cmd, ...args] = PACKED[extname(name).toLowerCase()];
    const child = spawn(cmd, [...args, src], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '', n = 0;
    child.stderr.on('data', (d) => { err = (err + d).slice(-300); });
    const exited = new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve); });
    try {
      await pipeline(child.stdout, async function* (chunks) {
        for await (const c of chunks) { if ((n += c.length) > maxBytes) throw new Error('too big once unpacked'); yield c; }
      }, createWriteStream(`${out}.part`, { mode: 0o600 }));
      const code = await exited;
      if (code !== 0) throw new Error(`couldn't unpack ${name}: ${err.trim() || `${cmd} failed (${code})`}`);
      await rename(`${out}.part`, out);
    } catch (e) {
      child.kill();
      await rm(`${out}.part`, { force: true });
      throw e;
    } finally {
      await rm(src, { force: true });
    }
    return basename(out);
  }

  async download(source) {
    this.fetches ??= new Map();
    if (this.fetches.get(source.file)?.state === 'getting') return;
    const f = { id: source.id, file: source.file, label: source.label, got: 0, total: 0, state: 'getting', error: null };
    this.fetches.set(source.file, f);
    await mkdir(this.uploads, { recursive: true });
    const part = join(this.uploads, `${source.file}.part`);
    (async () => {
      const r = await fetch(source.url, { redirect: 'follow', signal: AbortSignal.timeout(6 * 3600_000) });
      if (!r.ok) throw new Error(`${new URL(source.url).host}: ${r.status}`);
      f.total = Number(r.headers.get('content-length')) || 0;
      const hash = createHash('sha256');
      const fh = await open(part, 'w', 0o600);
      try {
        for await (const chunk of r.body) { hash.update(chunk); await fh.write(chunk); f.got += chunk.length; }
      } finally { await fh.close(); }
      if (hash.digest('hex') !== source.sha256) throw new Error('its SHA-256 is not the one pinned: thrown away');
      await rename(part, join(this.uploads, source.file));
      f.state = 'done';
      this.log(`setup: downloaded ${source.file}`);
    })().catch(async (e) => { f.state = 'failed'; f.error = e.message; await rm(part, { force: true }); this.log(`setup: download of ${source.file} failed: ${e.message}`); });
  }

  downloads() {
    for (const [file, f] of this.fetches ?? []) if (f.state === 'done' && !existsSync(join(this.uploads, file))) this.fetches.delete(file);
    return [...(this.fetches?.values() ?? [])].map((f) => ({ ...f }));
  }

  async inspect(file) {
    const path = join(this.uploads, basename(file));
    const info = await systemInfo(path);
    if (info.type !== 'system') return { info };
    const taken = new Set(listSystems(this.dataRoot).map((s) => s.id));
    let id = slug(info.names.word && /^[a-z]/.test(info.names.word) ? info.names.word : info.names.label) || 'system';
    if (/^\d/.test(info.names.word ?? '')) id = slug(info.names.aliases?.[0] ?? info.names.label);
    for (let i = 2; taken.has(id); i++) id = `${id.replace(/\d+$/, '')}${i}`;
    return { info, id, memoryMb: hardware(info).memoryMb ?? 1024 };
  }

  async create(o) {
    if (this.busy()) throw new Error(`${this.job.id} is being set up; wait for it, or stop it`);
    const id = String(o.id ?? '');
    if (!ID.test(id) || id.includes('@')) throw new Error('the id must be lowercase letters and digits, starting with a letter');
    if (systemOf(id, this.dataRoot)) throw new Error(`there is a system called ${id} already`);
    const src = join(this.uploads, basename(String(o.file ?? '')));
    await stat(src);
    const { info } = await this.inspect(o.file);
    const d = { ...info, ...pick(o, ['family', 'version', 'arch', 'how']) };
    const names = { ...(info.names ?? {}), ...pick(o, ['label', 'word']) };
    const dir = join(this.dataRoot, id);
    await mkdir(dir, { recursive: true });
    const sys = {
      label: names.label ?? id, short: names.short, word: names.word && !systemOf(names.word, this.dataRoot) ? names.word : id,
      aliases: (names.aliases ?? []).filter((a) => a !== id), icon: names.icon, kind: 'desktop',
      family: d.family ?? 'other', version: d.version ?? '', arch: d.arch ?? 'x86_64', distro: d.distro || undefined,
      vm: { ...(o.memoryMb ? { memoryMb: Number(o.memoryMb) } : {}) },
    };
    const words = new Set(listSystems(this.dataRoot).flatMap((s) => [s.word, ...s.aliases]));
    if (words.has(sys.word)) sys.word = id;
    sys.aliases = sys.aliases.filter((a) => !words.has(a));
    try {
      if (d.how === 'live') {
        await rename(src, join(dir, 'live.iso'));
        sys.vm.cdrom = 'live.iso';
        if (d.family === 'android') {
          const img = await Image.open(join(dir, 'live.iso'));
          try {
            const fs = await files(img);
            for (const f of ['kernel', 'initrd.img']) await writeFile(join(dir, f), await fs.read(f, 256 * 1048576));
          } finally { await img.close(); }
          sys.vm.boot = { kernel: 'kernel', initrd: 'initrd.img', append: `root=/dev/ram0 quiet ${ANDROID_PARAMS}` };
        }
      } else if (d.how === 'install' || d.how === 'hand') {
        await rename(src, join(dir, 'install.iso'));
        const v = versionNumber(d.version);
        if (d.how === 'hand' && d.family === 'windows' && v >= 5 && v < 6) {
          await mkdir(join(dir, 'answer'), { recursive: true });
          await writeFile(join(dir, 'answer', 'WINNT.SIF'), winntSif(o.productKey), { mode: 0o600 });
        }
        sys.install = { iso: 'install.iso', ...(d.install?.image && { image: d.install.image }) };
        if (d.how === 'install') sys.vm.helper = true;
      } else if (d.how === 'disk') {
        this.job = { id, how: d.how, phase: 'copying', say: '', since: Date.now(), vnc: null, auto: true, error: null, lines: [] };
        this.#say('copying', 'turning the disk image into its base');
        await run('qemu-img', ['convert', '-O', 'qcow2', src, join(dir, 'base.qcow2')]);
        await rm(src, { force: true });
      } else throw new Error(`no way to set up '${d.how}'`);
      if (hardware(d).firmware === 'uefi') { await copyFile(ovmfVars(), join(dir, 'efivars.fd')); await chmod(join(dir, 'efivars.fd'), 0o644); }
      for (const k of Object.keys(sys)) if (sys[k] === undefined) delete sys[k];
      sys.setup = { how: d.how, from: basename(o.file), at: new Date().toISOString().slice(0, 10) };
      await writeFile(join(dir, 'system.json'), `${JSON.stringify(sys, null, 2)}\n`);
    } catch (e) {
      for (const f of ['live.iso', 'install.iso']) await rename(join(dir, f), src).catch(() => {});
      await rm(dir, { recursive: true, force: true });
      if (this.job?.id === id && this.job.phase === 'copying') { this.job.error = e.message; this.#say('failed', e.message); }
      throw e;
    }
    forget();
    this.start(id, d.how);
    return { id };
  }

  busy() { return Boolean(this.job && !['done', 'failed'].includes(this.job.phase)); }

  async packFile(pack, n, body) {
    const need = pack.image?.needs?.[n];
    if (!need) throw new Error('no such file to give');
    const up = await this.receive(`${pack.id}-need-${n}`, body, { kind: 'file', maxBytes: 1024 ** 3 });
    const tmp = join(this.uploads, up.file);
    for (const algo of ['sha256', 'sha1']) {
      if (!need[algo]) continue;
      const h = createHash(algo);
      for await (const c of createReadStream(tmp)) h.update(c);
      if (h.digest('hex') !== need[algo]) { await rm(tmp, { force: true }); throw new Error(`that isn't ${need.what}: its ${algo} differs`); }
    }
    const dest = join(this.dataRoot, need.file);
    await mkdir(join(dest, '..'), { recursive: true });
    await rename(tmp, dest);
    return { ok: true };
  }

  async packNeeds(pack) {
    return Promise.all((pack.image?.needs ?? []).map(async (need, n) => ({ n, what: need.what, have: await stat(join(this.dataRoot, need.file)).then(() => true, () => false) })));
  }

  buildPack(pack, { allowed = () => true } = {}) {
    if (this.busy()) throw new Error(`${this.job.id} is being set up`);
    if (!allowed(pack)) throw new Error(pack.requires === 'minecraft-account' ? 'sign in with a Microsoft account that owns Minecraft: Java Edition first' : `${pack.label} can't be built here`);
    this.job = { id: pack.id, how: 'pack', phase: 'building', say: '', since: Date.now(), vnc: null, auto: true, error: null, lines: [] };
    this.#say('building', `building ${pack.label}: this takes a while the first time`);
    (async () => {
      for (const need of await this.packNeeds(pack)) if (!need.have) throw new Error(`it needs ${need.what}`);
      await mkdir(join(this.dataRoot, pack.id), { recursive: true });
      for (const [cmd, ...raw] of pack.image?.build ?? []) {
        const args = raw.map((a) => a.replaceAll('$DATA', this.dataRoot));
        this.job.lines.push(`$ ${[cmd, ...args].join(' ')}`);
        await new Promise((resolve, reject) => {
          const child = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, VMSTREAM_DATA: this.dataRoot } });
          this.stopper = async () => child.kill('SIGTERM');
          const line = (b) => { for (const l of String(b).split('\n').filter(Boolean)) this.job.lines.push(l.slice(0, 300)); this.job.lines.splice(0, Math.max(0, this.job.lines.length - 200)); };
          child.stdout.on('data', line);
          child.stderr.on('data', line);
          child.on('error', reject);
          child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} failed (${code})`))));
        });
        if (this.cancelled) throw new Error('stopped');
      }
      await writeFile(join(this.dataRoot, pack.id, 'system.json'), `${JSON.stringify({ pack: pack.id }, null, 2)}\n`);
      forget();
      if (!pack.vm?.gpu) {
        this.#say('booting', 'starting it for its base');
        const [w, h] = pack.screen ?? [];
        const flat = (f) => f.rgb.every((v, i) => v === f.rgb[i % 3]);
        const ready = w ? async ({ screen, still }) => {
          for (const end = Date.now() + 10 * 60_000; !await screen().then((f) => f.w === w && f.h === h && !flat(f));) {
            if (Date.now() > end) throw new Error(`${pack.label} never showed its ${w}×${h} screen`);
            await sleep(1000);
          }
          await still();
        } : undefined;
        await this.tools.makeBase(pack.id, { ready, started: (runDir) => { this.job.vnc = runDir; } });
        this.job.vnc = null;
      }
    })().then(
      () => this.#say('done', `${pack.label} is ready: chat can pick it now`),
      (e) => { this.job.error = e.message; this.#say('failed', e.message); },
    ).finally(() => { this.job.vnc = null; this.ended(pack.id); });
  }

  start(id, how) {
    if (this.busy() && !(this.job.id === id && this.job.phase === 'copying')) throw new Error(`${this.job.id} is being set up`);
    if (!systemOf(id, this.dataRoot)) throw new Error(`no system called ${id}`);
    if (this.running().has(id)) throw new Error(`${id} is on stream now: switch its VM to another system first`);
    const asks = systemOf(id, this.dataRoot).family === 'android';
    this.job = { id, how, phase: 'starting', say: '', since: Date.now(), vnc: null, auto: how !== 'hand' && how !== 'edit' && !asks, error: null, lines: this.job?.id === id ? this.job.lines : [] };
    this.#waitSave();
    this.#run(id, how).then(
      () => this.#say('done', 'ready: chat can pick it now'),
      (e) => { this.job.error = e.message; this.#say('failed', e.message); },
    ).finally(() => { this.job.vnc = null; this.ended(id); });
  }

  #waitSave() {
    let resolve;
    const p = new Promise((r) => { resolve = r; });
    this.waiters = { save: p, resolve };
  }

  save() {
    if (!this.busy()) throw new Error('nothing is being set up');
    this.waiters?.resolve('save');
  }

  manual() { if (this.job) this.job.auto = false; }

  async cancel() {
    if (!this.busy()) return;
    this.cancelled = true;
    this.waiters?.resolve('cancel');
    await this.stopper?.();
  }

  async #run(id, how) {
    this.cancelled = false;
    const t = this.tools;
    const dir = join(this.dataRoot, id);
    const hasBase = await stat(join(dir, 'base.qcow2')).then(() => true, () => false);
    if (how === 'install' && !hasBase) {
      this.#say('installing', 'Windows Setup is installing it by itself (about an hour)');
      await t.buildWindows(id, { log: (m) => this.job.lines.push(m), started: (runDir) => { this.job.vnc = runDir; }, stopper: (f) => { this.stopper = f; } });
      this.job.vnc = null;
    }
    if (how === 'hand' && !hasBase) {
      const answered = await stat(join(dir, 'answer')).then(() => true, () => false);
      this.#say('installing', answered ? 'it installs by itself (type its product key if it asks); once its desktop shows, press Installed'
        : 'its installer is up: click through it in the view, then press Installed');
      await t.installByHand(id, { saved: () => this.waiters.save, started: (runDir) => { this.job.vnc = runDir; }, stopper: (f) => { this.stopper = f; }, log: (m) => this.job.lines.push(m) });
      if (this.cancelled) throw new Error('stopped');
      this.job.vnc = null;
      this.#waitSave();
      this.job.auto = false;
    }
    if ((how === 'live') && !hasBase) await run('qemu-img', ['create', '-q', '-f', 'qcow2', join(dir, 'base.qcow2'), '16G']);
    if (this.cancelled) throw new Error('stopped');
    this.#say('booting', how === 'edit' ? 'its base is up: change what you like, then press Save' : 'starting it');
    await t.makeBase(id, {
      resume: how === 'edit',
      started: (runDir) => { this.job.vnc = runDir; },
      ready: async ({ still, screen, slot }) => {
        const android = how !== 'edit' && systemOf(id, this.dataRoot)?.family === 'android';
        let asks = android;
        if (android) {
          this.#say('booting', 'starting Android; it picks its home screen by itself');
          if (await androidHome({ slot, screen }).catch(() => false)) {
            asks = false;
            this.job.auto = true;
          }
        }
        this.#say('waiting', how === 'edit' ? 'change what you like, then press Save'
          : asks ? 'when it asks for a home app, pick Launcher3 (or the first one) and Always; then press Save'
          : this.job.auto ? 'waiting for it to settle; press Save when it looks right' : 'press Save when it looks right');
        let over = false;
        const auto = (async () => {
          let enters = 0, pressedAt = 0;
          while (!over) {
            await still(enters || android ? STILL_MS : 3000);
            if (over) return 'over';
            if (!this.job.auto) { await sleep(5000); continue; }
            const f = await screen();
            const text = f.w === 720 && f.h === 400;
            if ((text || !enters) && enters < 2 && how !== 'edit' && !android) {
              await slot.vmctl.combo(['enter'], 120);
              enters++;
              pressedAt = Date.now();
              continue;
            }
            if (!text && Date.now() - pressedAt >= 20_000) return 'still';
          }
          return 'over';
        })().catch(() => (over ? 'over' : new Promise(() => {})));
        const why = await Promise.race([this.waiters.save, auto]);
        over = true;
        if (why === 'cancel') throw new Error('stopped');
        this.#say('saving', 'saving it as the base');
      },
    });
  }
}

const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined && o[k] !== '').map((k) => [k, o[k]]));

export async function addProgram(dataRoot, file, { runs, platform, folder } = {}) {
  const dir = join(dataRoot, 'apps-local');
  const path = join(dir, basename(file));
  const b = await readHead(path, 32 * 1048576);
  const info = programInfo(basename(file), b);
  const list = await readPrograms(dataRoot);
  const sha256 = createHash('sha256');
  for await (const c of createReadStream(path)) sha256.update(c);
  const entry = {
    file: basename(file), platform: platform ?? info.platform, folder: folder ?? info.folder,
    runs: runs ?? info.runs, what: info.what, added: new Date().toISOString().slice(0, 10),
    sha256: sha256.digest('hex'), size: (await stat(path)).size,
  };
  const out = [...list.filter((e) => e.file !== entry.file), entry];
  await writeFile(join(dir, 'catalogue.json'), `${JSON.stringify(out, null, 2)}\n`);
  return entry;
}

export async function readPrograms(dataRoot) {
  return JSON.parse(await readFile(join(dataRoot, 'apps-local', 'catalogue.json'), 'utf8').catch(() => '[]'));
}

async function readHead(path, cap) {
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    const buf = Buffer.alloc(Math.min(size, cap));
    await fh.read(buf, 0, buf.length, 0);
    return buf;
  } finally { await fh.close(); }
}

export async function uploads(dataRoot) {
  const dir = join(dataRoot, 'uploads');
  return (await readdir(dir).catch(() => [])).filter((f) => !f.endsWith('.part'));
}
