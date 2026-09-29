import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { buildIso, writeIso } from './isowriter.js';
import { autounattend, answerFiles, userSettings, machineSettings, helperTask, MODE, USER, APPS_URL, HELPER, REPORT_PORT } from './answer.js';
import { ReportServer } from './report.js';
import { sealProblems } from './windows.js';
import { Iso } from '../iso.js';

const SECTOR = 2048;

function jolietList(img, lba, size) {
  const out = [];
  for (let off = lba * SECTOR; off < lba * SECTOR + size;) {
    const len = img[off];
    if (!len) { off = (Math.floor(off / SECTOR) + 1) * SECTOR; continue; }
    const n = img[off + 32];
    const id = img.subarray(off + 33, off + 33 + n);
    if (!(n === 1 && id[0] <= 1)) {
      out.push({ name: Buffer.from(id).swap16().toString('utf16le'), lba: img.readUInt32LE(off + 2), size: img.readUInt32LE(off + 10), dir: Boolean(img[off + 25] & 2) });
    }
    off += len;
  }
  return out;
}

test('the answer disc reads back through both trees', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-iso-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const big = 'x'.repeat(5000);
  const files = { 'Autounattend.xml': '<unattend/>', 'vmstream/firstlogon.cmd': '@echo off\r\n', 'vmstream/sub/big.txt': big };
  const path = join(dir, 'a.iso');
  await writeIso(path, files, { volume: 'TEST' });

  const iso = await Iso.open(path);
  t.after(() => iso.close());
  assert.equal((await iso.file('AUTOUNATTEND.XML')).toString(), '<unattend/>');
  assert.equal((await iso.file('VMSTREAM/FIRSTLOGON.CMD')).toString(), '@echo off\r\n');
  assert.equal((await iso.file('VMSTREAM/SUB/BIG.TXT')).toString(), big);

  const img = buildIso(files, { volume: 'TEST' });
  assert.equal(img[17 * SECTOR], 2);
  assert.equal(img.toString('latin1', 17 * SECTOR + 88, 17 * SECTOR + 91), '%/E');
  const root = { lba: img.readUInt32LE(17 * SECTOR + 156 + 2), size: img.readUInt32LE(17 * SECTOR + 156 + 10) };
  const top = jolietList(img, root.lba, root.size);
  assert.deepEqual(top.map((e) => e.name).sort(), ['Autounattend.xml', 'vmstream']);
  const x = top.find((e) => e.name === 'Autounattend.xml');
  assert.equal(img.toString('utf8', x.lba * SECTOR, x.lba * SECTOR + x.size), '<unattend/>');
  const vm = top.find((e) => e.name === 'vmstream');
  assert.ok(jolietList(img, vm.lba, vm.size).some((e) => e.name === 'firstlogon.cmd'));
});

function balanced(xml) {
  const stack = [];
  for (const m of xml.replace(/<\?[^>]*\?>|<!--[\s\S]*?-->/g, '').matchAll(/<(\/?)([\w:-]+)[^>]*?(\/?)>/g)) {
    if (m[3]) continue;
    if (!m[1]) stack.push(m[2]);
    else if (stack.pop() !== m[2]) return false;
  }
  return stack.length === 0;
}

