import { basename, extname } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { Image, files, partitions } from './iso.js';

export function exeInfo(b) {
  if (b.length < 64 || b.toString('latin1', 0, 2) !== 'MZ') return null;
  const at = b.readUInt32LE(0x3c);
  if (at + 24 <= b.length && b.toString('latin1', at, at + 4) === 'PE\0\0') {
    const m = b.readUInt16LE(at + 4);
    const opt = at + 24;
    const machine = { 0x14c: 'x86', 0x8664: 'x86_64', 0xaa64: 'arm64', 0x1c4: 'arm' }[m] ?? `0x${m.toString(16)}`;
    const sub = opt + 0x30 + 4 <= b.length ? `${b.readUInt16LE(opt + 0x30)}.${b.readUInt16LE(opt + 0x32)}` : '';
    const gui = opt + 0x46 <= b.length ? b.readUInt16LE(opt + 0x44) === 2 : true;
    return { kind: 'pe', machine, subsystem: sub, gui, version: fileVersion(b) };
  }
  if (at + 2 <= b.length && b.toString('latin1', at, at + 2) === 'NE') return { kind: 'ne', machine: 'x86' };
  return { kind: 'dos', machine: 'x86' };
}

export function fileVersion(b) {
  const sig = Buffer.from([0xbd, 0x04, 0xef, 0xfe]);
  const i = b.indexOf(sig);
  if (i < 0 || i + 16 > b.length) return '';
  const ms = b.readUInt32LE(i + 8), ls = b.readUInt32LE(i + 12);
  return `${ms >>> 16}.${ms & 0xffff}.${ls >>> 16}.${ls & 0xffff}`;
}

export function elfInfo(b) {
  if (b.length < 20 || b.readUInt32BE(0) !== 0x7f454c46) return null;
  const m = b.readUInt16LE(18);
  return { bits: b[4] === 2 ? 64 : 32, machine: { 3: 'x86', 62: 'x86_64', 183: 'arm64', 40: 'arm' }[m] ?? `0x${m.toString(16)}` };
}

export function kernelArch(b) {
  if (b.length < 0x238 || b.toString('latin1', 0x202, 0x206) !== 'HdrS') return null;
  return b.readUInt16LE(0x236) & 1 ? 'x86_64' : 'x86';
}

export function zipEntries(b) {
  const eocd = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0 || eocd + 22 > b.length) return [];
  const n = b.readUInt16LE(eocd + 10);
  let off = b.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < n && off + 46 <= b.length && b.readUInt32LE(off) === 0x02014b50; i++) {
    const nlen = b.readUInt16LE(off + 28), xlen = b.readUInt16LE(off + 30), clen = b.readUInt16LE(off + 32);
    out.push({ name: b.toString('utf8', off + 46, off + 46 + nlen), method: b.readUInt16LE(off + 10), csize: b.readUInt32LE(off + 20), size: b.readUInt32LE(off + 24), at: b.readUInt32LE(off + 42) });
    off += 46 + nlen + xlen + clen;
  }
  return out;
}

function zipRead(b, e, cap = 4 * 1048576) {
  const at = e.at;
  if (at + 30 > b.length || b.readUInt32LE(at) !== 0x04034b50) return null;
  const start = at + 30 + b.readUInt16LE(at + 26) + b.readUInt16LE(at + 28);
  const raw = b.subarray(start, start + e.csize);
  if (e.method === 0) return raw.subarray(0, cap);
  if (e.method === 8) { try { return inflateRawSync(raw, { maxOutputLength: Math.max(cap, 1) }); } catch { return null; } }
  return null;
}

const ABI = { x86: 'x86', x86_64: 'x86_64', 'armeabi-v7a': 'arm', armeabi: 'arm', 'arm64-v8a': 'arm64' };

