import { mkdir, realpath } from 'node:fs/promises';
import { realpathSync, existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';

export const runtimeRoot = () => join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, 'vmstream');

export function hostPaths(dataRoot, machine, slot, root = runtimeRoot(), { isolatedLan = false, stageRoot = null } = {}) {
  const base = String(machine).split('@')[0];
  return {
    data: join(dataRoot, machine),
    run: join(root, `vm${slot}`),
    lanSelf: isolatedLan ? join(root, 'lan', `vm${slot}-off`) : join(root, 'lan', `vm${slot}`),
    lanPeer: isolatedLan ? join(root, 'lan', `vm${slot}-void`) : join(root, 'lan', 'hub', `vm${slot}`),
    apps: join(root, 'apps', base),
    stage: stageRoot ? join(stageRoot, `vm${slot}`) : null,
  };
}

export async function makeDirs(hp) {
  for (const d of [join(hp.data, 'state'), hp.run, hp.lanSelf, hp.lanPeer, hp.apps, hp.stage]) if (d) await mkdir(d, { recursive: true, mode: 0o700 });
}

export async function toolPath(...tools) {
  const dirs = [];
  for (const t of tools) {
    const found = execFileSync('sh', ['-c', `command -v ${t}`], { encoding: 'utf8' }).trim();
    const d = dirname(await realpath(found));
    if (!dirs.includes(d)) dirs.push(d);
  }
  return dirs.join(':');
}

export function gpuSandbox({ render = '/dev/dri/renderD128', driver = '/run/opengl-driver' } = {}) {
  const drv = realpathSync(driver);
  const pci = realpathSync(`/sys/class/drm/${basename(render)}/device`);
  const dev = ['/dev/nvidia0', '/dev/nvidiactl'].filter((d) => existsSync(d));
  return {
    devices: [render, ...dev],
    sys: ['/sys/class/drm', '/sys/dev/char', pci],
    env: {
      LD_LIBRARY_PATH: `${drv}/lib`,
      __EGL_VENDOR_LIBRARY_DIRS: `${drv}/share/glvnd/egl_vendor.d`,
      __EGL_EXTERNAL_PLATFORM_CONFIG_DIRS: `${drv}/share/egl/egl_external_platform.d`,
      GBM_BACKENDS_PATH: `${drv}/lib/gbm`,
      ...(dev.length ? { GBM_BACKEND: 'nvidia-drm' } : {}),
    },
  };
}

export const bwrap = (qemuArgv, hp, pathEnv, gpu = null) => [
  'bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
  '--ro-bind', '/nix/store', '/nix/store',
  '--dev', '/dev', '--dev-bind', '/dev/kvm', '/dev/kvm',
  ...(gpu ? gpu.devices.flatMap((d) => ['--dev-bind', d, d]) : []),
  ...(gpu ? gpu.sys.flatMap((d) => ['--ro-bind', d, d]) : []),
  '--proc', '/proc', '--tmpfs', '/tmp',
  '--bind', hp.data, '/vm',
  '--bind', hp.run, '/run/vm',
  '--bind', hp.lanSelf, '/run/lan/self',
  '--ro-bind', hp.lanPeer, '/run/lan/peer',
  '--ro-bind', hp.apps, '/run/apps',
  ...(hp.stage ? ['--bind', hp.stage, '/run/stage'] : []),
  '--setenv', 'PATH', pathEnv,
  ...(gpu ? Object.entries(gpu.env).flatMap(([k, v]) => ['--setenv', k, v]) : []),
  '--', ...qemuArgv,
];

export const unitName = (slot) => `vmstream-vm${slot}`;

export const systemdRun = (argv, p, slot, unit = unitName(slot)) => [
  'systemd-run', '--user', '--quiet', '--collect', '--unit', unit,
  '-p', `MemoryMax=${p.memoryMax}`, '-p', 'MemorySwapMax=0',
  '-p', `CPUQuota=${p.cpuQuota}`, '-p', 'TasksMax=512',
  '--', ...argv,
];
