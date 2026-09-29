import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { access, constants, mkdtemp, rm } from 'node:fs/promises';
import { openSync, closeSync, writeSync, readSync, constants as C } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AudioMix, AudioMixThread, mixInto } from '../../core/audio.js';
import { loadProfiles } from '../../core/profiles.js';
import { qemuArgv, audioArgv } from '../../core/qemu.js';
import { hostPaths, makeDirs, bwrap, toolPath } from '../../core/sandbox.js';
import { VMCtl } from '../../core/vmctl.js';

const ROOT = new URL('../../', import.meta.url).pathname;
const profiles = await loadProfiles(join(ROOT, 'config/guests.js'));
const peak = (b) => { let p = 0; for (let i = 0; i + 1 < b.length; i += 2) p = Math.max(p, Math.abs(b.readInt16LE(i))); return p; };
const pcm = (...samples) => { const b = Buffer.alloc(samples.length * 2); samples.forEach((s, i) => b.writeInt16LE(s, i * 2)); return b; };

test('every system has an output-only sound card and no host audio at all', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(profiles).map(([os, p]) => [os, p.audio])),
    { vista: 'ac97', xp: 'ac97', win98: 'sb16', win10: 'hda', templeos: 'pcspk', android: 'hda', tinycore: 'hda', ubuntu: 'hda', minecraft: 'hda', sm64: 'hda' });
  for (const p of Object.values(profiles)) {
    const a = qemuArgv(p, 1, { connect: 'socat - UNIX-CONNECT:{path}' }).join(' ');
    if (p.audio !== 'none') assert.match(a, /-audiodev wav,id=snd0,path=\/run\/vm\/audio\.fifo,/);
    else assert.match(a, /-audio none/);
    assert.doesNotMatch(a, /pipewire|pulse|pa,|alsa|hda-duplex|hda-micro/, `${p.os}: nothing that can reach host audio or capture`);
    if (p.audio === 'usb') assert.match(a, /-device usb-audio,audiodev=snd0/); else assert.doesNotMatch(a, /usb-audio/);
  }
  assert.deepEqual(audioArgv('none'), [[], ['-audio', 'none']]);
  assert.match(qemuArgv(profiles.templeos, 1, { connect: 'x {path}' }).join(' '), /-machine pc,accel=kvm,pcspk-audiodev=snd0/);
});

