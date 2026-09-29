import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, realpath, readFile, writeFile } from 'node:fs/promises';
import { tmpdir, networkInterfaces } from 'node:os';
import net from 'node:net';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { serverArgv, fetcherArgv, sharePaths, findTools, FETCHER_NET } from '../launch.js';
import { FtpClient } from './helpers.js';
import { writeSystemsFile } from '../../config/systems.js';

const p = sharePaths({ repo: '/repo', dataRoot: '/data', runRoot: '/run/user/1/vmstream' });
const pairs = (argv, flag) => argv.flatMap((x, i) => (x === flag ? [[argv[i + 1], argv[i + 2]]] : []));

test('the server sandbox has no network and writes only its cache and sockets', () => {
  const a = serverArgv('/nix/store/n/bin/node', p);
  assert.ok(a.includes('--unshare-all') && !a.includes('--share-net'));
  assert.ok(a.includes('--clearenv') && a.includes('--die-with-parent') && a.includes('--new-session'));
  assert.deepEqual(pairs(a, '--bind'), [['/data/apps-cache', '/cache'], ['/run/user/1/vmstream/apps', '/run/apps']]);
  assert.deepEqual(pairs(a, '--ro-bind').map(([s]) => s), ['/nix/store', '/repo/share', '/repo/config', '/data/apps-local', '/run/user/1/vmstream/apps-fetch']);
  assert.equal(a[a.indexOf('--local') + 1], '/local', 'the files built here, read-only');
  assert.equal(a[a.indexOf('VMSTREAM_SYSTEMS') + 1], '/local/systems.json', 'the systems, from the list core writes there');
  assert.ok(!a.some((x) => x.startsWith('/home') || x.startsWith('/etc')));
  assert.equal(a[a.indexOf('--ports') + 1], '21,30000,30001,30002,30003,30004,30005,30006,30007,30008,30009');
});

test('the fetcher runs in pasta\'s namespace with no way back to the host, rules first, then bwrap', () => {
  const a = fetcherArgv('/nix/store/n/bin/node', p);
  const cut = a.indexOf('--');
  const pasta = a.slice(0, cut);
  assert.equal(pasta[0], 'pasta');
  for (const opt of ['--config-net', '--no-map-gw', '-4']) assert.ok(pasta.includes(opt), opt);
  for (const opt of ['-t', '-u', '-T', '-U']) assert.equal(pasta[pasta.indexOf(opt) + 1], 'none', opt);
  assert.ok(!pasta.some((x) => /map-host-loopback|map-guest-addr|splice-only/.test(x)));
  assert.equal(pasta[pasta.indexOf('--dns-forward') + 1], FETCHER_NET.dns);
  assert.deepEqual(a.slice(cut + 1, cut + 3), ['/bin/sh', '-c']);
  assert.ok(a.includes('/repo/share/sandbox/fetcher.nft'));
  const bw = a.slice(a.indexOf('bwrap'));
  for (const opt of ['--unshare-all', '--share-net', '--unshare-user', '--cap-drop', '--clearenv']) assert.ok(bw.includes(opt), opt);
  assert.deepEqual(pairs(bw, '--bind'), [['/run/user/1/vmstream/apps-fetch', '/run/fetch']]);
  assert.deepEqual(pairs(bw, '--ro-bind').map(([s]) => s), ['/nix/store', '/repo/share', '/repo/config', '/repo/share/sandbox/resolv.conf']);
  assert.ok(bw.includes('--use-bundled-ca'));
});

test('the rules drop every private, local and multicast range, and allow only https and DNS', async () => {
  const rules = await readFile(new URL('../sandbox/fetcher.nft', import.meta.url), 'utf8');
  for (const r of ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10',
    '224.0.0.0/4', '::/127', 'fc00::/7', 'fe80::/10', 'ff00::/8']) assert.ok(rules.includes(r), r);
  assert.match(rules, /policy drop;/);
  assert.match(rules, /tcp dport 443 accept/);
  assert.match(rules, new RegExp(`ip daddr ${FETCHER_NET.dns.replaceAll('.', '\\.')} udp dport 53 accept`));
  const resolv = await readFile(new URL('../sandbox/resolv.conf', import.meta.url), 'utf8');
  assert.match(resolv, new RegExp(`^nameserver ${FETCHER_NET.dns}$`, 'm'));
});

const node = await realpath(process.execPath);
const tools = node.startsWith('/nix/store/') ? await findTools() : null;
const skip = !tools && 'needs bwrap, pasta, nft and node from /nix/store (nix-shell)';
const repo = new URL('../../', import.meta.url).pathname;

async function withDirs(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'apps-box-'));
  const hp = sharePaths({ repo, dataRoot: join(dir, 'data'), runRoot: join(dir, 'run') });
  for (const d of [hp.cache, hp.apps, hp.fetch, hp.local]) await mkdir(d, { recursive: true, mode: 0o700 });
  writeSystemsFile(join(hp.local, 'systems.json'));
  try { await fn(dir, hp); } finally { await rm(dir, { recursive: true, force: true }); }
}

