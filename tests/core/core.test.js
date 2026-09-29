import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { access, constants, mkdtemp, readFile, stat, rm, writeFile, utimes } from 'node:fs/promises';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { qcode, charKeys } from '../../core/keys.js';
import { loadProfiles } from '../../core/profiles.js';
import { qemuArgv } from '../../core/qemu.js';
import { hostPaths, makeDirs, bwrap, toolPath, systemdRun } from '../../core/sandbox.js';
import { VMCtl } from '../../core/vmctl.js';

const ROOT = new URL('../../', import.meta.url).pathname;
const profiles = await loadProfiles(join(ROOT, 'config/guests.js'));
const CONNECT = 'socat - UNIX-CONNECT:{path}';

test('every stage keyboard key has a qcode', () => {
  const stageKeys = ("esc f1 f12 ` 1 0 - = bksp del tab q p [ ] \\ home caps a l ; ' enter pgup l_shift z m , . / " +
    'r_shift up pgdn l_ctrl win l_alt space r_alt menu r_ctrl left down right numlock num/ num* num- num7 num+ numenter num0 num.').split(' ');
  for (const k of stageKeys) assert.ok(qcode(k), k);
});

test('typed characters map to keys', () => {
  assert.deepEqual(charKeys('A'), ['l_shift', 'a']);
  assert.deepEqual(charKeys('?'), ['l_shift', '/']);
  assert.deepEqual(charKeys('\n'), ['enter']);
  assert.equal(charKeys('é'), null);
});

test('every system has a profile', () => {
  assert.deepEqual(Object.keys(profiles).sort(), ['android', 'minecraft', 'sm64', 'templeos', 'tinycore', 'ubuntu', 'vista', 'win10', 'win98', 'xp']);
  assert.equal(profiles.templeos.lan, false);
  assert.deepEqual(profiles.templeos.size, [640, 480]);
});

test('guest network has no way out', () => {
  const a = qemuArgv(profiles.vista, 1, { connect: CONNECT });
  const user = a[a.indexOf('-netdev') + 1];
  assert.match(user, /restrict=on/);
  assert.doesNotMatch(user, /hostfwd/);
  assert.ok(user.includes('guestfwd=tcp:10.0.2.100:21-cmd:socat - UNIX-CONNECT:/run/apps/21.sock'));
  assert.ok(a.some((x) => x.startsWith('dgram,id=lan')));
  const t = qemuArgv(profiles.templeos, 2, { connect: CONNECT });
  assert.ok(!t.some((x) => x.startsWith('dgram')) && !t.includes('usb-tablet'));
});

test('the Windows guests and Android get the guest helper on COM1, TempleOS no serial port at all', () => {
  const HELPER = ['-chardev', 'socket,id=helper,path=/run/vm/helper.sock,server=on,wait=off', '-serial', 'chardev:helper'];
  for (const os of ['vista', 'xp', 'win98', 'win10', 'android']) {
    const a = qemuArgv(profiles[os], 1, { connect: CONNECT });
    assert.equal(profiles[os].helper, true);
    const i = a.indexOf('-chardev');
    assert.deepEqual(a.slice(i, i + 4), HELPER, os);
    assert.equal(a.filter((x) => x === '-serial').length, 1, `${os}: one serial port, COM1`);
  }
  assert.equal(profiles.android.helperTimeoutMs, 10000, 'uiautomator is slow');
  assert.equal(profiles.win10.helperTimeoutMs, 2000);
  for (const os of ['templeos']) {
    const a = qemuArgv(profiles[os], 1, { connect: CONNECT });
    assert.equal(profiles[os].helper, false);
    assert.ok(!a.includes('-chardev') && !a.includes('-serial'), os);
  }
});

test('a guest profile with a helper that is not true or false is refused', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-profiles-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'guests.js');
  const src = (helper) => `export const defaults = { memoryMb: 512, cpus: 1, machine: 'pc', vga: 'std', nic: 'e1000', pointer: 'tablet', audio: 'hda', lan: true, helper: false, helperTimeoutMs: 2000, mouseScale: 1, bootCentred: false, pointerWarps: false, needsBaseState: false, baseKeys: [], gpu: false, setsClock: true, blackGuard: true, lanPerSlot: false, mode: '800x600', extra: [] };
export const systems = { xp: { label: 'XP', helper: ${helper} } };\n`;
  await writeFile(file, src('true'));
  assert.equal((await loadProfiles(file)).xp.helper, true);
  await writeFile(file, src("'yes'"));
  await utimes(file, new Date(), new Date(Date.now() + 5000));
  await assert.rejects(loadProfiles(file), /xp: helper must be true or false/);
  await writeFile(file, src('true').replace("helper: true }", "helper: true, helperTimeoutMs: 5 }"));
  await utimes(file, new Date(), new Date(Date.now() + 10_000));
  await assert.rejects(loadProfiles(file), /xp: helperTimeoutMs must be/);
});

