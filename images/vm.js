import { mkdir, readFile, rm, copyFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openSync, constants as C } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadProfiles } from '../core/profiles.js';
import { qemuArgv } from '../core/qemu.js';
import { hostPaths, makeDirs, bwrap, toolPath, runtimeRoot } from '../core/sandbox.js';
import { hostLauncher } from '../core/launch.js';
import { VMCtl } from '../core/vmctl.js';
import { charKeys } from '../core/keys.js';
import { Disk } from '../core/disk.js';
import { ensureFifo } from '../core/audio.js';

export const ROOT = new URL('../', import.meta.url).pathname;
export const DATA = process.env.VMSTREAM_DATA || join(ROOT, 'data');
const CONNECT = 'socat - UNIX-CONNECT:{path}';
const run = promisify(execFile);

export async function idlePriority(unit) {
  await run('systemctl', ['--user', 'set-property', '--runtime', unit, 'CPUWeight=idle', 'IOWeight=1']).catch(() => {});
  const cg = (await run('systemctl', ['--user', 'show', '-p', 'ControlGroup', '--value', unit]).catch(() => ({ stdout: '' }))).stdout.trim();
  if (!cg) return 0;
  const tids = (await readFile(`/sys/fs/cgroup${cg}/cgroup.threads`, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  if (!tids.length) return 0;
  await run('renice', ['-n', '19', '-p', ...tids]).catch(() => {});
  await run('ionice', ['-c', '3', '-p', ...tids]).catch(() => {});
  return tids.length;
}

export async function profile(os) {
  const p = (await loadProfiles(join(ROOT, 'config/guests.js')))[os];
  if (!p) throw new Error(`no profile for ${os}`);
  return p;
}

export function buildPaths(os) {
  const runRoot = join(runtimeRoot(), 'build', os);
  const hp = hostPaths(join(DATA, os), 'build', 1, runRoot);
  return { ...hp, run: join(runRoot, 'vm'), apps: join(runRoot, 'apps'), iso: join(DATA, 'iso') };
}

export class Frame {
  constructor(w, h, rgb) { Object.assign(this, { w, h, rgb }); }

  static parse(buf) {
    const head = buf.toString('latin1', 0, 64).match(/^P6\s+(\d+)\s+(\d+)\s+255\s/);
    if (!head) throw new Error('not a PPM');
    return new Frame(Number(head[1]), Number(head[2]), buf.subarray(head[0].length));
  }

  px(x, y) { const i = (y * this.w + x) * 3; return [this.rgb[i], this.rgb[i + 1], this.rgb[i + 2]]; }

  share(box, color, tol = 24) {
    const [x0, y0, bw, bh] = this.#box(box);
    let n = 0;
    for (let y = y0; y < y0 + bh; y++) {
      for (let x = x0; x < x0 + bw; x++) {
        const i = (y * this.w + x) * 3;
        if (Math.abs(this.rgb[i] - color[0]) <= tol && Math.abs(this.rgb[i + 1] - color[1]) <= tol && Math.abs(this.rgb[i + 2] - color[2]) <= tol) n++;
      }
    }
    return n / (bw * bh);
  }

  diff(other, box = [0, 0, 1, 1]) {
    if (!other || other.w !== this.w || other.h !== this.h) return Infinity;
    const [x0, y0, bw, bh] = this.#box(box);
    let n = 0;
    for (let y = y0; y < y0 + bh; y++) {
      let i = (y * this.w + x0) * 3;
      for (let x = 0; x < bw; x++, i += 3) {
        if (this.rgb[i] !== other.rgb[i] || this.rgb[i + 1] !== other.rgb[i + 1] || this.rgb[i + 2] !== other.rgb[i + 2]) n++;
      }
    }
    return n;
  }

  palette(box = [0, 0, 1, 1], top = 5) {
    const [x0, y0, bw, bh] = this.#box(box);
    const m = new Map();
    for (let y = y0; y < y0 + bh; y++) for (let x = x0; x < x0 + bw; x++) {
      const i = (y * this.w + x) * 3;
      const k = `${this.rgb[i]},${this.rgb[i + 1]},${this.rgb[i + 2]}`;
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return [...m].sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, n]) => [k.split(',').map(Number), +(n / (bw * bh)).toFixed(3)]);
  }

  #box(box) {
    const frac = box.every((v) => v <= 1);
    const [x, y, w, h] = frac ? [box[0] * this.w, box[1] * this.h, box[2] * this.w, box[3] * this.h].map(Math.round) : box;
    return [Math.max(0, x), Math.max(0, y), Math.max(1, Math.min(w, this.w - x)), Math.max(1, Math.min(h, this.h - y))];
  }
}

export class BuildVm {
  constructor({ os, p, extra = [], binds = [], log = console.log }) {
    Object.assign(this, { os, p, extra, binds, log });
    this.hp = buildPaths(os);
    this.seq = 0;
    this.launcher = hostLauncher({ prefix: `vmstream-build-${os}` });
    this.started = null;
  }

