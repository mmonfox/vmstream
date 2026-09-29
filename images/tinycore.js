import { mkdir, readFile, rename, rm, stat, writeFile, copyFile, chmod, open } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { join, dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BuildVm, Frame, profile, DATA } from './vm.js';
import { Iso } from './iso.js';
import { SerialShell, serialArgs } from './serial.js';

const run = promisify(execFile);

export const ISO = 'TinyCore-17.1.iso';
export const ISO_SHA256 = '877f65d7e4fd2629ff06ebdd24dc982b50141fe3f8c8b0e7f01e089cec365357';
const KERNEL = '6.18.35-tinycore';
export const REPO = 'https://distro.ibiblio.org/tinycorelinux/17.x/x86/tcz';
export const EXTRA = [
  ['fluff.tcz', 65536, '18cae8ef5b01a2321a0504d6e890a103ded26da4ff119a3781d2e4ba9ea036bc'],
  ['ace-of-penguins.tcz', 241664, '5371c64e30eca252381ca5f34377d4813170f32b8b8c295b0aa8f8ec63d6931b'],
  ['libmad.tcz', 61440, '09fd39790890d66f953cfde85c3f54baaaf940c8f049f855122cf038d1488e9c'],
  ['SDL.tcz', 311296, 'aaeac5fa68a5992c30bf3eb6f23f3742bceb7f168def61dc31f07666fdb9ae2f'],
  ['libogg.tcz', 12288, 'be785ae624338843a2375625c168708db57e8d3715f785ff94689023789bde91'],
  ['libvorbis.tcz', 225280, '30d28243affe3676e187b18e8e64fc596e25a786f2076b921f5b8aac45c35c45'],
  ['sdl-sound.tcz', 94208, '95d24b670f33f89cf79255c9aacfc8c468218aca66237da2c32de04235ed4692'],
  ['lbreakout2.tcz', 2580480, '070917cc95b30742735389db9e4c7aa5f47915eaddccf7ff5254d2c9f5ba1b72'],
  [`input-joystick-${KERNEL}.tcz`, 139264, 'e36a78915635e52940883e89e31f91b5ddef80b899507da3baa387e422312563'],
  [`alsa-modules-${KERNEL}.tcz`, 2338816, '59cfc50115ab3208da964ae640cb7d1ce9c5983c80f2902a03e8ad09444df7c5'],
  ['libasound.tcz', 495616, '052ef167a5cd8d93c30e7cb910546af1a76cd356e31b6277815aab2327a0840a'],
  ['ncursesw.tcz', 258048, 'a489641801ed8a251e7a7aae553f176d4ceef4f4051b43eb022e5cdbc9b37748'],
  ['alsa.tcz', 311296, '649d85ee057683d73bb983043ad10bf2c49cc1c94789a6f9f816e0a5abcaddf7'],
].map(([name, size, sha256]) => ({ name, size, sha256 }));

export const BOOT_CODES = 'loglevel=3 tce=sda2 home=sda2 opt=sda2 xvesa=1024x768x32 noswap';
export const SYSLINUX_CFG = `DEFAULT tc
PROMPT 0
TIMEOUT 0
LABEL tc
  KERNEL /boot/vmlinuz
  INITRD /boot/core.gz
  APPEND ${BOOT_CODES}
`;

const MiB = 1048576;
const DISK_MIB = 2048;
const BOOT_START = 2048;
const BOOT_SECTORS = 64 * 2048;
const DATA_START = BOOT_START + BOOT_SECTORS;
const W = 1024, H = 768;