test('the mix adds the guests up, clips, skips the WAV header, and is silence when they are quiet', async (t) => {
  const acc = pcm(30000, -30000, 100, 0);
  mixInto(acc, pcm(10000, -10000, 1, 0));
  assert.deepEqual([0, 1, 2, 3].map((i) => acc.readInt16LE(i * 2)), [32767, -32768, 101, 0]);

  const dir = await mkdtemp(join(tmpdir(), 'vmstream-audio-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mix = new AudioMix({ out: join(dir, 'mix.pcm'), prebufferMs: 0 });
  t.after(() => mix.close());
  mix.attach(1, join(dir, 'vm1.fifo'));
  mix.attach(2, join(dir, 'vm2.fifo'));
  const w1 = openSync(join(dir, 'vm1.fifo'), C.O_WRONLY | C.O_NONBLOCK);
  const w2 = openSync(join(dir, 'vm2.fifo'), C.O_WRONLY | C.O_NONBLOCK);
  const header = Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVEfmt '), Buffer.alloc(28)]);
  writeSync(w1, Buffer.concat([header, pcm(1000, 1000, 2000, 2000)]));
  writeSync(w2, pcm(5, 5));
  await sleep(50);
  const out = mix.mixFrames(4);
  assert.deepEqual([...Array(8)].map((_, i) => out.readInt16LE(i * 2)), [1005, 1005, 2000, 2000, 0, 0, 0, 0]);
  closeSync(w1);
  closeSync(w2);

  mix.start();
  await sleep(100);
  const r = openSync(join(dir, 'mix.pcm'), C.O_RDONLY | C.O_NONBLOCK);
  t.after(() => closeSync(r));
  await sleep(300);
  const got = Buffer.alloc(1 << 16);
  const n = readSync(r, got);
  assert.ok(n >= 48000 * 4 * 0.15 && n <= 48000 * 4 * 0.45, `about 300 ms of silence, got ${n} bytes`);
  assert.equal(n % 4, 0);
});

test('each guest keeps a little in hand, never falls far behind, and its frames stay whole', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-audio-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mix = new AudioMix({ out: join(dir, 'mix.pcm'), prebufferMs: 30, maxMs: 120 });
  t.after(() => mix.close());
  mix.attach(1, join(dir, 'vm1.fifo'));
  const w = openSync(join(dir, 'vm1.fifo'), C.O_WRONLY | C.O_NONBLOCK);
  t.after(() => closeSync(w));
  const frames = (n, l) => { const b = Buffer.alloc(n * 4); for (let i = 0; i < n; i++) { b.writeInt16LE(l, i * 4); b.writeInt16LE(l / 2, i * 4 + 2); } return b; };
  const header = Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVEfmt '), Buffer.alloc(28)]);
  writeSync(w, header.subarray(0, 5));
  await sleep(20);
  writeSync(w, Buffer.concat([header.subarray(5), frames(480, 100)]));
  await sleep(30);
  assert.equal(peak(mix.mixFrames(960)), 0, 'waits for 30 ms in hand');
  const lot = Buffer.concat([frames(480, 100), frames(18720, 200)]);
  writeSync(w, lot.subarray(0, 4001));
  writeSync(w, lot.subarray(4001));
  await sleep(50);
  const out = mix.mixFrames(1440);
  for (let i = 0; i < 1440; i++) assert.equal(out.readInt16LE(i * 4), 2 * out.readInt16LE(i * 4 + 2), `frame ${i} whole`);
  assert.equal(out.readInt16LE(0), 200, 'the oldest went, the newest stayed');
  assert.equal(peak(mix.mixFrames(960)), 0, 'nothing more was kept: ran dry, waits again');
});

const GUEST = `
const fs = require('fs');
const [path, ms] = process.argv.slice(1);
const fd = fs.openSync(path, 'w');
const chunk = Buffer.alloc(960 * 4);
for (let i = 0; i < 960; i++) { chunk.writeInt16LE(4000, i * 4); chunk.writeInt16LE(2000, i * 4 + 2); }
const t0 = performance.now();
let n = 0, worst = 0;
(function next() {
  const due = Math.floor((performance.now() - t0) / 20);
  while (n <= due && n * 20 < Number(ms)) {
    const a = performance.now();
    fs.writeSync(fd, chunk);
    worst = Math.max(worst, performance.now() - a);
    n++;
  }
  if (n * 20 < Number(ms)) setTimeout(next, 5);
  else { console.log(JSON.stringify({ worst })); fs.closeSync(fd); }
})();
`;
const LISTENER = `
const fs = require('fs');
const [path, ms] = process.argv.slice(1);
const fd = fs.openSync(path, 'r');
const t0 = Date.now();
const all = [];
const buf = Buffer.alloc(1 << 16);
while (Date.now() - t0 < Number(ms)) { const k = fs.readSync(fd, buf); if (k <= 0) break; all.push(Buffer.from(buf.subarray(0, k))); }
const pcm = Buffer.concat(all);
const win = 4800 * 4, peaks = [];
let whole = true;
for (let i = 0; i + win <= pcm.length; i += win) {
  let p = 0;
  for (let k = i; k < i + win; k += 4) {
    const l = pcm.readInt16LE(k), r = pcm.readInt16LE(k + 2);
    if (l !== 2 * r) whole = false;
    p = Math.max(p, Math.abs(l));
  }
  peaks.push(p);
}
console.log(JSON.stringify({ bytes: pcm.length, peaks, whole }));
`;
const run = (src, ...args) => {
  const p = spawn(process.execPath, ['-e', src, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  return new Promise((ok) => p.on('close', () => ok(JSON.parse(out))));
};

test("the mixer runs on its own thread: core's main thread stalling 2 s holds up neither a guest nor the mix", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-audio-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mix = new AudioMixThread({ out: join(dir, 'mix.pcm') });
  t.after(() => mix.close());
  mix.attach(1, join(dir, 'vm1.fifo'));
  mix.start();
  const listener = run(LISTENER, join(dir, 'mix.pcm'), '3500');
  await sleep(200);
  const guest = run(GUEST, join(dir, 'vm1.fifo'), '3000');
  await sleep(600);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  const [g, l] = await Promise.all([guest, listener]);
  assert.ok(g.worst < 100, `the guest never waited on its FIFO: longest write ${Math.round(g.worst)} ms`);
  assert.ok(l.whole, 'frames whole');
  const during = l.peaks.slice(5, 30);
  assert.ok(during.every((p) => p === 4000), `no gap: ${l.peaks.join(' ')}`);
});

const canBoot = await access('/dev/kvm', constants.W_OK).then(() => true, () => false) &&
  (() => { try { execFileSync('sh', ['-c', 'command -v bwrap && command -v qemu-img && command -v socat && command -v mkfifo'], { stdio: 'ignore' }); return true; } catch { return false; } })();

async function boot(t, p) {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-snd-'));
  const hp = hostPaths(join(dir, 'data'), p.os, 1, join(dir, 'run'));
  await makeDirs(hp);
  execFileSync('qemu-img', ['create', '-q', '-f', 'qcow2', join(hp.data, 'run.qcow2'), '64M']);
  const mix = new AudioMix({ out: join(dir, 'mix.pcm') });
  mix.attach(1, join(hp.run, 'audio.fifo'));
  const argv = bwrap(qemuArgv({ ...p, memoryMb: 128, lan: false }, 1, { connect: 'socat - UNIX-CONNECT:{path}' }), hp, await toolPath('qemu-system-x86_64', 'socat'));
  const proc = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  proc.stderr.on('data', (d) => { err += d; });
  proc.unref();
  const vm = new VMCtl('snd', join(hp.run, 'qmp.sock'), p.size, p.pointer);
  t.after(async () => {
    await Promise.race([vm.quit().catch(() => {}), sleep(2000)]);
    vm.close();
    proc.kill('SIGKILL');
    mix.close();
    await rm(dir, { recursive: true, force: true });
  });
  await vm.connect(10_000).catch((e) => { throw new Error(`${e.message}: ${err}`); });
  return { vm, mix, err: () => err, run: hp.run };
}

for (const os of ['vista', 'win10', 'xp', 'win98'].filter((o) => profiles[o].audio !== 'none')) {
  test(`${os}: QEMU takes its ${profiles[os].audio} card with the FIFO backend`, { skip: !canBoot && 'needs KVM, bwrap, qemu-img, socat', timeout: 30_000 }, async (t) => {
    const { vm, err } = await boot(t, profiles[os]);
    assert.equal(await vm.status(), 'running', err());
    const tree = await vm.cmd('human-monitor-command', { 'command-line': 'info qtree' });
    const want = { hda: 'hda-output', usb: 'usb-audio', ac97: 'AC97', sb16: 'sb16' }[profiles[os].audio];
    assert.ok(tree.includes(`dev: ${want}`), `${want} is there`);
  });
}

test('android: its guest helper is on COM1 of the q35 LPC bus, ttyS0 to Linux', { skip: !canBoot && 'needs KVM, bwrap, qemu-img, socat', timeout: 30_000 }, async (t) => {
  const { vm, err, run } = await boot(t, profiles.android);
  assert.equal(await vm.status(), 'running', err());
  const tree = await vm.cmd('human-monitor-command', { 'command-line': 'info qtree' });
  const serial = tree.split(/\n(?=\s*dev: )/).filter((b) => /dev: isa-serial/.test(b));
  assert.equal(serial.length, 1, 'one ISA serial port');
  assert.match(serial[0], /iobase = 1016 \(0x3f8\)/, 'at COM1');
  assert.match(serial[0], /index = 0/);
  const { connect } = await import('node:net');
  const sock = connect(join(run, 'helper.sock'));
  t.after(() => sock.destroy());
  let got = '';
  sock.on('data', (d) => { got += d; });
  await new Promise((ok, no) => { sock.once('connect', ok); sock.once('error', no); });
  for (const b of [0x4f, 0x4b, 0x0a]) await vm.cmd('human-monitor-command', { 'command-line': `o/b 0x3f8 ${b}` });
  await sleep(200);
  assert.equal(got, 'OK\n');
});

test('templeos: a PC speaker tone comes out of the mix', { skip: !canBoot && 'needs KVM, bwrap, qemu-img, socat', timeout: 30_000 }, async (t) => {
  const { vm, mix, err } = await boot(t, profiles.templeos);
  assert.equal(await vm.status(), 'running', err());
  const hmp = (c) => vm.cmd('human-monitor-command', { 'command-line': c });
  for (const c of ['o/b 0x43 0xb6', 'o/b 0x42 0xa9', 'o/b 0x42 0x04', 'o/b 0x61 0x03']) await hmp(c);
  await sleep(600);
  await hmp('o/b 0x61 0x00');
  const sound = mix.mixFrames(48000 * 0.4);
  let peak = 0;
  for (let i = 0; i < sound.length; i += 2) peak = Math.max(peak, Math.abs(sound.readInt16LE(i)));
  assert.ok(peak > 1000, `the tone arrived, peak ${peak}`);
});
