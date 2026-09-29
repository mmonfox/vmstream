import { join, dirname, basename } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';
import { EventEmitter } from 'node:events';

export class FakeDisk {
  files = new Map();
  ops = [];
  freeBytes = 1024 ** 4;
  failClone = false;

  #op(...a) { this.ops.push(a.join(' ')); }
  put(path, entry = {}) { this.files.set(path, { bytes: 1024 ** 2, ...entry }); }
  async create(path) { this.#op('create', path); this.put(path); }
  async overlay(path, backing) { this.#op('overlay', path, backing); this.put(path, { backing }); }
  async rebase(path, backing) {
    this.#op('rebase', path, backing);
    if (!this.files.has(path)) throw new Error(`rebase: no ${path}`);
    this.files.get(path).backing = backing;
  }
  async backing(path) { return this.files.get(path)?.backing ?? null; }
  async commit(path) { this.#op('commit', path); if (!this.files.has(path)) throw new Error(`commit: no ${path}`); }
  async clone(src, dst) {
    this.#op('clone', src, dst);
    if (this.failClone) throw new Error('reflink copy failed');
    if (!this.files.has(src)) throw new Error(`clone: no ${src}`);
    this.files.set(dst, { ...this.files.get(src), from: src });
  }
  async probeReflink() {}
  async copyOut(src, dst) {
    this.#op('copyOut', src, dst);
    if (!this.files.has(src)) throw new Error(`copyOut: no ${src}`);
    this.files.set(dst, { ...this.files.get(src) });
  }
  async move(src, dst) {
    this.#op('move', src, dst);
    if (!this.files.has(src)) throw new Error(`move: no ${src}`);
    this.files.set(dst, this.files.get(src));
    this.files.delete(src);
  }
  async remove(...paths) { for (const p of paths) if (p && this.files.delete(p)) this.#op('remove', p); }
  async exists(path) { return this.files.has(path); }
  async size(path) { return this.files.get(path)?.bytes ?? 0; }
  async free() { return this.freeBytes; }
  async list(dir) { return [...this.files.keys()].filter((p) => dirname(p) === dir).map((p) => basename(p)); }
  async writeJson(path, value) { this.#op('json', path); this.put(path, { bytes: 20, json: structuredClone(value) }); }
  async readJson(path) { return structuredClone(this.files.get(path)?.json ?? null); }
  async read(path) { return this.files.get(path)?.data ?? null; }
  async identity(path) {
    const f = this.files.get(path);
    return f ? `${f.bytes}:${f.gen ?? 0}` : null;
  }
}

const DESKTOP = { vista: [14, 78, 70], xp: [36, 94, 196], win98: [0, 128, 128], win10: [10, 56, 140], templeos: [236, 236, 236], android: [40, 60, 150] };

export class FakeLauncher {
  started = [];
  procs = {};
  active = {};

  constructor({ screens = null } = {}) {
    this.screens = screens;
  }

  memoryMax = {};
  async isActive(vm) { return Boolean(this.active[vm]); }
  async setMemoryMax(vm, bytes) { this.memoryMax[vm] = bytes; }
  handle(vm) { return (this.procs[vm] ??= this.#proc(vm)).handle; }
  async start({ vm, os, profile, argv }) {
    this.started.push({ vm, os, argv });
    const proc = this.#proc(vm);
    this.procs[vm] = proc;
    if (this.screens) {
      const { FakeVnc } = await import('../stage/fakevnc.js');
      const [w, h] = profile?.size ?? [1024, 768];
      proc.screen = new FakeVnc({ w, h, bg: DESKTOP[os] ?? DESKTOP.vista, name: `VM${vm} ${os}` });
      const path = join(this.screens, `vm${vm}`, 'vnc.sock');
      mkdirSync(dirname(path), { recursive: true });
      await proc.screen.listen(path);
    }
    return proc.handle;
  }
  #proc(vm) {
    let exit;
    const proc = { screen: null };
    const exited = new Promise((r) => {
      exit = (x) => {
        this.active[vm] = false;
        proc.screen?.close();
        r(x);
      };
    });
    return Object.assign(proc, { exit, handle: { exited, kill: async () => exit('killed') } });
  }
}

const host = (dataDir, p, stageDir = null) => (stageDir && p.startsWith('/run/stage/') ? join(stageDir, p.slice('/run/stage/'.length)) : join(dataDir, p.replace(/^\/vm\//, '')));

export class FakeStates {
  kept = new Map();
  calls = [];
  up = true;
  failPut = false;
  bytesEach = 100 * 1024 ** 2;

  constructor({ disk, stageRoot }) { Object.assign(this, { disk, stageRoot }); }
  #down() { if (!this.up) throw new Error('the state store did not answer'); }
  async ping() { return this.up; }
  async put(key, rel, { durable = false } = {}) {
    this.calls.push(['put', key, rel, ...(durable ? ['durable'] : [])]);
    this.#down();
    const file = join(this.stageRoot, rel);
    if (!this.disk.files.has(file)) throw new Error(`state store: no ${rel}`);
    if (this.failPut) throw new Error('state store: put failed');
    this.kept.set(key, { bytes: this.bytesEach });
    await this.disk.remove(file);
    return { size: this.bytesEach };
  }
  async get(key, rel) {
    this.calls.push(['get', key, rel]);
    this.#down();
    if (!this.kept.has(key)) throw new Error(`state store: no state ${key}`);
    this.disk.put(join(this.stageRoot, rel));
    return {};
  }
  async drop(key) { this.calls.push(['drop', key]); this.#down(); return { dropped: this.kept.delete(key) }; }
  async copy(from, to) {
    this.calls.push(['copy', from, to]);
    this.#down();
    if (!this.kept.has(from)) throw new Error(`state store: no state ${from}`);
    this.kept.set(to, { ...this.kept.get(from) });
    return {};
  }
  async list() { this.#down(); return { states: [...this.kept.keys()].map((key) => ({ key })) }; }
  async stats() { this.#down(); return { states: this.kept.size, bytes: [...this.kept.values()].reduce((a, x) => a + x.bytes, 0) }; }
}

export function screenPng(screen, w = 200) {
  const h = Math.round((w * screen.h) / screen.w);
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const sy = Math.floor((y * screen.h) / h);
    for (let x = 0; x < w; x++) {
      const i = (sy * screen.w + Math.floor((x * screen.w) / w)) * 3;
      raw.set(screen.px.subarray(i, i + 3), y * (w * 3 + 1) + 1 + x * 3);
    }
  }
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    td.copy(out, 4);
    out.writeUInt32BE(crc32(td), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

export class FakeVmctl {
  calls = [];
  qmp = new EventEmitter();
  pos = [512, 384];
  top;
  failCommit = 0;
  failResume = false;
  failSnapshot = false;
  #down = false;
  #depth = 0;

  constructor({ disk, launcher, dataRoot, profile, vm, at = null }) {
    Object.assign(this, { disk, launcher, dataDir: join(dataRoot, profile.os), profile, vm, at });
    this.top = '/vm/run.qcow2';
    if (profile.size) this.pos = [Math.floor(profile.size[0] / 2), Math.floor(profile.size[1] / 2)];
    if (at) this.pos = [...at];
    this.known = profile.pointer !== 'ps2' || Boolean(at);
  }

  pointerState() { return { pos: this.known ? [...this.pos] : null }; }
  placePointer(pos) {
    this.#c('placePointer', pos);
    this.known = this.profile.pointer !== 'ps2' || Boolean(pos);
    if (pos) this.pos = [...pos];
  }

  get screen() { return this.launcher.procs[this.vm]?.screen ?? null; }

  #c(...a) { if (!this.#depth) this.calls.push(a); }
  async #inner(fn) {
    this.#depth += 1;
    try { await fn(); } finally { this.#depth -= 1; }
  }
  #paint(r) {
    const s = this.screen;
    if (s) s.fill(this.pos[0] - r, this.pos[1] - r, r * 2, r * 2, this.vm === 1 ? [250, 200, 40] : [60, 200, 250]);
  }

  async connect() { this.#c('connect'); }
  close() { this.qmp.emit('close'); }
  async status() { return 'running'; }
  async cmd(name, args) {
    this.#c('cmd', name, args);
    if (name === 'query-block') return [{ inserted: { 'node-name': this.top === '/vm/run.qcow2' ? 'run-node' : `node:${this.top}` } }];
    if (name === 'query-name') return { name: `vmstream-vm${this.vm}-${this.name ?? this.profile.os}` };
    if (name === 'query-named-block-nodes') return [{ drv: 'qcow2', file: '/vm/run.qcow2', 'node-name': 'run-node' }, { drv: 'qcow2', file: this.top, 'node-name': 'ov-node' }];
    return {};
  }
  async chain() { return this.top === '/vm/run.qcow2' ? ['/vm/run.qcow2', '/vm/base.qcow2'] : [this.top, '/vm/run.qcow2', '/vm/base.qcow2']; }
  async snapshot(state, overlay, node) {
    this.#c('snapshot', state, overlay, node);
    if (!this.disk.files.has(host(this.dataDir, overlay, this.stageDir))) throw new Error('snapshot: the overlay must exist first');
    if (this.failSnapshot) throw new Error('snapshot: migration failed');
    this.disk.put(host(this.dataDir, state, this.stageDir));
    this.top = overlay;
    return 'run-node';
  }
  async commitDown(top, base) {
    this.#c('commitDown', top, base);
    if (this.failCommit > 0) { this.failCommit -= 1; throw new Error('commit: job failed'); }
    this.top = '/vm/run.qcow2';
  }
  async screendump(path) {
    this.#c('screendump', path);
    const file = host(this.dataDir, path, this.stageDir);
    this.disk.put(file, { bytes: 1000 });
    if (this.screen) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, screenPng(this.screen));
    }
  }
  failHibernate = false;
  async hibernate(path) {
    this.#c('hibernate', path);
    if (this.failHibernate) throw new Error('hibernate failed');
    this.disk.put(host(this.dataDir, path, this.stageDir));
  }
  async stop() { this.#c('stop'); }
  async cont() { this.#c('cont'); }
  async resumeFrom(path) {
    this.#c('resumeFrom', path);
    if (this.failResume) throw new Error('resume failed');
    if (!this.disk.files.has(host(this.dataDir, path, this.stageDir))) throw new Error(`no state file ${path}`);
  }
  async quit() { this.#c('quit'); this.launcher.procs[this.vm]?.exit(0); }
  async reset() { this.#c('reset'); }
  async key(k, down) { this.#c('key', k, down); }
  async combo(keys) { this.#c('combo', ...keys); }
  async button(name, down) {
    this.#c('button', name, down);
    this.#down = down && name === 'left';
    if (this.#down) this.#paint(5);
  }
  async click(x, y, b = 'left', n = 1) {
    this.#c('click', x, y, b, n);
    await this.#inner(async () => {
      await this.move(x, y);
      for (let i = 0; i < n; i++) { await this.button(b, true); await this.button(b, false); }
    });
  }
  async drag(x1, y1, x2, y2) {
    this.#c('drag', x1, y1, x2, y2);
    await this.#inner(async () => {
      await this.move(x1, y1);
      await this.button('left', true);
      for (let i = 1; i <= 30; i++) await this.move(Math.round(x1 + ((x2 - x1) * i) / 30), Math.round(y1 + ((y2 - y1) * i) / 30));
      await this.button('left', false);
    });
  }
  async hold(x, y, b = 'left', ms = 800) {
    this.#c('hold', x, y, b, ms);
    await this.#inner(async () => {
      await this.move(x, y);
      await this.button(b, true);
      await this.button(b, false);
    });
  }
  async dragPath(points) {
    this.#c('dragPath', points.length);
    await this.#inner(async () => {
      await this.move(points[0][0], points[0][1]);
      await this.button('left', true);
      for (const [x, y] of points.slice(1)) await this.move(x, y);
      await this.button('left', false);
    });
  }
  async move(x, y) {
    this.#c('move', x, y);
    this.pos = [x, y];
    this.known = true;
    if (this.#down) this.#paint(3);
  }
  async scroll(n) { this.#c('scroll', n); }
}

export function fakeGuests({ dataRoot, runRoot, systems }) {
  const disk = new FakeDisk();
  for (const os of systems) disk.put(join(dataRoot, os, 'base.qcow2'));
  const launcher = new FakeLauncher({ screens: runRoot });
  const makeVmctl = (path, profile, vm, at) => new FakeVmctl({ disk, launcher, dataRoot, profile, vm, at });
  return { disk, launcher, makeVmctl };
}