export function programInfo(name, b) {
  const ext = extname(name).toLowerCase();
  const exe = exeInfo(b);
  if (exe) {
    if (exe.kind === 'pe') {
      if (exe.machine === 'x86_64') return { platform: 'windows', folder: 'programs', runs: { arch: 'x86_64', ...minOf(exe) }, what: 'Windows, 64-bit' };
      if (exe.machine !== 'x86') return { platform: 'windows', folder: 'programs', runs: {}, what: `Windows on ${exe.machine}: no VM here runs it`, unfit: true };
      return { platform: 'windows', folder: 'programs', runs: minOf(exe), what: `Windows, 32-bit${minOf(exe).min ? `, ${windowsName(minOf(exe).min)} or newer` : ''}` };
    }
    return { platform: 'windows', folder: 'programs', runs: { arch: 'x86' }, what: exe.kind === 'ne' ? '16-bit Windows: 32-bit Windows only' : 'DOS: 32-bit Windows only' };
  }
  if (ext === '.msi') return { platform: 'windows', folder: 'programs', runs: {}, what: 'Windows installer' };
  if (ext === '.apk' || ext === '.xapk') {
    const libs = new Set(zipEntries(b).map((e) => /^lib\/([^/]+)\//.exec(e.name)?.[1]).filter(Boolean).map((a) => ABI[a] ?? a));
    const x86 = libs.has('x86') || libs.has('x86_64');
    return { platform: 'android', folder: 'games', runs: {}, what: !libs.size ? 'Android, any' : x86 ? 'Android, x86' : 'Android, ARM only: needs ARM translation in the guest' };
  }
  const elf = elfInfo(b);
  if (elf) return { platform: 'linux', folder: 'programs', runs: elf.machine === 'x86_64' ? { arch: 'x86_64' } : {}, what: `Linux, ${elf.bits}-bit` };
  if (['.deb', '.rpm', '.appimage', '.tcz', '.flatpak', '.sh', '.run'].includes(ext) || /\.tar\.(gz|xz|zst|bz2)$/.test(name.toLowerCase())) {
    return { platform: 'linux', folder: 'programs', runs: /(amd64|x86_64)/.test(name) ? { arch: 'x86_64' } : {}, what: 'Linux' };
  }
  if (ext === '.zip') {
    const entries = zipEntries(b);
    const exes = entries.filter((e) => /\.exe$/i.test(e.name) && e.size > 0).sort((x, y) => y.size - x.size);
    const apk = entries.find((e) => /\.apk$/i.test(e.name));
    if (exes.length) {
      const inner = zipRead(b, exes[0]);
      const i = inner && programInfo(exes[0].name, inner);
      if (i?.platform === 'windows') return { ...i, what: `${i.what} (in a zip)` };
      return { platform: 'windows', folder: 'programs', runs: {}, what: 'Windows (in a zip)' };
    }
    if (apk) return { platform: 'android', folder: 'games', runs: {}, what: 'Android (in a zip)' };
  }
  if (['.mp3', '.ogg', '.flac', '.wav', '.m4a', '.opus', '.mid', '.mod', '.xm'].includes(ext)) return { platform: 'music', runs: {}, what: 'A song: every system' };
  if (['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp'].includes(ext)) return { platform: 'pictures', runs: {}, what: 'A picture: every system' };
  return { platform: 'windows', folder: 'programs', runs: {}, what: 'A file: shown to Windows' };
}

function minOf(exe) {
  const [a, b] = (exe.subsystem || '').split('.').map(Number);
  if (!a || a < 5) return {};
  return { min: `${a}.${b || 0}` };
}

const WINDOWS = [
  ['4.0', 'Windows 95', '95', '95', ['win95']], ['4.10', 'Windows 98', '98', '98', ['win98']], ['4.90', 'Windows ME', 'ME', 'me', ['winme']],
  ['5.0', 'Windows 2000', '2000', '2000', ['win2000', 'win2k']], ['5.1', 'Windows XP', 'XP', 'xp', ['winxp']], ['5.2', 'Windows XP x64', 'XP x64', 'xp64', ['winxp64']],
  ['6.0', 'Windows Vista', 'Vista', 'vista', ['winvista']], ['6.1', 'Windows 7', 'Win7', '7', ['win7', 'windows7']], ['6.2', 'Windows 8', 'Win8', '8', ['win8']],
  ['6.3', 'Windows 8.1', 'Win8.1', '81', ['win81']], ['10.0', 'Windows 10', 'Win10', '10', ['win10', 'windows10']], ['11.0', 'Windows 11', 'Win11', '11', ['win11', 'windows11']],
];
export const windowsName = (v) => WINDOWS.find(([x]) => x === v)?.[1] ?? `Windows ${v}`;

function windowsNames(version, arch) {
  const [, label, short, word, aliases] = WINDOWS.find(([x]) => x === version) ?? [version, `Windows ${version}`, `Win${version}`, `win${version}`, []];
  return { label: label + (arch === 'x86' && Number(version.split('.')[0]) >= 10 ? ' (32-bit)' : ''), short, word, aliases, icon: 'hourglass' };
}

export function ntVersion(build) {
  if (build >= 22000) return '11.0';
  if (build >= 10240) return '10.0';
  if (build >= 9600) return '6.3';
  if (build >= 9200) return '6.2';
  if (build >= 7600) return '6.1';
  if (build >= 6000) return '6.0';
  return null;
}

async function wimEditions(fs, path) {
  const head = await fs.readAt(path, 0, 208).catch(() => null);
  if (!head || head.toString('latin1', 0, 5) !== 'MSWIM') return [];
  const size = Number(head.readBigUInt64LE(0x48) & 0x00ffffffffffffffn), at = Number(head.readBigUInt64LE(0x50));
  if (!size || size > 16 * 1048576) return [];
  const xml = (await fs.readAt(path, at, size)).toString('utf16le');
  return [...xml.matchAll(/<IMAGE INDEX="\d+">[\s\S]*?<NAME>([^<]*)<\/NAME>/g)].map((m) => m[1]);
}

export function pickEdition(names) {
  const pro = (n) => /\bPro(fessional)?$/i.test(n) && !/Education|Workstation|N$/.test(n);
  return names.find(pro) ?? names.find((n) => /Ultimate$/i.test(n)) ?? names.find((n) => /Home Premium$/i.test(n)) ?? names[0] ?? null;
}

const ANDROID_OF_BLISS = { 11: '9', 12: '10', 14: '11', 15: '12', 16: '13', 17: '14' };

export async function systemInfo(path) {
  const img = await Image.open(path);
  try {
    return (await isoSystem(img, path)) ?? (await diskSystem(img, path)) ?? { type: 'unknown', what: 'Not an ISO or disk image vmstream can read' };
  } finally {
    await img.close();
  }
}

async function isoSystem(img, path) {
  const fs0 = await files(img);
  if (!fs0 || (!fs0.label.replace(/\0/g, '').trim() && !(await fs0.list('/')).length)) {
    const head = await img.read(0, 4 * 1048576);
    if (/TempleOS/.test(head.toString('latin1'))) return sys({ family: 'templeos', version: '', arch: 'x86_64', how: 'hand', names: { label: 'TempleOS', word: 'temple', aliases: ['templeos'], icon: 'church' }, notes: ['It asks whether to install onto the hard drive: say yes, then save once it is at its desktop.'] });
    return null;
  }
  const fs = fs0;
  const has = (p) => fs.has(p);
  const text = async (p) => (await fs.read(p, 65536))?.toString('latin1') ?? null;
  const label = fs.label;

  const wim = (await has('sources/install.wim')) ? 'sources/install.wim' : (await has('sources/install.esd')) ? 'sources/install.esd' : null;
  if (wim) {
    const idw = await text('sources/idwbinfo.txt');
    const build = Number(/BuildBuild=(\d+)/.exec(idw ?? '')?.[1]) || Number(fileVersion(await fs.read('sources/setup.exe', 8 * 1048576) ?? Buffer.alloc(0)).split('.')[2]) || 0;
    const version = ntVersion(build) ?? '10.0';
    const arch = /BuildArch=amd64/i.test(idw ?? '') || /X64/i.test(label) || await has('efi/boot/bootx64.efi') ? 'x86_64' : 'x86';
    const editions = await wimEditions(fs, wim).catch(() => []);
    const image = pickEdition(editions);
    return sys({ family: 'windows', version, arch, how: 'install', names: windowsNames(version, arch), install: { image, editions, build },
      notes: [`${windowsName(version)} ${arch === 'x86_64' ? '64' : '32'}-bit, build ${build || 'unknown'}${image ? `; installs ${image}` : ''}. Installs by itself, about an hour.`] });
  }
  if (await has('i386') || await has('amd64')) {
    const root = (await fs.list('/')).map((x) => x.name.toUpperCase());
    const version = root.some((n) => n.startsWith('WIN52')) ? '5.2' : root.some((n) => n.startsWith('WIN51')) ? '5.1' : root.includes('CDROM_NT.5') ? '5.0' : '5.1';
    const arch = await has('amd64') ? 'x86_64' : 'x86';
    return sys({ family: 'windows', version, arch, how: 'hand', names: windowsNames(version, arch), notes: [`${windowsName(version)}: it installs by itself (about 30 minutes). Give its product key below, or type it when its Setup asks.`] });
  }
  for (const [dir, version] of [['win98', '4.10'], ['win9x', '4.90'], ['win95', '4.0']]) {
    if (await has(dir)) return sys({ family: 'windows', version, arch: 'x86', how: 'hand', names: windowsNames(version, 'x86'), notes: [`${windowsName(version)}: its Setup is clicked through on the setup page. Turn pointer acceleration off in it before you save (Control Panel, Mouse), or the pointer drifts.`] });
  }
  if ((await has('system.sfs') || await has('system.img') || await has('system.efs')) && (await has('ramdisk.img') || (await has('kernel') && await has('initrd.img')))) {
    const bliss = /bliss/i.test(label);
    const n = /(\d+(?:\.\d+)?)/.exec(label.replace(/x86_64|x86/gi, ''))?.[1] ?? '';
    const version = bliss ? ANDROID_OF_BLISS[Math.floor(Number(n))] ?? '' : n.replace(/\.0$/, '');
    const arch = /x86_64|64/.test(label) || await has('efi/boot/bootx64.efi') ? 'x86_64' : 'x86';
    const word = `android${version.replace(/\..*$/, '')}`;
    return sys({ family: 'android', version, arch, how: 'live', names: { label: `Android ${version}`.trim(), short: `Android ${version}`.trim(), word, aliases: ['android'], icon: 'smartphone' },
      notes: [`${label}: runs live from its ISO, nothing to install.${bliss ? ' When it asks for a home app, pick Launcher3 in the view (Always), then Save.' : ''}`] });
  }
  const info = (await text('.disk/info'))?.trim();
  const tiny = await has('boot/core.gz') || await has('boot/corepure64.gz');
  const linuxish = info || tiny || await has('casper') || await has('live') || await has('arch') || await has('LiveOS') || await has('isolinux') || await has('boot/grub');
  if (linuxish) {
    let distro, version = '', name;
    if (tiny) { distro = 'tinycore'; name = 'Tiny Core Linux'; }
    else {
      const from = info || label;
      name = from.replace(/ ".*$/, '').replace(/ - .*$/, '').replace(/\s*GNU\/Linux\b/i, '').replace(/\b(amd64|i386|x86_64|LTS|Release|Live|Desktop)\b/gi, '').replace(/\s+/g, ' ').trim();
      version = /(\d+(?:\.\d+)?)/.exec(name)?.[1] ?? '';
      name = name.replace(/\s*\d+(\.\d+)*.*$/, '').trim() || 'Linux';
      distro = name.toLowerCase().replace(/[^a-z0-9]+/g, '') || 'linux';
    }
    const arch = await linuxArch(fs, label, tiny);
    const word = distro === 'tinycore' ? 'tinycore' : distro.slice(0, 16);
    const label2 = version && distro !== 'tinycore' ? `${name} ${version.replace(/(\d+\.\d+)\..*/, '$1')}` : name;
    return sys({ family: 'linux', distro, version, arch, how: 'live', names: { label: label2, short: name, word, aliases: distro === 'tinycore' ? ['tiny', 'tc'] : [], icon: distro === 'tinycore' ? 'cpu' : 'disc-3' },
      notes: [`${info || label}: runs live from its ISO. If it asks, choose to try it, not to install, then save.`] });
  }
  return { type: 'unknown', label, what: `An ISO (${label || 'no name'}) vmstream doesn't know: you can still boot it and set it up by hand` };
}

async function linuxArch(fs, label, tiny) {
  if (tiny) return await fs.has('boot/corepure64.gz') ? 'x86_64' : 'x86';
  if (/amd64|x86_64|x64/i.test(label) || await fs.has('efi/boot/bootx64.efi')) return 'x86_64';
  for (const k of ['casper/vmlinuz', 'live/vmlinuz', 'boot/vmlinuz', 'arch/boot/x86_64/vmlinuz-linux', 'isolinux/vmlinuz', 'boot/x86_64/loader/linux']) {
    const b = await fs.read(k, 4096).catch(() => null);
    const a = b && kernelArch(b);
    if (a) return a;
  }
  return 'x86_64';
}

async function diskSystem(img, path) {
  const head = await img.read(0, 512);
  const name = basename(path);
  if (head.toString('latin1', 0, 4) === 'QFI\xfb' || /\.(qcow2|vmdk|vdi|vhdx?)$/i.test(name)) {
    return { type: 'system', family: 'other', version: '', arch: 'x86_64', how: 'disk', names: { label: name.replace(/\.[^.]+$/, ''), icon: 'monitor' }, notes: ['A disk image: say what is on it, and vmstream boots it.'], ask: true };
  }
  const parts = await partitions(img);
  if (!parts.length) return null;
  if (parts.some((p) => /^rootfs-[AB]$/.test(p.name))) {
    return sys({ family: 'steamos', version: '3', arch: 'x86_64', how: 'disk', names: { label: 'SteamOS', short: 'SteamOS', word: 'steamos', aliases: ['steam', 'steamdeck'], icon: 'gamepad-2' },
      notes: ['SteamOS recovery image: it boots to its desktop, with UEFI, which vmstream gives it.'] });
  }
  for (const p of parts) {
    const boot = await img.read(p.start, 512);
    const oem = boot.toString('latin1', 3, 11);
    if (/^NTFS/.test(oem)) return { type: 'system', family: 'windows', version: '', arch: 'x86_64', how: 'disk', names: { label: 'Windows', icon: 'hourglass' }, notes: ['An installed Windows disk: say which version it is.'], ask: true };
    if (/^MSWIN4/.test(oem)) return sys({ family: 'windows', version: '4.10', arch: 'x86', how: 'disk', names: windowsNames('4.10', 'x86'), notes: ['An installed Windows 95/98/ME disk (FAT32). Pointer acceleration must be off in it.'] });
  }
  return { type: 'system', family: 'linux', version: '', arch: 'x86_64', how: 'disk', names: { label: name.replace(/\.[^.]+$/, ''), icon: 'disc-3' }, notes: ['A disk image with partitions vmstream can\'t name: say what is on it.'], ask: true };
}

const sys = (o) => ({ type: 'system', distro: '', install: null, ...o });
