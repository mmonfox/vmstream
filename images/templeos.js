import { rm, rename, mkdir, open, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BuildVm, profile, DATA } from './vm.js';
import { installMbr } from './mbr.js';

const run = promisify(execFile);

const ISO = 'TempleOS.ISO';
const MD5 = '2facf5d7cfa08de4c47aede4a64cfb44';
const YELLOW = [255, 255, 87];
const TEXT = [8, 40, 304, 432];
const BLINKING = 1024;
const LEFT = [8, 20, 312, 450];

const cursor = (f) => f.share(LEFT, YELLOW, 4) * 312 * 450 >= 30;
const bootMenu = (f) => f.share([0, 0, 1, 1], [0, 0, 0], 8) > 0.9;
const desktop = (f) => f.share([0, 0, 1, 1], [255, 255, 255], 8) > 0.5;
const BAR = [80, 170, 480, 20];
const barGone = (f) => f.share(BAR, [0, 0, 0], 8) < 0.2 && f.share(BAR, YELLOW, 8) < 0.2;

export function atPrompt(f) {
  let cy = -1;
  for (let y = 40; y < 464 && cy < 0; y++) if (f.share([72, y, 8, 8], YELLOW, 8) > 0.9) cy = y;
  if (cy < 0) return false;
  const prefix = [];
  for (let y = cy; y < cy + 8; y++) for (let x = 8; x < 72; x++) prefix.push(f.px(x, y).join());
  if (prefix.every((c) => c === '255,255,255')) return false;
  for (let y0 = 40; y0 <= cy - 8; y0++) {
    let same = true;
    for (let i = 0; same && i < prefix.length; i++) same = f.px(8 + (i % 64), y0 + Math.floor(i / 64)).join() === prefix[i];
    if (same) return true;
  }
  return false;
}
export const ready = (f) => f.w === 640 && desktop(f) && barGone(f) && atPrompt(f);
export const proof = () => ({ ready, box: TEXT, tolerance: BLINKING, bootMs: 300_000, pointerCheck: true });

export const HOME_ONCE = `OnceExe;
"$$PURPLE$$$$TX+CX,\\"Tip of the Day\\"$$$$FG$$\\n";
TipOfDay;
Type("::/Doc/Customize.DD");
`;

export async function writeHomeOnce(image, { qemuImg = 'qemu-img', mcopy = 'mcopy' } = {}) {
  const raw = `${image}.raw`, src = `${image}.Once.HC`;
  try {
    await run(qemuImg, ['convert', '-O', 'raw', image, raw]);
    const fh = await open(raw, 'r');
    const mbr = Buffer.alloc(512);
    await fh.read(mbr, 0, 512, 0);
    await fh.close();
    const lba = mbr.readUInt32LE(446 + 8);
    if (mbr[446 + 4] !== 0x0b && mbr[446 + 4] !== 0x0c) throw new Error(`${image}: drive C is type ${mbr[446 + 4].toString(16)}, not FAT32`);
    await writeFile(src, HOME_ONCE);
    await run(mcopy, ['-o', '-i', `${raw}@@${lba * 512}`, src, '::/Home/Once.HC'], { env: { ...process.env, MTOOLS_SKIP_CHECK: '1' } });
    await run(qemuImg, ['convert', '-O', 'qcow2', raw, image]);
  } finally {
    await rm(raw, { force: true });
    await rm(src, { force: true });
  }
}

export async function build({ log = console.log, check } = {}) {
  await check?.(join(DATA, 'iso', ISO), 'md5', MD5);
  const p = await profile('templeos');
  const outDir = join(DATA, 'templeos');
  await rm(join(outDir, 'build'), { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  const vm = new BuildVm({
    os: 'templeos', p, log,
    extra: ['-drive', `file=/iso/${ISO},media=cdrom,if=ide,index=2,readonly=on,format=raw`, '-boot', 'once=d'],
    binds: ['--ro-bind', join(DATA, 'iso', ISO), `/iso/${ISO}`],
  });
  await vm.prepare({ size: '2G' });
  await vm.start();
  const ask = async (what, from, key = 'y', { timeoutMs = 120_000, quietMs = 3000, also = () => true } = {}) => {
    const f = await vm.settle(what, { box: TEXT, tolerance: BLINKING, from, quietMs, timeoutMs, also: async (fr) => cursor(fr) && await also(fr) });
    await vm.shot(what);
    await vm.type(key === 'space' ? ' ' : key);
    return f;
  };
  let lastW = -1, stillSince = Date.now();
  const diskDone = async () => {
    const w = await vm.written();
    if (w !== lastW) { lastW = w; stillSince = Date.now(); }
    return w > 32 * 1024 * 1024 && Date.now() - stillSince > 15_000;
  };
  try {
    let fp = await ask('install-to-disk', null);
    fp = await ask('virtual-machine', fp);
    fp = await ask('press-a-key', fp, 'space');
    const t0 = Date.now();
    fp = await ask('reboot-now', fp, 'y', { timeoutMs: 20 * 60_000, quietMs: 5000, also: diskDone });
    log(`templeos: install took ${((Date.now() - t0) / 1000).toFixed(0)} s, ${(lastW / 1048576).toFixed(0)} MB written`);
    await vm.settle('installed-boot-menu', { quietMs: 2000, timeoutMs: 120_000, tolerance: BLINKING, also: bootMenu });
    await vm.shot('installed-boot-menu');
  } finally {
    await vm.stop();
  }
  await installMbr(vm.disk);
  log('templeos: boot menu replaced by a plain MBR that boots drive C');
  await writeHomeOnce(vm.disk);
  log('templeos: C:/Home/Once.HC written: the start-up without "Take Tour(y or n)?"');

  const check2 = new BuildVm({ os: 'templeos', p, log });
  check2.seq = vm.seq;
  await check2.start();
  const boot = {};
  try {
    const t0 = Date.now();
    await check2.waitFor('boot-desktop', (f) => f.w === 640 && desktop(f), { timeoutMs: 120_000, everyMs: 500 });
    boot.desktopS = +((Date.now() - t0) / 1000).toFixed(1);
    await check2.shot('boot-desktop');
    await check2.settle('boot-ready', { box: TEXT, tolerance: BLINKING, quietMs: 3000, timeoutMs: 300_000, also: ready });
    boot.readyS = +((Date.now() - t0 - 3000) / 1000).toFixed(1);
    await check2.shot('boot-ready');
    log(`templeos: from power-on, desktop after ${boot.desktopS} s, at the C:/Home> prompt after ${boot.readyS} s (the first boot uncompresses the dictionary)`);
    await sleep(500);
  } finally {
    await check2.stop();
  }
  await rename(vm.disk, join(outDir, 'base.qcow2'));
  return { base: join(outDir, 'base.qcow2'), boot };
}
