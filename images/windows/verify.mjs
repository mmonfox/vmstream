#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { rm, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import net from 'node:net';
import { profile, DATA } from '../vm.js';
import { makeDirs, runtimeRoot } from '../../core/sandbox.js';
import { systemdLauncher } from '../../core/launch.js';
import { Disk } from '../../core/disk.js';
import { start as startShare } from '../../share/main.js';
import { writeIso } from './isowriter.js';
import { ReportServer } from './report.js';
import { ProofVm, REPORT_SERIAL, looksLikeDesktop, askHelper, SYSTEMS } from './windows.js';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { arg: { type: 'string', multiple: true }, tag: { type: 'string' }, keep: { type: 'boolean' } } });
const os = positionals[0];
if (!SYSTEMS[os] || (values.tag && !/^[a-z0-9]+$/.test(values.tag))) {
  console.error(`usage: verify.mjs ${Object.keys(SYSTEMS).join('|')} [--arg OLD::NEW]... [--keep]`);
  process.exit(2);
}
const swaps = (values.arg ?? []).map((s) => s.split('::'));
const t0 = Date.now();
const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(5)} s] ${m}`);

const FILE = 'vmcheck.txt';
const body = Buffer.from(Array.from({ length: 2000 }, (_, i) => `vmstream apps share check, line ${String(i).padStart(4, '0')}\r\n`).join(''));
const sha256 = createHash('sha256').update(body).digest('hex');

function toneWav({ hz = 1000, seconds = 2, rate = 48000, amp = 0.5 } = {}) {
  const frames = seconds * rate, fade = rate / 50;
  const data = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * amp * Math.min(1, i / fade, (frames - 1 - i) / fade) * 32767);
    data.writeInt16LE(s, i * 4);
    data.writeInt16LE(s, i * 4 + 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8, 'latin1');
  h.write('fmt ', 12, 'latin1'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36, 'latin1'); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
const TONE = { hz: 1000, amp: 0.5 };

const crlf = (lines) => `${lines.join('\r\n')}\r\n`;
const COM2 = 'mode COM2: BAUD=115200 PARITY=N DATA=8 STOP=1 to=on xon=off odsr=off octs=off dtr=on rts=on idsr=off > nul';

function listHelper(path, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    const c = net.connect(path);
    let buf = '';
    const done = () => { clearTimeout(t); c.destroy(); resolve(buf.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.startsWith('ITEM ')).map((l) => l.slice(5))); };
    const t = setTimeout(done, timeoutMs);
    c.on('error', done);
    c.on('connect', () => c.write('LIST\n'));
    c.on('data', (d) => { buf += d.toString('utf8'); if (/(^|\n)END\r?\n/.test(buf)) done(); });
  });
}

const checkFiles = {
  'vmcheck.cmd': crlf([
    '@echo off',
    'setlocal',
    'set R="%TEMP%\\vmcheck.txt"',
    'set F="%TEMP%\\vmcheck-ftp.txt"',
    'set FO="%TEMP%\\vmcheck-ftp-out.txt"',
    '> %R% echo XREP check=start',
    'rem the test tone through the default playback device (Windows Media Player\'s control, no window)',
    'for /f "tokens=*" %%a in (\'cscript //nologo "%~dp0play.vbs" "%~dp0tone.wav"\') do >> %R% echo XREP %%a',
    'rem ftp.exe: greeting and login on the control port (it has no passive mode, so no listing)',
    '> %F% echo open apps 21',
    '>> %F% echo user anonymous vmcheck@',
    '>> %F% echo quote PWD',
    '>> %F% echo quit',
    'ftp -n -s:%F% > %FO% 2>&1',
    'for /f "tokens=*" %%a in (\'findstr /r /c:"^[0-9][0-9][0-9] " %FO%\') do >> %R% echo XREP ftpexe=%%a',
    'rem wininet, as Explorer uses it',
    'for /f "tokens=*" %%a in (\'cscript //nologo "%~dp0vmcheck.vbs"\') do >> %R% echo XREP %%a',
    'rem .NET\'s passive client, on 10',
    'if exist "%~dp0vmcheck.ps1" for /f "tokens=*" %%a in (\'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0vmcheck.ps1"\') do >> %R% echo XREP %%a',
    'rem sound and network as the stream will have them',
    'for /f "tokens=4" %%a in (\'sc query audiosrv ^| find "STATE"\') do >> %R% echo XREP audiosrv=%%a',
    'for /f "tokens=3" %%a in (\'reg query "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\MMDevices\\Audio\\Render" /s /v DeviceState ^| find "DeviceState"\') do >> %R% echo XREP render=%%a',
    'for /f "tokens=*" %%a in (\'wmic path Win32_PnPEntity where "Name like \'%%%%Audio%%%%\'" get ConfigManagerErrorCode^,Name^,Service /format:csv ^| find ","\') do >> %R% echo XREP audiodev=%%a',
    'for /f "tokens=*" %%a in (\'netsh interface show interface ^| find "Dedicated"\') do >> %R% echo XREP netif=%%a',
    'rem devices without a working driver: their device IDs and hardware IDs',
    'for /f "tokens=*" %%a in (\'wmic path Win32_PnPEntity where "ConfigManagerErrorCode<>0" get ConfigManagerErrorCode^,Name /format:csv ^| find ","\') do >> %R% echo XREP problem=%%a',
    'rem (the table format, since /value and csv escape the ampersands in device IDs)',
    'for /f "skip=1 tokens=1" %%a in (\'wmic path Win32_PnPEntity where "ConfigManagerErrorCode<>0" get PNPDeviceID\') do call :hw "%%a"',
    'rem PCI devices with Capabilities bit 0x4 (removable) are what the hot-plug icon offers to eject',
    'for /f "tokens=*" %%a in (\'reg query HKLM\\SYSTEM\\CurrentControlSet\\Enum\\PCI /s /v Capabilities ^| findstr /c:"HKEY" /c:"Capabilities"\') do >> %R% echo XREP pcicaps=%%a',
    'rem no new-hardware wizard',
    'set NEWDEV=no',
    'tasklist | find /i "newdev.exe" > nul && set NEWDEV=running',
    '>> %R% echo XREP newdev=%NEWDEV%',
    'rem the account: UAC, and the token the Run box has (the helper, started from HKLM Run, has the same)',
    'for /f "tokens=3" %%a in (\'reg query "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System" /v EnableLUA ^| find "EnableLUA"\') do >> %R% echo XREP enablelua=%%a',
    'for /f "tokens=*" %%a in (\'whoami /groups ^| find "Mandatory Label"\') do >> %R% echo XREP integrity=%%a',
    'rem the helper: one process, in the desktop session, started by its logon task at the highest level',
    'for /f "tokens=*" %%a in (\'wmic process where "name=\'vmhelper.exe\'" get ProcessId^,SessionId /format:csv ^| find ","\') do >> %R% echo XREP helperproc=%%a',
    'for /f "tokens=*" %%a in (\'schtasks /Query /TN vmhelper /FO LIST /V ^| findstr /c:"Status:" /c:"Run As User:" /c:"Logon Mode:"\') do >> %R% echo XREP helpertask=%%a',
    'for /f "tokens=*" %%a in (\'schtasks /Query /TN vmhelper /XML ^| findstr /c:"<RunLevel>"\') do >> %R% echo XREP helperrunlevel=%%a',
    'set UACPROMPT=no',
    'tasklist | find /i "consent.exe" > nul && set UACPROMPT=showing',
    '>> %R% echo XREP uacprompt=%UACPROMPT%',
    'rem the names a viewer can see',
    '>> %R% echo XREP username=%USERNAME%',
    '>> %R% echo XREP computer=%COMPUTERNAME%',
    'set UD=no',
    'if exist "%SystemDrive%\\Users\\User\\Desktop" set UD=yes',
    '>> %R% echo XREP usersuser=%UD%',
    'for /f "tokens=2 delims==" %%a in (\'wmic computersystem get Workgroup /value ^| find "="\') do for /f %%b in ("%%a") do >> %R% echo XREP workgroup=%%b',
    'rem elevation: the consent prompt was cancelled, so the elevated cmd must not have run',
    'set EL=no',
    'if exist "%PUBLIC%\\vmelevated.txt" set EL=yes',
    '>> %R% echo XREP elevatedcmdran=%EL%',
    'set HW=no',
    '(echo probe> "C:\\vmhelper\\probe.txt") 2>nul',
    'if exist "C:\\vmhelper\\probe.txt" (set HW=yes& del "C:\\vmhelper\\probe.txt")',
    '>> %R% echo XREP helperdirwritable=%HW%',
    'for /f "tokens=*" %%a in (\'reg query "HKLM\\SOFTWARE\\Microsoft\\Security Center" /s 2^>nul ^| find "REG_"\') do >> %R% echo XREP securitycenter=%%a',
    'set ST=not held',
    'for /f "tokens=1,*" %%a in (\'whoami /priv ^| find "SeSystemtimePrivilege"\') do set ST=%%b',
    '>> %R% echo XREP systemtimeprivilege=%ST%',
    'if exist "%TEMP%\\clock-log.txt" for /f "tokens=*" %%a in (\'type "%TEMP%\\clock-log.txt"\') do >> %R% echo XREP clocklog=%%a',
    '>> %R% echo XREP done',
    COM2,
    'type %R% > COM2',
    'start "" explorer ftp://apps/windows/',
    'goto :eof',
    ':hw',
    '>> %R% echo XREP problemid="%~1"',
    'for /f "tokens=3" %%c in (\'reg query "HKLM\\SYSTEM\\CurrentControlSet\\Enum\\%~1" /v HardwareID ^| find "REG_"\') do >> %R% echo XREP problemhw=%%c',
    'goto :eof',
  ]),
  'play.vbs': crlf([
    "' Plays a file through the default playback device and waits for it to end",
    'Set p = CreateObject("WMPlayer.OCX")',
    'p.settings.volume = 100',
    'p.URL = WScript.Arguments(0)',
    'p.controls.play',
    'n = 0',
    'Do While p.playState <> 3 And n < 100',
    '  WScript.Sleep 100: n = n + 1',
    'Loop',
    'reached = p.playState',
    'Do While p.playState = 3 And n < 200',
    '  WScript.Sleep 100: n = n + 1',
    'Loop',
    'WScript.Echo "played=state " & reached & " (3 is playing), then " & p.playState & ", " & (n / 10) & " s"',
    'p.close',
  ]),
  'clock.cmd': crlf([
    '@echo off',
    'cscript //nologo "%~dp0clock.vbs" > "%TEMP%\\clock-now.txt" 2>&1',
    COM2,
    'type "%TEMP%\\clock-now.txt" > COM2',
    'type "%TEMP%\\clock-now.txt" >> "%TEMP%\\clock-log.txt"',
  ]),
  'elevate.vbs': crlf([
    "' Asks for an elevated cmd, as a viewer would with Run as administrator; it would leave a file if it ran",
    'Set sh = CreateObject("Shell.Application")',
    'Set env = CreateObject("WScript.Shell").Environment("PROCESS")',
    'sh.ShellExecute "cmd.exe", "/c echo elevated> """ & env("PUBLIC") & "\\vmelevated.txt""", "", "runas", 1',
  ]),
  'clock.vbs': crlf([
    "' The guest clock in Unix seconds (the time zone is UTC+0 on both images), to 1/64 s",
    't = CDbl(DateDiff("d", DateSerial(1970, 1, 1), Date())) * 86400 + Timer()',
    'WScript.Echo "XREP guestclock=" & Replace(CStr(t), ",", ".")',
  ]),
  'tone.wav': toneWav(TONE),
  'vmcheck.vbs': crlf([
    "' wininet through MSXML2.XMLHTTP: the FTP client Explorer and IE use, passive by \"Use PASV\"",
    'Function Fetch(url)',
    '  On Error Resume Next',
    '  Dim x, t',
    '  Set x = CreateObject("MSXML2.XMLHTTP")',
    '  x.open "GET", url, False',
    '  x.send',
    '  If Err.Number <> 0 Then',
    '    Fetch = "error 0x" & Hex(Err.Number) & " " & Replace(Replace(Err.Description, vbCr, " "), vbLf, " ")',
    '  Else',
    '    t = Replace(Replace(Left(x.responseText, 80), vbCr, " "), vbLf, " ")',
    '    Fetch = "status " & x.status & ", " & LenB(x.responseBody) & " bytes, starts: " & t',
    '  End If',
    'End Function',
    `WScript.Echo "wininet_retr=" & Fetch("ftp://apps/windows/${FILE}")`,
    'WScript.Echo "wininet_list=" & Fetch("ftp://apps/windows/")',
  ]),
  ...(os === 'win10' ? {
    'vmcheck.ps1': crlf([
      '# .NET FtpWebRequest, passive: LIST and RETR over the data ports',
      'function Get-Ftp($url, $method) {',
      '  $r = [System.Net.FtpWebRequest]::Create($url); $r.Method = $method; $r.UsePassive = $true; $r.UseBinary = $true',
      "  $r.Credentials = New-Object System.Net.NetworkCredential('anonymous', 'vmcheck@'); $r.Timeout = 120000",
      '  $resp = $r.GetResponse(); $ms = New-Object System.IO.MemoryStream; $resp.GetResponseStream().CopyTo($ms); $resp.Close()',
      '  return ,$ms.ToArray()',
      '}',
      "try { $b = Get-Ftp 'ftp://apps/windows/' ([System.Net.WebRequestMethods+Ftp]::ListDirectoryDetails); 'dotnet_list=' + ([Text.Encoding]::ASCII.GetString($b).Trim() -replace \"`r?`n\", ' / ') } catch { 'dotnet_list=error ' + $_.Exception.Message }",
      `try { $b = Get-Ftp 'ftp://apps/windows/${FILE}' ([System.Net.WebRequestMethods+Ftp]::DownloadFile); $h = -join ([System.Security.Cryptography.SHA256]::Create().ComputeHash($b) | ForEach-Object { $_.ToString('x2') }); 'dotnet_retr=' + $b.Length + ' bytes sha256 ' + $h } catch { 'dotnet_retr=error ' + $_.Exception.Message }`,
    ]),
  } : {}),
};

const p = await profile(os);
const buildDir = join(DATA, os, 'build');
const tag = values.tag ? `-${values.tag}` : '';
const root = join(buildDir, `verify${tag}`);
const dir = join(root, os);
const runName = `${os}-verify${tag}`;
const shotDir = tag ? join(buildDir, `verify${tag}-shots`) : buildDir;
if (tag) await mkdir(shotDir, { recursive: true });
await rm(root, { recursive: true, force: true });
const mapArgv = swaps.length ? (q) => q.flatMap((a) => swaps.find(([from]) => from === a)?.[1].split('|') ?? [a]) : undefined;
const vm = new ProofVm({
  os, p, log, root, shotDir, seq: 90, runName, mapArgv,
  extra: ['-drive', 'file=/vm/check.iso,media=cdrom,if=ide,index=2,readonly=on,format=raw', ...REPORT_SERIAL],
});
if (tag) vm.launcher = systemdLauncher({ prefix: `vmstream-build-${os}-verify${tag}` });
await makeDirs(vm.hp);
const disk = new Disk();
await disk.clone(join(DATA, os, 'base.qcow2'), join(dir, 'base.qcow2'));
await disk.overlay(join(dir, 'run.qcow2'), 'base.qcow2');
await writeIso(join(dir, 'check.iso'), checkFiles, { volume: 'VMCHECK' });

const catalogue = join(dir, 'catalogue.mjs');
await writeFile(catalogue, `export default ${JSON.stringify([{
  id: 'vmcheck', name: 'vmstream check', version: '1', platform: 'windows', os: ['vista', 'win10'],
  filename: FILE, url: 'https://vmstream.invalid/vmcheck.txt', sha256, size: body.length, date: '2026-09-24',
}])};\nexport const share = { cacheMaxMB: 16, minFreeMB: 0, retryAfterS: 5, waitS: 120 };\n`);
const { share } = await startShare({
  sockets: join(runtimeRoot(), 'build', runName, 'apps'), systems: [os], flat: false,
  cache: join(dir, 'cache'), catalogue, fetch: async () => Readable.from([body]),
}, (m) => log(`share: ${m}`));

const report = new ReportServer(join(dir, 'unused.sock'));
const clocks = [];
report.on('xrep', (k, v, at) => { if (k === 'guestclock') clocks.push({ guest: Number(v), host: at / 1000 }); });
const result = { os, swaps, file: { name: FILE, bytes: body.length, sha256 } };

const runBox = async (command) => {
  await vm.press('win', 'r');
  await sleep(2500);
  await vm.type(command);
  await vm.press('enter');
};
const skew = async () => {
  const n = clocks.length;
  await runBox('cmd /c for %d in (D E F G H I J) do @if exist %d:\\clock.cmd %d:\\clock.cmd');
  const end = Date.now() + 60_000;
  while (clocks.length === n && Date.now() < end) await sleep(200);
  if (clocks.length === n) await vm.shot('verify-clock-timeout').catch(() => {});
  return clocks[n] ? +(clocks[n].guest - clocks[n].host).toFixed(2) : null;
};
const setClock = async (offsetS) => {
  await sleep(1000 - (Date.now() % 1000));
  return askHelper(vm.helperSock, `TIME ${Math.round(Date.now() / 1000) + offsetS}`, 10_000);
};
const bottomLeft = (r) => { const m = /^BOX (-?\d+) (-?\d+) /.exec(r ?? ''); return Boolean(m) && Number(m[1]) < 100 && Number(m[2]) > 680; };

try {
  await vm.start();
  log(`${os}: sandbox ${vm.argv().find((a) => a.startsWith('on,'))}`);
  report.attachSerial(join(vm.hp.run, 'report.sock'));
  await vm.settle('desktop', { quietMs: 10_000, timeoutMs: 10 * 60_000, tolerance: 2000, also: (f) => looksLikeDesktop(f) });
  result.helper = await vm.helper({ timeoutMs: 120_000 });
  const desktopAt = Date.now();
  await sleep(Math.max(0, desktopAt + 11 * 60_000 - Date.now()));
  result.list = await listHelper(vm.helperSock);
  result.tray = result.list.filter((l) => / 43\|/.test(l) && Number(l.split(' ')[0]) > 800).map((l) => l.split('|')[1]);
  await vm.shot('verify-tray-11min');

  await vm.press('win');
  await sleep(2500);
  await vm.shot('verify-start-open');
  const findUser = await askHelper(vm.helperSock, 'FIND User');
  if (os === 'win10') {
    await vm.click(24, 116);
    await sleep(1500);
    await vm.shot('verify-start-expanded');
    await vm.press('esc');
    await sleep(800);
  }
  await vm.press('esc');
  await sleep(1500);
  const find = await askHelper(vm.helperSock, 'FIND Start');
  result.startRepro = { findUserInStart: findUser, find, ping: await askHelper(vm.helperSock, 'PING'), bottomLeft: bottomLeft(find) };
  log(`${os}: after Start opened and closed: FIND Start -> ${JSON.stringify(find)}, PING -> ${JSON.stringify(result.startRepro.ping)}`);

  result.time = { skewAtBoot: await skew() };
  result.time.backReply = await setClock(-3600);
  const back = await skew();
  result.time.skewAfterBack = back === null ? null : +(back + 3600).toFixed(2);
  result.time.nowReply = await setClock(0);
  result.time.skewAfterNow = await skew();
  log(`${os}: TIME ${JSON.stringify(result.time)}`);

  await runBox('cmd /c for %d in (D E F G H I J) do @if exist %d:\\elevate.vbs start "" wscript %d:\\elevate.vbs');
  await sleep(5000);
  await vm.shot('verify-elevation-prompt');
  await vm.press('esc');
  await sleep(3000);
  await vm.shot('verify-elevation-cancelled');

  const tRun = Date.now();
  await runBox('cmd /c for %d in (D E F G H I J) do @if exist %d:\\vmcheck.cmd %d:\\vmcheck.cmd');
  const facts = await Promise.race([report.wait(), sleep(8 * 60_000).then(() => null)]);
  if (!facts) {
    await vm.shot('verify-timeout');
    throw new Error(`${os}: no check report after 8 min`);
  }
  const tReport = Date.now();
  result.facts = facts;
  result.dotnetSha256Matches = facts.dotnet_retr?.endsWith(sha256) ?? null;
  result.audio = {
    tone: { hz: TONE.hz, dbfs: +(20 * Math.log10(TONE.amp)).toFixed(1) },
    before: vm.audio?.window(tRun - 20_000, tRun),
    during: vm.audio?.window(tRun, tReport),
    fifoBytes: vm.audio?.bytes,
  };
  log(`${os}: audio ${JSON.stringify(result.audio)}`);
  await sleep(15_000);
  await vm.shot('verify-explorer');

  await vm.press('win', 'd');
  await sleep(2000);
  await vm.click(700, 330);
  await sleep(1000);
  await vm.press('l_alt', 'f4');
  await sleep(3000);
  await vm.shot('verify-alt-f4');
  await vm.press('enter');
  await sleep(20_000);
  const running = (await vm.launcher.isActive(1)) && (await vm.vm?.status().catch(() => null)) === 'running';
  result.altF4 = { stillRunning: running, ping: running ? await askHelper(vm.helperSock, 'PING') : null };
  if (running) await vm.shot('verify-after-alt-f4');
  log(`${os}: ${JSON.stringify(result)}`);
} finally {
  await report.close();
  await vm.stop().catch(() => {});
  await share.close();
  if (!values.keep) await rm(root, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
}