for (const os of ['win10', 'vista']) {
  test(`${os}: the answer file`, () => {
    const xml = autounattend(os);
    assert.ok(balanced(xml), 'well formed');
    const arch = os === 'win10' ? 'amd64' : 'x86';
    for (const m of xml.matchAll(/processorArchitecture="(\w+)"/g)) assert.equal(m[1], arch);
    for (const pass of ['windowsPE', 'specialize', 'oobeSystem']) assert.match(xml, new RegExp(`<settings pass="${pass}">`));
    assert.match(xml, /<Key>\/IMAGE\/NAME<\/Key><Value>Windows /);
    assert.match(xml, os === "win10" ? /<ProductKey><Key><\/Key><WillShowUI>Never</ : /<ProductKey><Key><\/Key><WillShowUI>OnError</);
    assert.match(xml, new RegExp(`<LocalAccount wcm:action="add"><Name>${USER}</Name>.*<Group>Administrators</Group>`));
    assert.match(xml, /<AutoLogon><Enabled>true<\/Enabled>/);
    assert.match(xml, /firstlogon\.cmd/);
    assert.match(xml, /specialize\.cmd/);
    assert.doesNotMatch(xml, /EnableLUA/, 'UAC stays on');
    if (os === 'vista') assert.match(xml, new RegExp(`<HorizontalResolution>${MODE[0]}</HorizontalResolution>`));
    assert.match(xml, os === 'win10' ? /<ComputerName>DESKTOP-[A-Z0-9]{7}<\/ComputerName>/ : /<ComputerName>User-PC<\/ComputerName>/);
    assert.equal(USER, 'User');
    assert.doesNotMatch(xml, /chat/);
  });

  test(`${os}: the scripts`, () => {
    const files = answerFiles(os);
    assert.deepEqual(Object.keys(files).sort(), ['Autounattend.xml', 'vmstream/firstlogon.cmd', 'vmstream/shortcut.vbs', 'vmstream/specialize.cmd',
      ...(os === 'win10' ? ['vmstream/res.ps1', 'vmstream/LayoutModification.xml'] : [])].sort());
    if (os === 'win10') {
      const layout = files['vmstream/LayoutModification.xml'];
      assert.ok(balanced(layout), 'taskbar layout well formed');
      assert.match(layout, /PinListPlacement="Replace"/);
      assert.doesNotMatch(layout, /Store|Mail/i, 'no Store or Mail pin');
      assert.match(files['vmstream/specialize.cmd'], /Users\\Default\\AppData\\Local\\Microsoft\\Windows\\Shell\\LayoutModification\.xml/);
    }
    for (const [name, text] of Object.entries(files)) {
      if (name.endsWith('.xml')) continue;
      assert.ok(!/[^\r]\n/.test(text), `${name}: CRLF line ends`);
      for (const line of text.split('\r\n')) assert.ok(line.length < 8000, `${name}: a line cmd can take`);
      assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text), `${name}: plain ASCII`);
    }
    const spec = files['vmstream/specialize.cmd'];
    assert.match(spec, /reg load HKU\\vmdefault /);
    assert.match(spec, /reg unload HKU\\vmdefault/);
    assert.ok(spec.indexOf('reg load') < spec.indexOf('HKU\\vmdefault\\Software\\Microsoft\\FTP'));
    for (const line of spec.split('\r\n')) assert.ok((line.match(/>>/g) ?? []).length <= 1, `one redirect: ${line}`);
    const first = files['vmstream/firstlogon.cmd'];
    assert.match(first, /echo XREP done/);
    assert.match(first, /shutdown -s/);
    const at = (s) => { const i = first.indexOf(s); assert.ok(i >= 0, s); return i; };
    assert.ok(at('ftp -n -s:') < at('XREP appsport=') && at('XREP appsport=') < at('XREP done'));
    assert.ok(at('XREP done') < at(`> ${REPORT_PORT}`) && at(`> ${REPORT_PORT}`) < at('shutdown -s'));
    assert.match(first, new RegExp(`mode ${REPORT_PORT}: BAUD=115200`));
    assert.match(first, /quote XREP ftp=ok/);
    assert.match(files['vmstream/shortcut.vbs'], new RegExp(`lnk.Arguments = "${APPS_URL}"`));
  });

  test(`${os}: the guest helper goes in and starts at logon`, () => {
    const helper = Buffer.from([0x4d, 0x5a, 0x90, 0, 0xff]);
    const files = answerFiles(os, { helper });
    assert.equal(files['vmstream/vmhelper.exe'], helper);
    const spec = files['vmstream/specialize.cmd'];
    assert.equal(HELPER, 'C:\\vmhelper\\vmhelper.exe');
    assert.ok(spec.includes('copy /y "%~dp0vmhelper.exe" "C:\\vmhelper\\vmhelper.exe"'));
    assert.doesNotMatch(spec, /CurrentVersion\\Run" \/v "vmhelper"/, 'no HKLM Run copy: it would start unelevated and hold the mutex');
    const first = files['vmstream/firstlogon.cmd'];
    assert.ok(first.includes('schtasks /Create /TN vmhelper /XML "%~dp0vmhelper-task.xml" /F'));
    assert.ok(first.indexOf('schtasks /Create') < first.indexOf('shutdown -s'));
    const task = files['vmstream/vmhelper-task.xml'];
    assert.deepEqual([...task.subarray(0, 2)], [0xff, 0xfe], 'UTF-16LE with a BOM');
    const xml = task.subarray(2).toString('utf16le');
    assert.ok(balanced(xml), 'task XML well formed');
    for (const want of ['<LogonType>InteractiveToken</LogonType>', '<RunLevel>HighestAvailable</RunLevel>', '<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
      '<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>', `<Command>${HELPER}</Command>`, '<UserId>User</UserId>']) {
      assert.ok(xml.includes(want), want);
    }
    assert.deepEqual(helperTask('User'), helperTask('User'));
    assert.match(files['vmstream/firstlogon.cmd'], /XREP helper=%HELPER%/);
    assert.equal(os === 'win10', /XREP defender=/.test(files['vmstream/firstlogon.cmd']));
    assert.ok(!('vmstream/vmhelper.exe' in answerFiles(os)));
    const img = buildIso(files);
    assert.ok(img.includes(helper));
  });

  test(`${os}: UAC with its consent prompt, and the elevated helper not swappable`, () => {
    const files = answerFiles(os, { helper: Buffer.from('MZ') });
    const m = machineSettings(os).join('\n');
    assert.doesNotMatch(m, /EnableLUA|ConsentPromptBehaviorAdmin|PromptOnSecureDesktop/, 'UAC as Windows ships it');
    assert.match(m, /net accounts \/maxpwage:unlimited/, 'autologon must not meet an expired password');
    const first = files['vmstream/firstlogon.cmd'];
    assert.match(first, /\/v "DefaultPassword" \/t REG_SZ \/d "" \/f/, 'autologon with the empty password');
    assert.match(first, /wmic useraccount where "Name='User'" set PasswordExpires=FALSE/);
    assert.doesNotMatch(first, /csc\.exe|setpw/);
    for (const fact of ['pwexpires=', 'helperacl=']) assert.ok(first.includes(`XREP ${fact}`), fact);
    const spec = files['vmstream/specialize.cmd'];
    const acl = spec.indexOf('icacls "C:\\vmhelper" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F /grant:r *S-1-5-32-544:(OI)(CI)F /grant:r *S-1-5-32-545:(OI)(CI)RX');
    assert.ok(acl > 0 && acl < spec.indexOf('copy /y "%~dp0vmhelper.exe"'));
  });

  test(`${os}: the settings the share and the stream need`, () => {
    const u = userSettings(os, 'HKCU').join('\n');
    assert.match(u, /Software\\Microsoft\\FTP" \/v "Use PASV" \/t REG_SZ \/d "yes"/);
    assert.match(u, /"ReceiveTimeout" \/t REG_DWORD \/d "3600000"/);
    assert.match(u, /"ScreenSaveActive" \/t REG_SZ \/d "0"/);
    const m = machineSettings(os).join('\n');
    assert.match(m, /echo 10\.0\.2\.100 apps\)>> "%SystemRoot%\\System32\\drivers\\etc\\hosts"/);
    assert.match(m, /powercfg -h off/);
    assert.match(m, /NoAutoRebootWithLoggedOnUsers/);
    if (os === 'win10') { assert.match(m, /AllowTelemetry/); assert.match(m, /AllowCortana/); assert.match(m, /HiberbootEnabled/); }
    if (os === 'vista') {
      for (const key of ['Security Center', 'Security Center\\Svc']) {
        for (const v of ['AntiVirusOverride', 'AntiSpywareOverride', 'FirewallOverride', 'AutoUpdateDisableNotify', 'InternetSettingsDisableNotify', 'UacDisableNotify']) {
          assert.ok(m.includes(`reg add "HKLM\\SOFTWARE\\Microsoft\\${key}" /v "${v}" /t REG_DWORD /d "1"`), `${key} ${v}`);
        }
      }
      assert.match(m, /Security Center\\Svc" \/v "EnableNotifications" \/t REG_DWORD \/d "0"/);
      assert.doesNotMatch(m, /sc config wscsvc/, 'the service stays on: off, it alerts about itself');
    }
  });
}

test('the report port speaks enough FTP for ftp.exe', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-rep-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const srv = new ReportServer(join(dir, '21.sock'));
  await srv.listen();
  t.after(() => srv.close());
  const waited = srv.wait();
  const c = net.connect(join(dir, '21.sock'));
  let got = '';
  c.setEncoding('latin1');
  c.on('data', (d) => { got += d; });
  await new Promise((r) => c.once('data', r));
  assert.match(got, /^220 /);
  c.write('USER vista-chat\r\nPASS report\r\nXREP mode=1024x768\r\nXREP gpu=Standard VGA Graphics Adapter\r\r\nSYST\r\nXREP done\r\nQUIT\r\n');
  const facts = await waited;
  await new Promise((r) => c.once('close', r));
  assert.deepEqual(facts, { user: 'vista-chat', mode: '1024x768', gpu: 'Standard VGA Graphics Adapter' });
  assert.match(got, /331 [^]*230 [^]*200 [^]*221 /);
  assert.equal(await srv.wait(), facts, 'wait() after done resolves at once');
});

