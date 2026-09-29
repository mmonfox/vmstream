import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeRoot } from '../core/sandbox.js';
import { storeNode } from '../share/launch.js';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

export function statesPaths({ repo = REPO, dataRoot = process.env.VMSTREAM_DATA || join(repo, 'data'), runRoot = runtimeRoot(), stage = process.env.VMSTREAM_STAGE || '/dev/shm/vmstream' } = {}) {
  return {
    code: join(repo, 'states'),
    data: join(dataRoot, 'states'),
    run: join(runRoot, 'states'),
    socket: join(runRoot, 'states', 'states.sock'),
    stage,
  };
}

export const serverArgv = (node, p, bwrap = 'bwrap', { workers = null } = {}) => [
  bwrap, '--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--cap-drop', 'ALL',
  '--ro-bind', '/nix/store', '/nix/store',
  '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
  '--setenv', 'HOME', '/tmp',
  '--setenv', 'MALLOC_MMAP_THRESHOLD_', '131072',
  '--ro-bind', p.code, '/app/states',
  '--bind', p.stage, '/stage',
  '--bind', p.data, '/data',
  '--bind', p.run, '/run/states',
  '--chdir', '/',
  '--', node, '/app/states/main.js', '--socket', '/run/states/states.sock', '--stage', '/stage', '--data', '/data',
  ...(workers ? ['--workers', String(workers)] : []),
];

function shutdown(socket, timeoutMs) {
  return new Promise((resolve) => {
    const c = net.connect(socket);
    const done = () => { c.destroy(); resolve(); };
    c.setTimeout(timeoutMs, done);
    c.on('error', done);
    c.on('connect', () => c.write(`${JSON.stringify({ id: 1, op: 'shutdown' })}\n`));
    c.on('data', done);
    c.on('close', done);
  });
}

if (import.meta.main) {
  const node = await storeNode();
  const p = statesPaths();
  for (const d of [p.data, p.run, p.stage, join(p.stage, 'vm1'), join(p.stage, 'vm2')]) await mkdir(d, { recursive: true, mode: 0o700 });
  const argv = serverArgv(node, p);
  const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit' });
  let stopping = false;
  child.on('exit', (code, sig) => {
    if (!stopping) console.log(`[states] store exited (${sig ?? code})`);
    process.exit(stopping ? 0 : 1);
  });
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await shutdown(p.socket, 110_000);
    setTimeout(() => child.kill('SIGKILL'), 5000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