const PROBE = `
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const [targets, nft] = [JSON.parse(process.argv[2]), process.argv[3]];
const attempt = (host, port) => new Promise((res) => {
  const s = net.connect({ host, port, timeout: 3000 });
  s.on('connect', () => { s.destroy(); res('CONNECTED'); });
  s.on('timeout', () => { s.destroy(); res('TIMEOUT'); });
  s.on('error', (e) => res(e.code));
});
const out = { results: {} };
for (const [h, port] of targets) out.results[h + ':' + port] = await attempt(h, port);
out.capEff = /CapEff:\\s*(\\w+)/.exec(readFileSync('/proc/self/status', 'utf8'))[1];
try { execFileSync(nft, ['flush', 'ruleset'], { stdio: 'pipe' }); out.flush = 'worked'; } catch { out.flush = 'refused'; }
out.after = await attempt('127.0.0.1', targets[0][1]);
console.log(JSON.stringify(out));
`;

test('the fetcher can\'t reach the host\'s loopback, the LAN or private ranges, and can\'t lift the rules', { skip, timeout: 60000 }, async () => {
  await withDirs(async (dir, hp) => {
    await writeFile(join(dir, 'probe.mjs'), PROBE);
    const hits = [];
    const listeners = await Promise.all(['127.0.0.1', '0.0.0.0'].map(async (host) => {
      const s = net.createServer((c) => { hits.push(host); c.destroy(); });
      await new Promise((r) => s.listen(0, host, r));
      return s;
    }));
    const [lo, any] = listeners.map((s) => s.address().port);
    const lan = Object.values(networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal)?.address;
    const targets = [
      ['127.0.0.1', lo], ['127.0.0.1', 443], ['::1', 443], [FETCHER_NET.gateway, 443], ['10.0.2.100', 21],
      ['169.254.169.254', 443], ['172.16.0.1', 443], ['192.168.0.1', 443], ['100.64.0.1', 443], ['224.0.0.1', 443],
      ['1.1.1.1', 80],
      ...(lan ? [[lan, any], [lan, 443]] : []),
    ];
    try {
      const argv = fetcherArgv(node, hp, tools, {
        cmd: ['/probe.mjs', JSON.stringify(targets), tools.nft],
        binds: ['--ro-bind', join(dir, 'probe.mjs'), '/probe.mjs'],
      });
      const out = JSON.parse(execFileSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 45000 }));
      for (const [where, res] of Object.entries(out.results)) {
        assert.ok(['EHOSTUNREACH', 'EACCES', 'ENETUNREACH'].includes(res), `${where}: ${res}`);
      }
      assert.equal(hits.length, 0, `host listeners were reached: ${hits}`);
      assert.equal(out.capEff, '0000000000000000');
      assert.equal(out.flush, 'refused');
      assert.equal(out.after, 'EHOSTUNREACH');
      if (!lan) console.log('# no LAN address on this host; only loopback and private ranges checked');
    } finally {
      for (const s of listeners) s.close();
    }
  });
});

test('both processes start in their sandboxes and serve a session', { skip, timeout: 30000 }, async () => {
  await withDirs(async (dir, hp) => {
    const procs = [fetcherArgv(node, hp, tools), serverArgv(node, hp, {}, tools.bwrap)].map((a) => spawn(a[0], a.slice(1), { stdio: ['ignore', 'ignore', 'pipe'] }));
    let err = '';
    for (const c of procs) c.stderr.on('data', (d) => { err += d; });
    try {
      for (let i = 0; i < 100 && !(err.includes('vista: listening') && err.includes('apps-fetcher: listening')); i++) await sleep(100);
      assert.ok(err.includes('apps-fetcher: listening'), err);
      const cwd = process.cwd();
      process.chdir(hp.apps);
      try {
        const c = await FtpClient.open('vista/21.sock');
        await c.login();
        assert.equal((await c.cmd('PWD')).code, 257);
        const r = await c.transfer('vista', 'LIST /');
        assert.equal(r.last.code, 226, err);
        assert.match(r.body.toString(), /windows\r\n$/);
        c.close();
      } finally {
        process.chdir(cwd);
      }
      const a = serverArgv(node, hp, {}, tools.bwrap);
      const out = execFileSync(a[0], [...a.slice(1, a.indexOf('--')), '--', node, '-e',
        "const fs=require('fs');console.log(JSON.stringify({home:fs.existsSync('/home'),ifs:Object.keys(require('os').networkInterfaces())}))"], { encoding: 'utf8' });
      const seen = JSON.parse(out);
      assert.equal(seen.home, false);
      assert.ok(seen.ifs.every((i) => i === 'lo'), `interfaces: ${seen.ifs}`);
    } finally {
      for (const c of procs) c.kill('SIGTERM');
      await Promise.all(procs.map((c) => (c.exitCode === null && c.signalCode === null ? once(c, 'exit') : null)));
    }
  });
});