test('the report on the serial socket, with repeated keys kept', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-ser-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let guest;
  const qemu = net.createServer((c) => { guest = c; });
  await new Promise((r) => qemu.listen(join(dir, 'report.sock'), r));
  t.after(() => new Promise((r) => qemu.close(r)));
  const srv = new ReportServer(join(dir, '21.sock'));
  await srv.listen();
  t.after(() => srv.close());
  srv.attachSerial(join(dir, 'report.sock'));
  await new Promise((r) => srv.once('serial', r));
  const waited = srv.wait();
  guest.write('XREP os=win10\r\nXREP ip="10.0.2.15","fe80::1"\r\r\nXREP ip="169.254.1.2"\r\nXREP appsport=ok\r\n');
  guest.write('XREP done\r\nXREP late=1\r\n');
  const facts = await waited;
  assert.deepEqual(facts, { os: 'win10', ip: '"10.0.2.15","fe80::1" | "169.254.1.2"', appsport: 'ok' });
  await srv.close();
  assert.equal(srv.facts.late, undefined, 'nothing after done');
});

test('the audio drain measures what QEMU writes to the FIFO: level and frequency', async (t) => {
  const { drainAudio } = await import('./windows.js');
  const { open } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-fifo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const d = drainAudio(dir);
  t.after(() => d.close());
  const fh = await open(join(dir, 'audio.fifo'), 'w');
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.write('WAVE', 8, 'latin1');
  const tone = Buffer.alloc(48000 * 4);
  for (let i = 0; i < 48000; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * 1000 * i) / 48000) * 16384);
    tone.writeInt16LE(s, i * 4);
    tone.writeInt16LE(s, i * 4 + 2);
  }
  const quiet = Date.now();
  await fh.write(Buffer.concat([header, Buffer.alloc(9600 * 4)]));
  await new Promise((r) => setTimeout(r, 300));
  const loud = Date.now();
  for (let o = 0; o < tone.length; o += 4001) await fh.write(tone.subarray(o, o + 4001));
  await new Promise((r) => setTimeout(r, 300));
  await fh.close();
  const before = d.window(quiet, loud - 200);
  const during = d.window(loud);
  assert.equal(before.peakDbfs, null, 'silence has no peak');
  assert.ok(Math.abs(during.peakDbfs + 6) < 0.1, `peak ${during.peakDbfs} dBFS`);
  assert.ok(Math.abs(during.hz - 1000) < 5, `${during.hz} Hz`);
  assert.equal(during.frames, 48000);
  assert.equal(d.bytes, 44 + 9600 * 4 + tone.length);
});

test('an image is sealed only with UAC on and the helper folder locked', () => {
  const good = {
    uac: '0x1',
    helperacl: 'C:\\vmhelper NT AUTHORITY\\SYSTEM:(OI)(CI)(F) | BUILTIN\\Administrators:(OI)(CI)(F) | BUILTIN\\Users:(OI)(CI)(RX)',
  };
  assert.deepEqual(sealProblems(good), []);
  const bad = (change) => sealProblems({ ...good, ...change });
  assert.equal(bad({ uac: '0x0' }).length, 1);
  assert.equal(bad({ uac: undefined }).length, 1);
  assert.equal(bad({ helperacl: undefined }).length, 1, 'no ACL reported');
  assert.equal(bad({ helperacl: 'C:\\vmhelper NT AUTHORITY\\Authenticated Users:(OI)(CI)(M) | BUILTIN\\Users:(OI)(CI)(RX)' }).length, 1);
  assert.equal(bad({ helperacl: 'C:\\vmhelper BUILTIN\\Users:(OI)(CI)(M)' }).length, 1);
  assert.deepEqual(bad({ pwexpires: 'TRUE', setpw: undefined }), [], 'no password checks');
});
