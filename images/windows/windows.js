import { rm, mkdir, rename, stat, copyFile, readFile } from 'node:fs/promises';
import { openSync, constants as C } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { BuildVm, buildPaths, profile, ROOT, DATA, Frame } from '../vm.js';
import { liveTable, versionNumber } from '../../config/systems.js';
import { qemuArgv } from '../../core/qemu.js';
import { hostPaths, makeDirs, bwrap, runtimeRoot } from '../../core/sandbox.js';
import { Disk } from '../../core/disk.js';
import { ensureFifo } from '../../core/audio.js';
import { writeIso } from './isowriter.js';
import { answerFiles, MODE } from './answer.js';
import { ReportServer } from './report.js';

const run = promisify(execFile);
const CONNECT = 'socat - UNIX-CONNECT:{path}';
export const HELPER_EXE = join(ROOT, 'guest', 'windows', 'vmhelper.exe');
const HELPER_SERIAL = ['-chardev', 'socket,id=helper,path=/run/vm/helper.sock,server=on,wait=off', '-serial', 'chardev:helper'];
export const REPORT_SERIAL = ['-chardev', 'socket,id=report,path=/run/vm/report.sock,server=on,wait=off', '-serial', 'chardev:report'];
const hasHelperSerial = (q) => q.some((a) => /(^|,)id=helper(,|$)/.test(a));

export function installOf(s) {
  if (s?.family !== 'windows' || versionNumber(s.version) < 6 || !s.install?.iso) return undefined;
  const v = versionNumber(s.version);
  return { iso: s.install.iso, sha256: s.install.sha256 ?? null, disk: v >= 6.02 ? '40G' : '24G', installMinutes: 120, keyPage: v < 6.01 };
}
export const SYSTEMS = liveTable(installOf);
export const isoPathOf = (os, sys) => join(DATA, sys.iso.includes('/') ? sys.iso : join(os, sys.iso));

const onKeyPage = (f) => f.w === 800 && f.h === 600
  && f.share([130, 236, 208, 58], [255, 226, 80], 40) > 0.15 && f.share([130, 330, 236, 16], [255, 255, 255], 0) > 0.9;

async function skipKeyPage(vm, log) {
  const t = Date.now();
  await vm.waitFor('the product key page', onKeyPage, { timeoutMs: 10 * 60_000, everyMs: 2000 });
  await vm.shot('key-page');
  const before = await vm.written();
  for (let tries = 1; tries <= 3; tries++) {
    await vm.press('l_alt', 'n');
    await sleep(4000);
    await vm.press('right');
    await vm.press('enter');
    const end = Date.now() + 60_000;
    while (Date.now() < end) {
      if (await vm.written() - before > 16 * 1048576) {
        log(`${vm.os}: past the product key page (${since(t)} s, ${tries} tries)`);
        return { atS: since(t), tries };
      }
      await sleep(2000);
    }
    await vm.shot(`key-page-try${tries}`).catch(() => {});
  }
  throw new Error(`${vm.os}: Setup did not get past the product key page`);
}

export function sealProblems(facts) {
  const problems = [];
  if (facts.uac !== '0x1') problems.push(`UAC is ${facts.uac ?? 'unknown'}, not on`);
  const acl = facts.helperacl ?? '';
  if (!/S-1-5-32-545|BUILTIN\\Users/.test(acl) || /Users:\(OI\)\(CI\)\((?!RX\))|Authenticated Users|Everyone/.test(acl)) {
    problems.push(`C:\\vmhelper is not locked to SYSTEM and Administrators: ${acl || 'no ACL reported'}`);
  }
  return problems;
}

const mb = (n) => Math.round(n / 1048576);
const since = (t0) => Math.round((Date.now() - t0) / 1000);

async function allocated(path) { const s = await stat(path); return s.blocks * 512; }

export function looksLikeDesktop(f) {
  if (f.w !== MODE[0] || f.h !== MODE[1]) return false;
  const sum = (i) => f.rgb[i] + f.rgb[i + 1] + f.rgb[i + 2];
  let dark = 0, bar = 0, above = 0;
  for (let i = (f.h - 24) * f.w * 3; i < f.rgb.length; i += 3) { const s = sum(i); bar += s; if (s < 240) dark++; }
  for (let i = (f.h - 70) * f.w * 3; i < (f.h - 50) * f.w * 3; i += 3) above += sum(i);
  bar /= 24 * f.w;
  above /= 20 * f.w;
  const notBlack = f.share([0, 0, 1, 0.9], [0, 0, 0], 8) < 0.9;
  return dark / (24 * f.w) > 0.6 && above > bar + 100 && notBlack;
}

