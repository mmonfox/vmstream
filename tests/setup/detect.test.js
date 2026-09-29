import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { writeIso } from '../../images/windows/isowriter.js';
import { systemInfo, programInfo, exeInfo, ntVersion, pickEdition, kernelArch } from '../../setup/detect.js';

function pe(machine, sub = [6, 0], gui = true) {
  const b = Buffer.alloc(0x200);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(0x80, 0x3c);
  b.write('PE\0\0', 0x80, 'latin1');
  b.writeUInt16LE(machine, 0x84);
  const opt = 0x80 + 24;
  b.writeUInt16LE(sub[0], opt + 0x30);
  b.writeUInt16LE(sub[1], opt + 0x32);
  b.writeUInt16LE(gui ? 2 : 3, opt + 0x44);
  return b;
}

function zip(name, data, deflate = true) {
  const body = deflate ? deflateRawSync(data) : data;
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(deflate ? 8 : 0, 8);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(deflate ? 8 : 0, 10);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(n.length, 28);
  central.writeUInt32LE(0, 42);
  const cdAt = local.length + n.length + body.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + n.length, 12);
  end.writeUInt32LE(cdAt, 16);
  return Buffer.concat([local, n, body, central, n, end]);
}

test('programs: 64-bit, 32-bit with the Windows it needs, 16-bit and DOS only on 32-bit Windows', () => {
  assert.deepEqual(programInfo('a.exe', pe(0x8664)).runs, { arch: 'x86_64', min: '6.0' });
  assert.deepEqual(programInfo('a.exe', pe(0x14c, [5, 1])).runs, { min: '5.1' });
  assert.deepEqual(programInfo('a.exe', pe(0x14c, [4, 0])).runs, {}, '4.0 runs on 95 and up');
  const ne = Buffer.alloc(0x100); ne.write('MZ', 0, 'latin1'); ne.writeUInt32LE(0x80, 0x3c); ne.write('NE', 0x80, 'latin1');
  assert.deepEqual(programInfo('old.exe', ne).runs, { arch: 'x86' });
  const dos = Buffer.alloc(0x100); dos.write('MZ', 0, 'latin1');
  assert.equal(exeInfo(dos).kind, 'dos');
  assert.deepEqual(programInfo('game.com.exe', dos).runs, { arch: 'x86' });
  assert.equal(programInfo('a.exe', pe(0xaa64)).unfit, true, 'ARM Windows: no VM here');
});

test('programs: an APK by its native libraries, a zip by the exe in it, songs and pictures for everyone', () => {
  assert.equal(programInfo('x.apk', zip('lib/arm64-v8a/libgame.so', Buffer.from('x'))).what, 'Android, ARM only: needs ARM translation in the guest');
  assert.equal(programInfo('x.apk', zip('lib/x86_64/libgame.so', Buffer.from('x'))).what, 'Android, x86');
  assert.equal(programInfo('x.apk', zip('classes.dex', Buffer.from('x'))).what, 'Android, any');
  const inZip = programInfo('doom.zip', zip('DOOM/doom.exe', pe(0x8664)));
  assert.equal(inZip.platform, 'windows');
  assert.deepEqual(inZip.runs, { arch: 'x86_64', min: '6.0' });
  assert.equal(programInfo('song.mp3', Buffer.from('ID3')).platform, 'music');
  assert.equal(programInfo('sea.jpg', Buffer.from([0xff, 0xd8])).platform, 'pictures');
  const elf = Buffer.alloc(64); elf.writeUInt32BE(0x7f454c46, 0); elf[4] = 2; elf.writeUInt16LE(62, 18);
  assert.deepEqual(programInfo('tool', elf), { platform: 'linux', folder: 'programs', runs: { arch: 'x86_64' }, what: 'Linux, 64-bit' });
});

test('Windows versions from build numbers, and the edition to install', () => {
  assert.deepEqual([6002, 7601, 9200, 9600, 19045, 22631].map(ntVersion), ['6.0', '6.1', '6.2', '6.3', '10.0', '11.0']);
  assert.equal(pickEdition(['Windows 10 Home', 'Windows 10 Pro N', 'Windows 10 Pro', 'Windows 10 Pro for Workstations']), 'Windows 10 Pro');
  assert.equal(pickEdition(['Windows Vista BUSINESS', 'Windows Vista ULTIMATE']), 'Windows Vista ULTIMATE');
  assert.equal(pickEdition(['Windows 7 Starter']), 'Windows 7 Starter');
  const bz = Buffer.alloc(0x240); bz.write('HdrS', 0x202, 'latin1'); bz.writeUInt16LE(1, 0x236);
  assert.equal(kernelArch(bz), 'x86_64');
});

test('systems: XP by its I386 folder, 98 by WIN98, Android-x86 by its system image, a Linux by .disk/info', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'detect-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const iso = async (name, files, volume) => { const p = join(dir, name); await writeIso(p, files, { volume }); return systemInfo(p); };
  const xp = await iso('xp.iso', { WIN51: '', WIN51IP: '', 'I386/TXTSETUP.SIF': 'x' }, 'GRTMPFPP_EN');
  assert.deepEqual([xp.family, xp.version, xp.arch, xp.how, xp.names.word], ['windows', '5.1', 'x86', 'hand', 'xp']);
  const w98 = await iso('98.iso', { 'WIN98/SETUP.EXE': 'x' }, 'WIN98 SE');
  assert.deepEqual([w98.version, w98.names.label], ['4.10', 'Windows 98']);
  const android = await iso('a.iso', { 'system.sfs': 'x', 'ramdisk.img': 'x', kernel: 'x', 'initrd.img': 'x' }, 'Android-x86 8.1-r6 (x86_64)');
  assert.deepEqual([android.family, android.version, android.arch, android.how, android.names.word], ['android', '8.1', 'x86_64', 'live', 'android8']);
  const bliss = await iso('b.iso', { 'system.efs': 'x', kernel: 'x', 'initrd.img': 'x', 'install.img': 'x' }, 'BlissOS-16.9.7 (x86_64)');
  assert.deepEqual([bliss.family, bliss.version, bliss.names.label, bliss.names.word], ['android', '13', 'Android 13', 'android13'], 'BlissOS 16 is Android 13');
  const deb = await iso('d.iso', { '.disk/info': 'Debian GNU/Linux 12.7.0 "Bookworm" - Official amd64', 'live/vmlinuz': 'x' }, 'd-live 12.7.0 lx amd64');
  assert.deepEqual([deb.family, deb.distro, deb.version, deb.arch, deb.how], ['linux', 'debian', '12.7', 'x86_64', 'live']);
  const tiny = await iso('t.iso', { 'boot/core.gz': 'x', 'boot/vmlinuz': 'x' }, 'TinyCore');
  assert.deepEqual([tiny.distro, tiny.arch, tiny.names.word], ['tinycore', 'x86', 'tinycore']);
  const other = await iso('o.iso', { 'readme.txt': 'hi' }, 'MYSTERY');
  assert.equal(other.type, 'unknown');
});