  get disk() { return join(this.hp.data, 'run.qcow2'); }

  async prepare({ size }) {
    await makeDirs(this.hp);
    const disk = new Disk();
    if (size && !await disk.exists(this.disk)) await disk.create(this.disk, size);
  }

  argv() {
    const q = [...qemuArgv(this.p, 1, { connect: CONNECT }), ...this.extra];
    q[q.indexOf('-name') + 1] = `vmstream-build-${this.os}`;
    const a = bwrap(q, this.hp, this.pathEnv);
    a.splice(a.indexOf('--'), 0, ...this.binds);
    return a;
  }

  async start() {
    for (const f of ['qmp.sock', 'vnc.sock']) await rm(join(this.hp.run, f), { force: true });
    this.audio ??= drainAudio(this.hp.run);
    this.pathEnv ??= await toolPath('qemu-system-x86_64', 'socat');
    if (await this.launcher.isActive(1)) throw new Error(`${this.launcher.unit(1)} is already running`);
    this.handle = await this.launcher.start({ vm: 1, os: this.os, profile: this.p, argv: this.argv() });
    this.vm = new VMCtl(`build-${this.os}`, join(this.hp.run, 'qmp.sock'), this.p.size, this.p.pointer);
    await this.vm.connect(20_000);
    await idlePriority(this.launcher.unit(1));
    this.started = Date.now();
    this.log(`${this.os}: QEMU up (${this.launcher.unit(1)})`);
  }

  async exited(timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (!await this.launcher.isActive(1)) { this.vm?.close(); this.vm = null; return; }
      await sleep(500);
    }
    throw new Error(`${this.os}: QEMU still running after ${timeoutMs / 1000} s`);
  }

  async stop() {
    if (this.vm) {
      await this.vm.quit().catch(() => {});
      this.vm.close();
      this.vm = null;
    }
    const h = this.launcher.handle(1);
    const end = Date.now() + 15_000;
    while (await this.launcher.isActive(1)) {
      if (Date.now() > end) { await h.kill(); break; }
      await sleep(200);
    }
  }

  async frame() {
    await this.vm.cmd('screendump', { filename: '/vm/.frame.ppm', format: 'ppm' });
    return Frame.parse(await readFile(join(this.hp.data, '.frame.ppm')));
  }

  async shot(name) {
    const file = `${String(++this.seq).padStart(2, '0')}-${name}.png`;
    await this.vm.screendump(`/vm/${file}`);
    this.log(`${this.os}: checkpoint ${file} (${((Date.now() - this.started) / 1000).toFixed(0)} s)`);
    return join(this.hp.data, file);
  }

  async waitFor(what, test, { timeoutMs = 120_000, everyMs = 1000 } = {}) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const f = await this.frame();
      if (await test(f)) return f;
      if (Date.now() > end) {
        await this.shot(`timeout-${what.replace(/\W+/g, '-')}`).catch(() => {});
        throw new Error(`${this.os}: no "${what}" after ${timeoutMs / 1000} s`);
      }
      await sleep(everyMs);
    }
  }

  async settle(what, { quietMs = 3000, timeoutMs = 120_000, box, tolerance = 0, from = null, also = () => true } = {}) {
    let last = null, since = Date.now(), moved = from === null;
    return this.waitFor(what, async (f) => {
      if (!moved && f.diff(from, box) > tolerance) moved = true;
      if (f.diff(last, box) > tolerance) { last = f; since = Date.now(); return false; }
      return moved && Date.now() - since >= quietMs && await also(f);
    }, { timeoutMs, everyMs: 500 });
  }

  async written() {
    const stats = await this.vm.cmd('query-blockstats');
    return stats.reduce((n, s) => n + (s.stats?.wr_bytes ?? 0), 0);
  }

  async press(...keys) {
    await this.vm.combo(keys);
    await sleep(120);
  }

  async type(text, { perKeyMs = 30 } = {}) {
    for (const ch of text) {
      const keys = charKeys(ch);
      if (!keys) throw new Error(`can't type ${JSON.stringify(ch)}`);
      await this.vm.combo(keys, 20);
      await sleep(perKeyMs);
    }
  }

  async click(x, y) { await this.vm.click(x, y); await sleep(300); }
}

function drainAudio(runDir) {
  const path = join(runDir, 'audio.fifo');
  ensureFifo(path);
  const sock = new net.Socket({ fd: openSync(path, C.O_RDWR | C.O_NONBLOCK), readable: true, writable: false });
  sock.on('data', () => {});
  sock.on('error', () => {});
  sock.unref();
  return { close: () => sock.destroy() };
}

export async function keep(src, dstDir) {
  await mkdir(dstDir, { recursive: true });
  await copyFile(src, join(dstDir, src.split('/').pop()));
}
