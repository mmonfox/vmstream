import { spawn, execFileSync } from 'node:child_process';
import { mkdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeRoot } from '../core/sandbox.js';
import { APPS_IP, APPS_PORTS } from '../core/qemu.js';
import { writeSystemsFile } from '../config/systems.js';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

export function sharePaths({ repo = REPO, dataRoot = process.env.VMSTREAM_DATA || join(repo, 'data'), runRoot = runtimeRoot() } = {}) {
  return {
    code: join(repo, 'share'),
    config: join(repo, 'config'),
    cache: join(dataRoot, 'apps-cache'),
    local: join(dataRoot, 'apps-local'),
    apps: join(runRoot, 'apps'),
    fetch: join(runRoot, 'apps-fetch'),
  };
}

const base = (bwrap = 'bwrap') => [
  bwrap, '--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--cap-drop', 'ALL',
  '--ro-bind', '/nix/store', '/nix/store',
  '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
  '--setenv', 'HOME', '/tmp',
];

const codeBinds = (p) => ['--ro-bind', p.code, '/app/share', '--ro-bind', p.config, '/app/config'];

export const serverArgv = (node, p, { ip = APPS_IP, ports = APPS_PORTS } = {}, bwrap = 'bwrap') => [
  ...base(bwrap), ...codeBinds(p),
  '--bind', p.cache, '/cache',
  '--bind', p.apps, '/run/apps',
  '--ro-bind', p.local, '/local',
  '--setenv', 'VMSTREAM_SYSTEMS', '/local/systems.json',
  '--ro-bind', p.fetch, '/run/fetch',
  '--chdir', '/',
  '--', node, '/app/share/main.js',
  '--sockets', '/run/apps', '--cache', '/cache', '--fetcher', '/run/fetch/fetch.sock',
  '--catalogue', '/app/config/catalogue.js', '--local', '/local', '--ip', ip, '--ports', ports.join(','),
];

export const FETCHER_NET = Object.freeze({ addr: '10.0.3.2', gateway: '10.0.3.1', dns: '169.254.53.53' });
export const pastaArgs = (n = FETCHER_NET) => [
  '--config-net', '--quiet', '-4', '-a', n.addr, '-n', '24', '-g', n.gateway,
  '--no-map-gw', '-t', 'none', '-u', 'none', '-T', 'none', '-U', 'none', '--dns-forward', n.dns,
  '--no-dhcp', '--no-ndp', '--no-dhcpv6', '--no-ra', '--no-icmp',
];

const NFT_INIT = 'nft="$1"; rules="$2"; shift 2; "$nft" -f "$rules" && exec "$@"';

export const fetcherArgv = (node, p, t = TOOL_NAMES, {
  cmd = ['--use-bundled-ca', '/app/share/fetcher.js', 'serve', '--socket', '/run/fetch/fetch.sock', '--catalogue', '/app/config/catalogue.js'],
  binds = [],
} = {}) => [
  t.pasta, ...pastaArgs(), '--',
  '/bin/sh', '-c', NFT_INIT, 'fetcher-init', t.nft, join(p.code, 'sandbox', 'fetcher.nft'),
  ...base(t.bwrap), '--share-net', '--unshare-user', '--uid', '1000', '--gid', '1000', ...codeBinds(p),
  '--ro-bind', join(p.code, 'sandbox', 'resolv.conf'), '/etc/resolv.conf',
  '--bind', p.fetch, '/run/fetch',
  ...binds,
  '--chdir', '/',
  '--', node, ...cmd,
];

export const TOOL_NAMES = Object.freeze({ pasta: 'pasta', nft: 'nft', bwrap: 'bwrap' });

export async function findTools(names = TOOL_NAMES) {
  const out = {};
  for (const [k, name] of Object.entries(names)) {
    try {
      out[k] = execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
    } catch {
      return null;
    }
  }
  return out;
}

export async function storeNode(execPath = process.execPath) {
  const node = await realpath(execPath);
  if (!node.startsWith('/nix/store/')) throw new Error(`node is ${node}, not in /nix/store: run inside nix-shell`);
  return node;
}

if (import.meta.main) {
  const node = await storeNode();
  const tools = await findTools();
  if (!tools) throw new Error('needs pasta, nft and bwrap on PATH: run inside nix-shell');
  const p = sharePaths();
  for (const d of [p.cache, p.apps, p.fetch]) await mkdir(d, { recursive: true, mode: 0o700 });
  await mkdir(p.local, { recursive: true, mode: 0o755 });
  writeSystemsFile(join(p.local, 'systems.json'));
  const children = [];
  let stopping = false;
  const stop = (code) => {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    for (const c of children) c.kill('SIGTERM');
    setTimeout(() => process.exit(code), 2000).unref();
  };
  for (const [name, argv] of [['fetcher', fetcherArgv(node, p, tools)], ['server', serverArgv(node, p, {}, tools.bwrap)]]) {
    const c = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'inherit', 'inherit'] });
    c.on('exit', (code, sig) => {
      console.error(`apps-share: ${name} exited (${sig ?? code})`);
      stop(stopping ? 0 : 1);
    });
    children.push(c);
  }
  process.once('SIGTERM', () => stop(0));
  process.once('SIGINT', () => stop(0));
}