export function drainAudio(runDir) {
  const path = join(runDir, 'audio.fifo');
  ensureFifo(path);
  const sock = new net.Socket({ fd: openSync(path, C.O_RDWR | C.O_NONBLOCK), readable: true, writable: false });
  const buckets = [];
  let carry = Buffer.alloc(0), last = 0;
  const d = {
    bytes: 0,
    close: () => sock.destroy(),
    window(t0, t1 = Date.now()) {
      const bs = buckets.filter((b) => b.t >= t0 - 100 && b.t <= t1);
      const peak = Math.max(0, ...bs.map((b) => b.peak));
      let loud = bs.filter((b) => b.peak > peak * 0.9 && peak > 0);
      if (loud.length > 4) loud = loud.slice(1, -1);
      const frames = loud.reduce((n, b) => n + b.frames, 0);
      return {
        frames: bs.reduce((n, b) => n + b.frames, 0),
        peakDbfs: peak ? +(20 * Math.log10(peak / 32768)).toFixed(1) : null,
        loudMs: Math.round(frames / 48),
        hz: frames ? Math.round(loud.reduce((n, b) => n + b.zc, 0) / 2 / (frames / 48000)) : null,
      };
    },
  };
  sock.on('data', (b) => {
    d.bytes += b.length;
    if (b.length >= 44 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE') b = b.subarray(44);
    if (carry.length) b = Buffer.concat([carry, b]);
    const n = b.length - (b.length % 4);
    carry = Buffer.from(b.subarray(n));
    let peak = 0, zc = 0;
    for (let i = 0; i < n; i += 4) {
      const s = b.readInt16LE(i);
      if (Math.abs(s) > peak) peak = Math.abs(s);
      if ((s >= 0) !== (last >= 0)) zc++;
      last = s;
    }
    const t = Math.floor(Date.now() / 100) * 100;
    const cur = buckets.at(-1);
    if (cur?.t === t) { cur.peak = Math.max(cur.peak, peak); cur.zc += zc; cur.frames += n / 4; } else {
      buckets.push({ t, peak, zc, frames: n / 4 });
      if (buckets.length > 72_000) buckets.shift();
    }
  });
  sock.on('error', () => {});
  return d;
}

class WindowsVm extends BuildVm {
  async start() {
    this.audio ??= drainAudio(this.hp.run);
    await super.start();
  }

  async stop() {
    await super.stop();
    this.audio?.close();
    this.audio = null;
  }
}

export function askHelper(path, request, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const c = net.connect(path);
    let buf = '';
    const done = (v) => { clearTimeout(t); c.destroy(); resolve(v); };
    const t = setTimeout(() => done(null), timeoutMs);
    c.on('error', () => done(null));
    c.on('connect', () => c.write(`${request}\n`));
    c.on('data', (d) => {
      buf += d.toString('utf8');
      const i = buf.indexOf('\n');
      if (i >= 0) done(buf.slice(0, i).replace(/\r$/, ''));
    });
  });
}

async function helperUntil(path, request, ok, timeoutMs) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    last = await askHelper(path, request);
    if (last !== null && ok(last)) return last;
    await sleep(2000);
  }
  return last;
}

export class ProofVm extends WindowsVm {
  constructor({ os, p, log, root, shotDir, seq, extra = [], runName = `${os}-proof`, mapArgv = (q) => q }) {
    super({ os, p, log });
    this.hp = hostPaths(root, os, 1, join(runtimeRoot(), 'build', runName));
    this.incoming = false;
    this.shotDir = shotDir;
    this.seq = seq;
    this.extra = extra;
    this.mapArgv = mapArgv;
  }

  get disk() { return join(this.hp.data, 'run.qcow2'); }

  argv() {
    const q = this.mapArgv(qemuArgv(this.p, 1, { connect: CONNECT, incoming: this.incoming }));
    q[q.indexOf('-name') + 1] = `vmstream-build-${this.os}`;
    const own = q.find((a) => /(^|,)id=helper(,|$)/.test(a));
    if (!own) q.push(...HELPER_SERIAL);
    q.push(...this.extra);
    const inside = (own ?? HELPER_SERIAL[1]).match(/(?:^|,)path=([^,]+)/)[1];
    this.helperSock = inside.startsWith('/run/vm/') ? join(this.hp.run, inside.slice('/run/vm/'.length)) : null;
    return bwrap(q, this.hp, this.pathEnv);
  }

