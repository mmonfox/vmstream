import { execFile, spawn, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { systemdRun } from './sandbox.js';

const run = promisify(execFile);

const absolute = (tool) => execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();

export function systemdLauncher({ prefix = 'vmstream' } = {}) {
  const unit = (vm) => `${prefix}-vm${vm}`;
  const state = (u) => run('systemctl', ['--user', 'show', '-p', 'ActiveState', '--value', u]).then((r) => r.stdout.trim(), () => 'inactive');
  const handle = (vm) => {
    const u = unit(vm);
    let exited = null;
    return {
      unit: u,
      get exited() {
        exited ??= (async () => {
          for (;;) {
            const s = await state(u);
            if (s === 'inactive' || s === 'failed' || s === '') return s;
            await sleep(100);
          }
        })();
        return exited;
      },
      kill: () => run('systemctl', ['--user', 'stop', u]).then(() => {}, () => {}),
    };
  };
  let bwrapPath = null;
  return {
    unit,
    handle,
    async isActive(vm) {
      return ['active', 'activating', 'reloading'].includes(await state(unit(vm)));
    },
    async setMemoryMax(vm, bytes) {
      await run('systemctl', ['--user', 'set-property', '--runtime', `${unit(vm)}.service`, `MemoryMax=${Math.round(bytes)}`]);
    },
    async start({ vm, profile, argv }) {
      if (await this.isActive(vm)) throw new Error(`${unit(vm)} is already running`);
      bwrapPath ??= absolute(argv[0]);
      const full = systemdRun([bwrapPath, ...argv.slice(1)], profile, vm, unit(vm));
      await run(full[0], full.slice(1));
      return handle(vm);
    },
  };
}

export function spawnLauncher({ prefix = 'vmstream' } = {}) {
  const running = new Map();
  const handleOf = (vm) => {
    const r = running.get(vm);
    if (!r) throw new Error('nothing to attach to');
    return { unit: `${prefix}-vm${vm}`, exited: r.exited, kill: async () => { r.proc.kill('SIGKILL'); await r.exited; } };
  };
  return {
    unit: (vm) => `${prefix}-vm${vm}`,
    async isActive(vm) { return running.has(vm); },
    handle: handleOf,
    async start({ vm, argv }) {
      if (running.has(vm)) throw new Error(`${prefix}-vm${vm} is already running`);
      const proc = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'ignore', 'ignore'] });
      const exited = once(proc, 'exit').finally(() => { if (running.get(vm)?.proc === proc) running.delete(vm); });
      running.set(vm, { proc, exited });
      return handleOf(vm);
    },
  };
}

let hasSystemd = null;
export function userSystemd() {
  if (hasSystemd === null) {
    try {
      const out = execFileSync('systemctl', ['--user', 'is-system-running'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
      hasSystemd = ['running', 'degraded', 'starting'].includes(out);
    } catch (e) {
      hasSystemd = ['running', 'degraded', 'starting'].includes(String(e.stdout ?? '').trim());
    }
  }
  return hasSystemd;
}

export function hostLauncher(o = {}) {
  const want = process.env.VMSTREAM_LAUNCHER;
  return want === 'spawn' || (want !== 'systemd' && !userSystemd()) ? spawnLauncher(o) : systemdLauncher(o);
}