export const BOOTLOCAL = `#!/bin/sh

for n in /sys/class/net/eth*; do
  mac=$(cat "$n/address")
  case "$mac" in 52:54:00:77:*) ;; *) continue ;; esac
  dev=\${n##*/}
  [ -f "/var/run/udhcpc.$dev.pid" ] && kill "$(cat "/var/run/udhcpc.$dev.pid")" 2>/dev/null
  a=$(printf %d 0x$(echo "$mac" | cut -d: -f5)); b=$(printf %d 0x$(echo "$mac" | cut -d: -f6))
  [ "$a" = 0 ] && a=1; [ "$a" = 255 ] && a=254; [ "$b" = 0 ] && b=1; [ "$b" = 255 ] && b=254
  ifconfig "$dev" 169.254.$a.$b netmask 255.255.0.0 up
done

amixer -q sset Master 80% unmute 2>/dev/null
amixer -q sset PCM 90% unmute 2>/dev/null

[ -x /opt/vmstream-build.sh ] && /opt/vmstream-build.sh
`;
export const BUILD_HOOK = `#!/bin/sh
setsid sh -c 'exec sh -i </dev/ttyS0 >/dev/ttyS0 2>&1' &
`;
export const XD = `xset s off
xset s noblank
xset -dpms 2>/dev/null
xset m 1 1
`;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
export const isoName = (name) => {
  const dot = name.lastIndexOf('.');
  return `${name.slice(0, dot).toUpperCase().replace(/[^A-Z0-9]/g, '_')}.${name.slice(dot + 1).toUpperCase()}`;
};