  async helper({ timeoutMs = 3 * 60_000, find = true } = {}) {
    if (!this.helperSock) return { error: 'no helper socket in the run dir' };
    const t = Date.now();
    const ping = await helperUntil(this.helperSock, 'PING', (r) => r.startsWith('PONG'), timeoutMs);
    const out = { ping, afterS: since(t) };
    if (find && ping?.startsWith('PONG')) out.find = await helperUntil(this.helperSock, 'FIND Start', (r) => r.startsWith('BOX'), 30_000);
    this.log(`${this.os}: helper PING -> ${JSON.stringify(ping)}${find ? `, FIND Start -> ${JSON.stringify(out.find)}` : ''}`);
    return out;
  }

  async shot(name) {
    const file = `${String(++this.seq).padStart(2, '0')}-${name}.png`;
    await this.vm.screendump(`/vm/state/${file}`);
    await copyFile(join(this.hp.data, 'state', file), join(this.shotDir, file));
    this.log(`${this.os}: checkpoint ${file} (${since(this.started)} s)`);
  }
}

export async function build(os, { log = console.log, check, replace = false, extraQemu = [], keepProof = false, proofRun = true, started = () => {}, stopper = () => {} } = {}) {
  const sys = SYSTEMS[os];
  if (!sys) throw new Error(`no Windows build for ${os}; one of ${Object.keys(SYSTEMS).join(', ')}`);
  const isoPath = isoPathOf(os, sys);
  const outDir = join(DATA, os);
  const base = join(outDir, 'base.qcow2');
  const had = await stat(base).then(() => true, () => false);
  if (!replace && had) throw new Error(`${base} exists; pass --replace to build a new one`);
  if (check && sys.sha256) {
    log(`${os}: checking ${sys.iso}`);
    await check(isoPath, 'sha256', sys.sha256);
  }
  const p = await profile(os);
  const buildDir = join(outDir, 'build');
  await rm(buildDir, { recursive: true, force: true });
  await mkdir(buildDir, { recursive: true });
  const result = { os };
  const t0 = Date.now();

  const helper = await readFile(HELPER_EXE);
  const helperHash = { sha256: createHash('sha256').update(helper).digest('hex'), sha1: createHash('sha1').update(helper).digest('hex') };
  log(`${os}: vmhelper.exe sha256 ${helperHash.sha256}`);
  const answers = answerFiles(os, { helper });
  await writeIso(join(buildDir, 'answer.iso'), answers, { volume: 'VMSTREAM_ANSWERS' });

  const vm = new WindowsVm({
    os, p, log,
    extra: [
      '-drive', 'file=/iso/install.iso,media=cdrom,if=ide,index=2,readonly=on,format=raw',
      '-drive', 'file=/vm/answer.iso,media=cdrom,if=ide,index=3,readonly=on,format=raw',
      '-boot', 'once=d',
      ...(hasHelperSerial(qemuArgv(p, 1, { connect: CONNECT })) ? [] : HELPER_SERIAL),
      ...REPORT_SERIAL,
      ...extraQemu,
    ],
    binds: ['--ro-bind', isoPath, '/iso/install.iso'],
  });
  await vm.prepare({ size: sys.disk });
  const report = new ReportServer(join(buildPaths(os).apps, '21.sock'));
  await report.listen();
  report.on('connection', () => log(`${os}: the guest connected to the apps port`));
  let reboots = 0;
  let stopped = false;
  stopper(async () => { stopped = true; await vm.stop(); });
  try {
    await vm.start();
    started(vm.hp.run);
    report.attachSerial(join(vm.hp.run, 'report.sock'));
    vm.vm.qmp.on('event', (e) => {
      if (e.event === 'RESET') { reboots++; log(`${os}: reboot ${reboots} (${since(vm.started)} s)`); }
      else if (e.event === 'SHUTDOWN') log(`${os}: guest shut down (${since(vm.started)} s)`);
    });
    await vm.shot('start');
    if (sys.keyPage) result.keyPage = await skipKeyPage(vm, log);
    const deadline = Date.now() + sys.installMinutes * 60_000;
    let lastShot = Date.now(), lastReboots = 0, rebootAt = 0;
    let state = null;
    const reported = report.wait().then(() => 'reported');
    while (!state) {
      const r = await Promise.race([reported, sleep(5000).then(() => null)]);
      if (r) { state = r; break; }
      if (stopped) throw new Error(`${os}: stopped`);
      if (!await vm.launcher.isActive(1)) { vm.vm?.close(); vm.vm = null; state = 'exited'; break; }
      if (Date.now() > deadline) throw new Error(`${os}: setup did not finish in ${sys.installMinutes} min`);
      if (reboots !== lastReboots) { lastReboots = reboots; rebootAt = Date.now(); }
      const due = (rebootAt && Date.now() - rebootAt > 45_000) || Date.now() - lastShot > 4 * 60_000;
      if (due && vm.vm) {
        rebootAt = 0;
        lastShot = Date.now();
        await vm.shot(`install-${String(Math.round((Date.now() - vm.started) / 60000)).padStart(2, '0')}min`).catch(() => {});
      }
    }
    if (state === 'exited' && !report.done) {
      throw new Error(`${os}: the guest shut down without reporting on COM2 (${report.connections} connections to the apps port)`);
    }
    result.report = report.facts;
    result.appsPortConnections = report.connections;
    const problems = sealProblems(report.facts);
    if (problems.length) throw new Error(`${os}: not sealing this image: ${problems.join('; ')}`);
    const got = (report.facts.helpersha ?? '').toLowerCase();
    result.helperSha256 = helperHash.sha256;
    result.helperInGuest = [
      report.facts.helpersame === 'yes' ? 'same bytes as the disc' : null,
      got === helperHash.sha256 ? 'sha256 matches' : got === helperHash.sha1 ? 'sha1 matches' : null,
    ].filter(Boolean).join(', ') || 'unchecked';
    if (report.facts.helpersame === 'no' || (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(got) && !result.helperInGuest.includes('matches'))) {
      throw new Error(`${os}: C:\\vmhelper\\vmhelper.exe in the guest is not ${helperHash.sha256} (${JSON.stringify(report.facts)})`);
    }
    const screen = vm.vm ? await vm.frame().catch(() => null) : null;
    if (screen) result.screen = `${screen.w}x${screen.h}`;
    result.audioBytes = vm.audio?.bytes ?? 0;
    log(`${os}: report ${JSON.stringify(report.facts)}`);
    if (vm.vm) await vm.shot('reported').catch(() => {});
    await (state === 'exited' ? Promise.resolve() : vm.exited(10 * 60_000));
    result.installS = since(vm.started);
    result.reboots = reboots;
    log(`${os}: installed in ${result.installS} s with ${reboots} reboots`);
  } finally {
    await report.close();
    await vm.stop();
  }

  const raw = await allocated(vm.disk);
  const part = join(outDir, 'base.qcow2.part');
  const out = had ? join(outDir, 'base.qcow2.new') : base;
  await run('qemu-img', ['convert', '-O', 'qcow2', vm.disk, part]);
  await rename(part, out);
  await rm(vm.disk, { force: true });
  result.baseBytes = await allocated(out);
  result.installedBytes = raw;
  log(`${os}: ${had ? 'base.qcow2.new' : 'base.qcow2'} ${mb(result.baseBytes)} MB allocated (${mb(raw)} MB before compacting), ${sys.disk} virtual`);

  if (proofRun) result.proof = await proof(os, p, { log, buildDir, seq: vm.seq, keep: keepProof, image: out });
  if (had) log(`${os}: next, with ${os} running on no VM: node images/swapbase.mjs ${os}, then bin/vmstream base ${os}`);
  result.totalS = since(t0);
  return result;
}

