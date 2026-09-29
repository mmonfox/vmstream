import { join } from 'node:path';
import { mkdir, rm } from 'node:fs/promises';
import { VMS } from './slots.js';

export const HUB_KEY = 'lan';
const PROFILE = { memoryMax: '128M', cpuQuota: '25%' };

export function hubArgv(units = VMS) {
  const a = ['qemu-system-x86_64', '-machine', 'none', '-nodefaults', '-no-user-config', '-display', 'none', '-monitor', 'none', '-serial', 'none', '-parallel', 'none'];
  for (const u of units) {
    a.push('-netdev', `dgram,id=p${u},local.type=unix,local.path=/run/lan/hub/vm${u}/lan.sock,remote.type=unix,remote.path=/run/lan/vm${u}/lan.sock`);
    a.push('-netdev', `hubport,id=h${u},hubid=0,netdev=p${u}`);
  }
  return a;
}

const hubBwrap = (argv, lanDir, pathEnv) => [
  'bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
  '--ro-bind', '/nix/store', '/nix/store',
  '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
  '--bind', lanDir, '/run/lan',
  '--setenv', 'PATH', pathEnv,
  '--', ...argv,
];

export async function ensureLanHub({ launcher, runRoot, pathEnv, log = () => {} }) {
  if (await launcher.isActive(HUB_KEY)) return false;
  const lan = join(runRoot, 'lan');
  for (const u of VMS) {
    await mkdir(join(lan, `vm${u}`), { recursive: true, mode: 0o700 });
    await mkdir(join(lan, 'hub', `vm${u}`), { recursive: true, mode: 0o700 });
    await rm(join(lan, 'hub', `vm${u}`, 'lan.sock'), { force: true });
  }
  await launcher.start({ vm: HUB_KEY, os: 'lan', profile: PROFILE, argv: hubBwrap(hubArgv(), lan, pathEnv) });
  log('LAN hub started');
  return true;
}

export async function stopLanHub(launcher) {
  if (!await launcher.isActive(HUB_KEY)) return;
  const h = launcher.handle(HUB_KEY);
  await h.kill();
  await h.exited;
}