export function cpioFiles(buf, under) {
  const out = {};
  for (let off = 0; off + 110 <= buf.length;) {
    if (buf.toString('latin1', off, off + 6) !== '070701') throw new Error(`cpio: bad header at ${off}`);
    const hex = (i) => parseInt(buf.toString('latin1', off + 6 + i * 8, off + 14 + i * 8), 16);
    const mode = hex(1), size = hex(6), nameSize = hex(11);
    const name = buf.toString('latin1', off + 110, off + 110 + nameSize - 1);
    if (name === 'TRAILER!!!') break;
    const dataAt = (off + 110 + nameSize + 3) & ~3;
    const path = name.replace(/^\.?\//, '');
    if ((mode & 0o170000) === 0o100000 && path.startsWith(`${under}/`)) out[path.slice(under.length + 1)] = { data: buf.subarray(dataAt, dataAt + size), mode: mode & 0o7777 };
    off = (dataAt + size + 3) & ~3;
  }
  return out;
}

async function syslinuxShare() {
  const { stdout } = await run('sh', ['-c', 'command -v syslinux']);
  return join(dirname(dirname(stdout.trim())), 'share', 'syslinux');
}

async function fetchExtras({ dir, log }) {
  await mkdir(dir, { recursive: true });
  for (const e of EXTRA) {
    const file = join(dir, e.name);
    let buf = await readFile(file).catch(() => null);
    if (!buf || sha256(buf) !== e.sha256) {
      const r = await fetch(`${REPO}/${e.name}`);
      if (!r.ok) throw new Error(`${e.name}: ${r.status} from ${REPO}`);
      buf = Buffer.from(await r.arrayBuffer());
      if (sha256(buf) !== e.sha256) throw new Error(`${e.name}: sha256 ${sha256(buf)}, expected ${e.sha256}`);
      await writeFile(file, buf);
      log(`tinycore: ${e.name} downloaded (${buf.length} bytes), sha256 checked`);
    }
    if (buf.length !== e.size) throw new Error(`${e.name}: ${buf.length} bytes, expected ${e.size}`);
  }
}

export async function makeDisk({ buildDir, isoPath, tczDir, out, log = () => {} }) {
  const raw = join(buildDir, 'disk.raw');
  const stage = join(buildDir, 'sda2');
  await rm(stage, { recursive: true, force: true });
  await mkdir(join(stage, 'tce', 'optional'), { recursive: true });
  await mkdir(join(stage, 'opt'), { recursive: true });
  const iso = await Iso.open(isoPath);
  let kernel, initrd;
  const onboot = [];
  try {
    kernel = await iso.file('boot/vmlinuz');
    initrd = await iso.file('boot/core.gz');
    const optional = await iso.find('cde/optional');
    const onIso = new Map((await iso.list(optional)).map((r) => [r.name, r]));
    for (const name of String(await iso.file('cde/onboot.lst')).split('\n').map((s) => s.trim()).filter(Boolean)) {
      const r = onIso.get(isoName(name));
      const md5 = onIso.get(isoName(`${name}.md5.txt`));
      if (!r || !md5) throw new Error(`${name} is in the ISO's onboot.lst but not in cde/optional`);
      await writeFile(join(stage, 'tce', 'optional', name), await iso.read(r.lba * 2048, r.size));
      await writeFile(join(stage, 'tce', 'optional', `${name}.md5.txt`), await iso.read(md5.lba * 2048, md5.size));
      onboot.push(name);
    }
  } finally {
    await iso.close();
  }
  for (const e of EXTRA) {
    const buf = await readFile(join(tczDir, e.name));
    if (sha256(buf) !== e.sha256) throw new Error(`${e.name}: sha256 changed since it was checked`);
    await writeFile(join(stage, 'tce', 'optional', e.name), buf);
    await writeFile(join(stage, 'tce', 'optional', `${e.name}.md5.txt`), `${createHash('md5').update(buf).digest('hex')}  ${e.name}\n`);
    onboot.push(e.name);
  }
  await writeFile(join(stage, 'tce', 'onboot.lst'), `${onboot.join('\n')}\n`);
  const opt = cpioFiles(gunzipSync(initrd), 'opt');
  if (!opt['bootlocal.sh'] || !opt['bootsync.sh']) throw new Error(`core.gz has no /opt/bootlocal.sh or bootsync.sh (${Object.keys(opt).join(', ')})`);
  for (const [name, f] of Object.entries(opt)) {
    await mkdir(dirname(join(stage, 'opt', name)), { recursive: true });
    await writeFile(join(stage, 'opt', name), f.data, { mode: f.mode });
  }
  await writeFile(join(stage, 'opt', 'bootlocal.sh'), BOOTLOCAL, { mode: 0o775 });
  await writeFile(join(stage, 'opt', 'vmstream-build.sh'), BUILD_HOOK, { mode: 0o755 });

  await rm(raw, { force: true });
  const fh = await open(raw, 'w');
  await fh.truncate(DISK_MIB * MiB);
  await fh.close();
  const table = `label: dos\nstart=${BOOT_START}, size=${BOOT_SECTORS}, type=e, bootable\nstart=${DATA_START}, type=83\n`;
  await new Promise((resolve, reject) => {
    const p = execFile('sfdisk', ['-q', '--no-reread', '--no-tell-kernel', raw], (e) => (e ? reject(e) : resolve()));
    p.stdin.end(table);
  });
  const share = await syslinuxShare();
  const mbr = await readFile(join(share, 'mbr.bin'));
  const d = await open(raw, 'r+');
  await d.write(mbr, 0, 440, 0);
  await d.close();
  await run('mkfs.fat', ['-F', '16', '-n', 'TCBOOT', '-h', String(BOOT_START), '--offset', String(BOOT_START), raw, String(BOOT_SECTORS / 2)]);
  const fat = `${raw}@@${BOOT_START * 512}`;
  const env = { ...process.env, MTOOLS_SKIP_CHECK: '1' };
  await run('mmd', ['-i', fat, '::/boot', '::/boot/syslinux'], { env });
  await run('syslinux', ['--offset', String(BOOT_START * 512), '--directory', '/boot/syslinux', '--install', raw]);
  for (const [name, data] of [['vmlinuz', kernel], ['core.gz', initrd]]) {
    await writeFile(join(buildDir, name), data);
    await run('mcopy', ['-i', fat, join(buildDir, name), `::/boot/${name}`], { env });
    await rm(join(buildDir, name));
  }
  await writeFile(join(buildDir, 'syslinux.cfg'), SYSLINUX_CFG);
  await run('mcopy', ['-i', fat, join(buildDir, 'syslinux.cfg'), '::/boot/syslinux/syslinux.cfg'], { env });
  await rm(join(buildDir, 'syslinux.cfg'));
  const dataKiB = (DISK_MIB * MiB - DATA_START * 512) / 1024;
  await run('mke2fs', ['-F', '-q', '-t', 'ext4', '-L', 'TCDATA', '-E', `offset=${DATA_START * 512},root_owner=0:0`, '-d', stage, raw, `${dataKiB}k`]);
  await run('qemu-img', ['convert', '-q', '-f', 'raw', '-O', 'qcow2', raw, out]);
  await rm(raw, { force: true });
  await rm(stage, { recursive: true, force: true });
  log(`tinycore: disk put together: ${onboot.length} extensions on boot, ${EXTRA.length} of them from the repo`);
  return { onboot };
}

const atDesktop = (f, ref) => f.w === W && f.h === H && f.diff(ref) < W * H * 0.01;

export async function build({ log = console.log, check } = {}) {
  const isoPath = join(DATA, 'iso', ISO);
  await check?.(isoPath, 'sha256', ISO_SHA256);
  const p = await profile('tinycore');
  const outDir = join(DATA, 'tinycore');
  const buildDir = join(outDir, 'build');
  await rm(buildDir, { recursive: true, force: true });
  await mkdir(buildDir, { recursive: true });
  const result = {};

  await fetchExtras({ dir: join(outDir, 'tcz'), log });
  result.onboot = (await makeDisk({ buildDir, isoPath, tczDir: join(outDir, 'tcz'), out: join(buildDir, 'run.qcow2'), log })).onboot.length;

  let seq = 0;
  const shellVm = () => new BuildVm({ os: 'tinycore', p, log, extra: serialArgs('/run/vm/console.sock') });
  const withShell = async (vm, fn) => {
    vm.seq = seq;
    await vm.start();
    const sh = new SerialShell(join(vm.hp.run, 'console.sock'));
    try {
      await sh.connect();
      await sh.ready(180_000);
      return await fn(sh);
    } catch (e) {
      await vm.shot('failed').catch(() => {});
      throw e;
    } finally {
      await writeFile(join(buildDir, `console-${vm.seq}.log`), sh.log).catch(() => {});
      sh.close();
      await vm.stop();
      seq = vm.seq;
    }
  };
  const powerOff = async (vm, sh) => {
    sh.write('sync; poweroff\n');
    await vm.exited(120_000);
  };
  const desktopUp = async (sh) => {
    await sh.run('n=0; until pidof Xvesa >/dev/null && pidof flwm >/dev/null && pidof wbar >/dev/null || [ $n -ge 120 ]; do sleep 1; n=$((n+1)); done; pidof Xvesa flwm wbar', { timeoutMs: 150_000 });
    const missing = (await sh.run('for e in $(cat /mnt/sda2/tce/onboot.lst); do [ -e /usr/local/tce.installed/${e%.tcz} ] || echo $e; done', { check: false })).out.trim();
    if (missing) throw new Error(`tinycore: not loaded: ${missing.split('\n').join(', ')}`);
  };

  {
    const vm = shellVm();
    await vm.prepare({});
    await withShell(vm, async (sh) => {
      log(`tinycore: first boot, kernel line: ${(await sh.run('cat /proc/cmdline')).out.trim()}`);
      await desktopUp(sh);
      await sh.run('chown -R root:root /mnt/sda2/opt && chmod 775 /mnt/sda2/opt && chown -R tc:staff /mnt/sda2/tce && chgrp staff /mnt/sda2/opt && chmod g+w /mnt/sda2/opt');
      await sh.run(`mkdir -p /home/tc/.X.d && printf '%s' ${shq(XD)} > /home/tc/.X.d/vmstream && chown -R tc:staff /home/tc/.X.d`);
      await vm.shot('first-desktop');
      await powerOff(vm, sh);
    });
  }

  {
    const vm = shellVm();
    await withShell(vm, async (sh) => {
      await desktopUp(sh);
      const get = async (c) => (await sh.run(c, { check: false })).out.trim();
      const xq = await get("su tc -c 'DISPLAY=:0 xset q'");
      const bad = [];
      if (!/timeout:\s+0\b/.test(xq)) bad.push('the screen saver is on');
      if (!/acceleration:\s+1\/1\b/.test(xq)) bad.push('pointer acceleration');
      const lan = await get("ifconfig | grep -A1 '52:54:00:77' | grep -o 'inet addr:[0-9.]*'");
      if (!/inet addr:169\.254\.\d+\.\d+/.test(lan)) bad.push(`LAN address "${lan}"`);
      result.eth0 = await get("ifconfig eth0 | grep -o 'inet addr:[0-9.]*'");
      result.sound = await get('cat /proc/asound/cards');
      if (!/HDA/i.test(result.sound)) bad.push(`no sound card: ${result.sound}`);
      result.mem = await get("free -m | awk 'NR==2{print $3\" MiB used of \"$2}'");
      if (bad.length) throw new Error(`tinycore: not as set: ${bad.join('; ')}`);
      log(`tinycore: X settings, LAN ${lan.replace('inet addr:', '')}, eth0 ${result.eth0.replace('inet addr:', '') || 'none'}, sound "${result.sound.split('\n')[0].trim()}", ${result.mem}`);

      await vm.settle('desktop', { quietMs: 4000, timeoutMs: 120_000 });
      await vm.vm.cmd('screendump', { filename: '/vm/desktop.ppm', format: 'ppm' });
      await vm.shot('desktop');
      result.pointer = await pointerCheck(vm);
      log(`tinycore: the pointer lands where it is put: ${JSON.stringify(result.pointer)}`);
      await sh.run('rm -f /opt/vmstream-build.sh');
      await powerOff(vm, sh);
    });
  }

  const ref = Frame.parse(await readFile(join(buildDir, 'desktop.ppm')));
  {
    const vm = new BuildVm({ os: 'tinycore', p, log });
    vm.seq = seq;
    await vm.start();
    try {
      await vm.waitFor('desktop', (f) => atDesktop(f, ref), { timeoutMs: 180_000, everyMs: 500 });
      result.boot = { desktopS: Math.round((Date.now() - vm.started) / 1000) };
      await vm.shot('boot-desktop');
      log(`tinycore: from power-on, the desktop after ${result.boot.desktopS} s`);
    } finally {
      await vm.stop();
    }
  }
  await rename(join(buildDir, 'run.qcow2'), join(outDir, 'base.qcow2'));
  result.base = join(outDir, 'base.qcow2');
  result.baseMiB = Math.round((await stat(result.base)).size / MiB);
  return result;
}

const shq = (s) => `'${s.replace(/'/g, "'\\''")}'`;

async function pointerCheck(vm) {
  const spots = [[512, 384], [100, 80], [900, 650], [20, 740], [1000, 20], [300, 500], [512, 384]];
  const frames = [];
  for (const [x, y] of spots) {
    await vm.vm.move(x, y);
    await sleep(600);
    frames.push(await vm.frame());
  }
  const off = [];
  for (let i = 1; i < spots.length; i++) {
    const [x, y] = spots[i];
    const a = frames[i], b = frames[i - 1];
    let minX = Infinity, minY = Infinity;
    for (let yy = Math.max(0, y - 40); yy < Math.min(H, y + 40); yy++) {
      for (let xx = Math.max(0, x - 40); xx < Math.min(W, x + 40); xx++) {
        const [r, g, bb] = a.px(xx, yy), [r2, g2, b2] = b.px(xx, yy);
        if (r !== r2 || g !== g2 || bb !== b2) { minX = Math.min(minX, xx); minY = Math.min(minY, yy); }
      }
    }
    if (minX === Infinity) throw new Error(`tinycore: no pointer near ${x},${y}`);
    off.push([minX - x, minY - y]);
  }
  const worst = Math.max(...off.map(([dx, dy]) => Math.max(Math.abs(dx), Math.abs(dy))));
  if (worst > 2) throw new Error(`tinycore: the pointer's tip is off where it was put: ${JSON.stringify(off)}`);
  return { worstPx: worst };
}

export function proof() {
  let ref = null;
  return {
    async ready(f) {
      ref ??= Frame.parse(await readFile(join(DATA, 'tinycore', 'build', 'desktop.ppm')));
      return atDesktop(f, ref);
    },
    tolerance: W * H * 0.01,
    bootMs: 180_000,
  };
}