test('sandbox sees only its own paths, and the peer LAN dir read-only', () => {
  const hp = hostPaths('/d', 'vista', 1, '/r');
  const b = bwrap(['qemu-system-x86_64'], hp, '/x');
  assert.ok(b.includes('--unshare-all'));
  assert.equal(b[b.indexOf(hp.lanPeer) - 1], '--ro-bind');
  assert.equal(b[b.indexOf(hp.apps) - 1], '--ro-bind');
  assert.ok(!b.some((x) => x.startsWith(process.env.HOME)));
});

const canBoot = await access('/dev/kvm', constants.W_OK).then(() => true, () => false) &&
  (() => { try { execFileSync('sh', ['-c', 'command -v bwrap && command -v qemu-img && command -v socat']); return true; } catch { return false; } })();

const run = promisify(execFile);
const quiet = (cmd, args) => run(cmd, args).then((r) => r.stdout.trim(), () => '');
const userSystemd = (() => { try { execFileSync('systemctl', ['--user', 'show', '-p', 'Version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const UNIT = `vmstream-smoke${process.pid}`;

async function boot(p, hp, incoming = false) {
  const argv = bwrap(qemuArgv(p, 1, { connect: CONNECT, incoming }), hp, await toolPath('qemu-system-x86_64', 'socat'));
  let q;
  if (userSystemd) {
    argv[0] = execFileSync('sh', ['-c', 'command -v bwrap'], { encoding: 'utf8' }).trim();
    const cmd = systemdRun(argv, p, 1, UNIT).filter((a) => a !== '--collect');
    await run(cmd[0], cmd.slice(1));
    const log = () => quiet('journalctl', ['--user', '-u', UNIT, '-n', '20', '--no-pager', '-o', 'cat']).then((t) => t || 'failed');
    q = {
      async exit() {
        for (;;) {
          const state = await quiet('systemctl', ['--user', 'show', '-p', 'ActiveState', '--value', UNIT]);
          if (state === 'inactive' || state === 'failed' || state === '') return state === 'failed' ? await log() : 0;
          await sleep(50);
        }
      },
      async kill() {
        await quiet('systemctl', ['--user', 'stop', UNIT]);
        await quiet('systemctl', ['--user', 'reset-failed', UNIT]);
      },
    };
  } else {
    const proc = spawn(argv[0], argv.slice(1), { stdio: 'ignore' });
    proc.unref();
    const exited = once(proc, 'exit');
    q = { exit: async () => (await exited)[0], kill: async () => { proc.kill('SIGKILL'); await exited; } };
  }
  q.vm = new VMCtl('smoke', join(hp.run, 'qmp.sock'), p.size, p.pointer);
  await q.vm.connect();
  return q;
}

async function stop(q) {
  if (!q) return;
  await Promise.race([q.vm.quit().catch(() => {}), sleep(2000)]);
  q.vm.close();
  await q.kill();
}

test('smoke: boot, drive, screendump, hibernate, resume', { skip: !canBoot && 'needs KVM, bwrap, qemu-img, socat', timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-smoke-'));
  let q = null;
  t.after(async () => {
    await stop(q);
    await rm(dir, { recursive: true, force: true });
  });
  {
    const p = profiles.vista, hp = hostPaths(join(dir, 'data'), 'vista', 1, join(dir, 'run'));
    await makeDirs(hp);
    execFileSync('qemu-img', ['create', '-q', '-f', 'qcow2', join(hp.data, 'run.qcow2'), '1G']);

    q = await boot(p, hp);
    let { vm } = q;
    assert.equal(await vm.status(), 'running');
    await vm.combo(['l_ctrl', 'l_alt', 'del']);
    await vm.click(512, 384);
    await vm.drag(100, 100, 300, 200, 200);
    execFileSync('qemu-img', ['create', '-q', '-f', 'qcow2', '-b', '../run.qcow2', '-F', 'qcow2', join(hp.data, 'state/ov1.qcow2')]);
    await vm.snapshot('/vm/state/snap1.mig', '/vm/state/ov1.qcow2', 'ov1');
    assert.equal(await vm.status(), 'running');
    assert.ok((await stat(join(hp.data, 'state/snap1.mig'))).size > 1_000_000);
    await vm.screendump('/vm/state/shot.png');
    assert.deepEqual([...(await readFile(join(hp.data, 'state/shot.png'))).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    await vm.hibernate('/vm/state/hib.mig');
    assert.ok((await stat(join(hp.data, 'state/hib.mig'))).size > 1_000_000);
    await vm.quit(); vm.close();
    assert.equal(await q.exit(), 0);
    q = null;

    q = await boot(p, hp, true);
    ({ vm } = q);
    await vm.resumeFrom('/vm/state/hib.mig');
    assert.equal(await vm.status(), 'running');
    await vm.quit(); vm.close();
    assert.equal(await q.exit(), 0);
    q = null;
  }
});