export async function proof(os, p, { log = console.log, buildDir, seq = 50, keep = false, image = join(DATA, os, 'base.qcow2') } = {}) {
  const root = join(DATA, os, 'build', 'proof');
  const dir = join(root, os);
  await rm(root, { recursive: true, force: true });
  const disk = new Disk();
  const out = {};
  let vm = new ProofVm({ os, p, log, root, shotDir: buildDir, seq });
  await makeDirs(vm.hp);
  await disk.clone(image, join(dir, 'base.qcow2'));
  await disk.overlay(join(dir, 'run.qcow2'), 'base.qcow2');
  const events = [];
  const listen = (v) => v.vm.qmp.on('event', (e) => events.push({ ...e, at: e.timestamp.seconds * 1000 + e.timestamp.microseconds / 1000 }));
  const desktop = async (what, timeoutMs = 10 * 60_000) => {
    const t = Date.now();
    await vm.settle(what, { quietMs: 15_000, timeoutMs, tolerance: 2000, also: (f) => looksLikeDesktop(f) });
    return since(t) - 15;
  };
  try {
    await vm.start();
    listen(vm);
    out.bootS = await desktop('boot-desktop');
    await vm.shot('proof-desktop');
    log(`${os}: desktop ${out.bootS} s after power on`);
    out.helper = await vm.helper();
    if (!out.helper.find?.startsWith('BOX')) await vm.shot('proof-helper').catch(() => {});

    const cur = (await vm.vm.cmd('query-block')).find((b) => b.inserted)?.inserted['node-name'];
    await disk.overlay(join(dir, 'state', 'ov1.qcow2'), '../run.qcow2');
    events.length = 0;
    const s0 = Date.now();
    await vm.vm.snapshot('/vm/state/snap1.mig', '/vm/state/ov1.qcow2', 'ov1');
    out.snapshotS = +((Date.now() - s0) / 1000).toFixed(1);
    const stopE = events.find((e) => e.event === 'STOP'), resumeE = events.find((e) => e.event === 'RESUME');
    out.snapshotPauseMs = stopE && resumeE ? +(resumeE.at - stopE.at).toFixed(1) : null;
    await disk.clone(join(dir, 'run.qcow2'), join(dir, 'state', 'snap1.qcow2'));
    await disk.rebase(join(dir, 'state', 'snap1.qcow2'), '../base.qcow2');
    await vm.vm.commitDown('ov1', cur);
    await disk.remove(join(dir, 'state', 'ov1.qcow2'));
    out.snapshotRamMB = mb(await allocated(join(dir, 'state', 'snap1.mig')));
    out.chain = await vm.vm.chain();
    if ((await vm.vm.status()) !== 'running') throw new Error('not running after the snapshot');
    log(`${os}: live snapshot in ${out.snapshotS} s, guest paused ${out.snapshotPauseMs} ms, RAM file ${out.snapshotRamMB} MB`);
    await vm.shot('proof-after-snapshot');

    const before = await vm.frame();
    const h0 = Date.now();
    await vm.vm.hibernate('/vm/state/hib.mig');
    out.hibernateS = +((Date.now() - h0) / 1000).toFixed(1);
    out.hibernateMB = mb(await allocated(join(dir, 'state', 'hib.mig')));
    await vm.stop();
    vm = new ProofVm({ os, p, log, root, shotDir: buildDir, seq: vm.seq });
    vm.incoming = true;
    await vm.start();
    const r0 = Date.now();
    await vm.vm.resumeFrom('/vm/state/hib.mig');
    out.resumeS = +((Date.now() - r0) / 1000).toFixed(1);
    if ((await vm.vm.status()) !== 'running') throw new Error('not running after resume');
    await sleep(3000);
    const after = await vm.frame();
    out.resumedPixelsChanged = after.diff(before);
    await vm.shot('proof-resumed');
    out.helperAfterResume = (await vm.helper({ timeoutMs: 20_000, find: false })).ping;
    log(`${os}: hibernated in ${out.hibernateS} s (${out.hibernateMB} MB), resumed in ${out.resumeS} s, ${out.resumedPixelsChanged} pixels differ`);
    await vm.stop();

    await disk.remove(join(dir, 'run.qcow2'), join(dir, 'state', 'hib.mig'));
    await disk.clone(join(dir, 'state', 'snap1.qcow2'), join(dir, 'run.qcow2'));
    await disk.rebase(join(dir, 'run.qcow2'), 'base.qcow2');
    vm = new ProofVm({ os, p, log, root, shotDir: buildDir, seq: vm.seq });
    vm.incoming = true;
    await vm.start();
    const x0 = Date.now();
    await vm.vm.resumeFrom('/vm/state/snap1.mig');
    out.restoreS = +((Date.now() - x0) / 1000).toFixed(1);
    await sleep(3000);
    const restored = await vm.frame();
    if ((await vm.vm.status()) !== 'running' || !looksLikeDesktop(restored)) throw new Error('the restored snapshot is not at the desktop');
    await vm.shot('proof-restored');
    log(`${os}: snapshot restored in ${out.restoreS} s`);
    out.helperAfterRestore = (await vm.helper({ timeoutMs: 20_000, find: false })).ping;
    await sleep(120_000);
    await vm.shot('proof-2min-later');
  } finally {
    await vm.stop().catch(() => {});
    if (!keep) await rm(root, { recursive: true, force: true });
  }
  return out;
}

export { Frame };
