import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { hostPaths } from '../../core/sandbox.js';
import { hubArgv, ensureLanHub, HUB_KEY } from '../../core/lanhub.js';

test("each slot's LAN card reaches its own port on the hub; one kept off the LAN reaches nothing", () => {
  for (const unit of [1, 2, 3, 4]) {
    const hp = hostPaths('/d', 'vista', unit, '/r');
    assert.deepEqual([hp.lanSelf, hp.lanPeer], [`/r/lan/vm${unit}`, `/r/lan/hub/vm${unit}`]);
  }
  const off = hostPaths('/d', 'vista@vm3', 3, '/r', { isolatedLan: true });
  assert.deepEqual([off.lanSelf, off.lanPeer], ['/r/lan/vm3-off', '/r/lan/vm3-void']);
});

test('the hub is a QEMU with no machine: a port for each slot, all on one hub', () => {
  const a = hubArgv();
  assert.deepEqual(a.slice(0, 3), ['qemu-system-x86_64', '-machine', 'none']);
  const nets = a.filter((x, i) => a[i - 1] === '-netdev');
  assert.equal(nets.filter((n) => n.startsWith('dgram,')).length, 4);
  assert.equal(nets.filter((n) => /^hubport,.*hubid=0,netdev=p\d$/.test(n)).length, 4);
  assert.ok(nets.includes('dgram,id=p3,local.type=unix,local.path=/run/lan/hub/vm3/lan.sock,remote.type=unix,remote.path=/run/lan/vm3/lan.sock'));
  assert.ok(!a.includes('-device'), 'no NIC of its own');
});

test('ensureLanHub starts it once, in a sandbox that binds only the LAN dir', async () => {
  const runRoot = await mkdtemp('/tmp/lh-');
  const started = [];
  const launcher = { isActive: async (k) => started.some((s) => s.vm === k), start: async (o) => { started.push(o); } };
  try {
    assert.equal(await ensureLanHub({ launcher, runRoot, pathEnv: '/bin' }), true);
    assert.equal(await ensureLanHub({ launcher, runRoot, pathEnv: '/bin' }), false, 'running already');
    assert.equal(started.length, 1);
    const { vm, argv } = started[0];
    assert.equal(vm, HUB_KEY);
    assert.equal(argv[argv.indexOf(join(runRoot, 'lan')) - 1], '--bind');
    assert.ok(argv.includes('--unshare-all') && !argv.includes('/dev/kvm'));
  } finally {
    await rm(runRoot, { recursive: true, force: true });
  }
});

const has = (tool) => { try { execFileSync('sh', ['-c', `command -v ${tool}`], { stdio: 'ignore' }); return true; } catch { return false; } };

test('a frame from one slot reaches every other slot', { skip: !(has('qemu-system-x86_64') && has('socat')) && 'needs qemu and socat (nix-shell)' }, async (t) => {
  const dir = await mkdtemp('/tmp/lh-');
  const lan = join(dir, 'lan');
  for (const u of [1, 2, 3, 4]) {
    await mkdir(join(lan, `vm${u}`), { recursive: true });
    await mkdir(join(lan, 'hub', `vm${u}`), { recursive: true });
  }
  const procs = [];
  t.after(async () => { for (const p of procs) p.kill('SIGKILL'); await rm(dir, { recursive: true, force: true }); });
  const argv = hubArgv().map((x) => x.replaceAll('/run/lan', lan));
  procs.push(spawn(argv[0], argv.slice(1), { stdio: 'ignore' }));
  for (let i = 0; i < 50; i++) {
    if (await readFile(join(lan, 'hub', 'vm4', 'lan.sock')).catch((e) => e.code !== 'ENOENT')) break;
    await sleep(100);
  }
  const got = {};
  for (const u of [2, 3, 4]) {
    const p = spawn('socat', ['-u', `UNIX-RECV:${join(lan, `vm${u}`, 'lan.sock')}`, '-']);
    got[u] = '';
    p.stdout.on('data', (d) => { got[u] += d; });
    procs.push(p);
  }
  await sleep(300);
  const frame = `from-1-${'x'.repeat(60)}`;
  const send = spawn('socat', ['-u', '-', `UNIX-SENDTO:${join(lan, 'hub', 'vm1', 'lan.sock')},bind=${join(lan, 'vm1', 'lan.sock')}`]);
  procs.push(send);
  send.stdin.end(frame);
  for (let i = 0; i < 30 && ![2, 3, 4].every((u) => got[u]); i++) await sleep(100);
  assert.deepEqual([got[2], got[3], got[4]], [frame, frame, frame]);
});
