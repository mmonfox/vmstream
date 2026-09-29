import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startShare, fakeFetcher, tcpBridge, bytes, sha } from './helpers.js';

let s;
before(async () => { s = await startShare(); });
after(async () => { await s.stop(); });

const outcome = (r) => ({ code: (r.last ?? r.first).code, text: (r.last ?? r.first).text, bytes: r.body?.length ?? 0 });

const cacheFiles = async () => (await readdir(join(s.dir, 'cache'))).filter((n) => n !== 'tmp').sort();

test('login is anonymous only, and nothing but login works before it', async () => {
  const c = await s.open('xp');
  assert.equal((await c.cmd('PWD')).code, 530);
  assert.equal((await c.cmd('PASV')).code, 530);
  assert.equal((await c.cmd('USER someone')).code, 530);
  assert.equal((await c.cmd('PASS hunter2')).code, 503);
  assert.equal((await c.cmd('SYST')).text, 'UNIX Type: L8');
  assert.equal((await c.cmd('USER anonymous')).code, 331);
  assert.equal((await c.cmd('PASS IEUser@')).code, 230);
  assert.equal((await c.cmd('USER ftp')).code, 331);
  assert.equal((await c.cmd('PASS x')).code, 230);
  c.close();
});

test('the read-only command set', async () => {
  const c = await s.open('xp');
  await c.login();
  const feat = await c.cmd('FEAT');
  assert.equal(feat.code, 211);
  for (const f of [' EPSV', ' SIZE', ' MDTM', ' REST STREAM', ' UTF8', ' MLST type*;size*;modify*;perm*;']) assert.ok(feat.lines.includes(f), f);
  assert.equal((await c.cmd('OPTS UTF8 ON')).code, 200);
  assert.equal((await c.cmd('OPTS BOGUS')).code, 501);
  assert.equal((await c.cmd('HELP')).code, 214);
  assert.equal((await c.cmd('NOOP')).code, 200);
  assert.equal((await c.cmd('PWD')).text, '"/" is the current directory.');
  assert.equal((await c.cmd('TYPE A')).code, 200);
  assert.equal((await c.cmd('TYPE I')).code, 200);
  assert.equal((await c.cmd('TYPE L 8')).code, 200);
  assert.equal((await c.cmd('TYPE E')).code, 504);
  assert.equal((await c.cmd('MODE S')).code, 200);
  assert.equal((await c.cmd('MODE B')).code, 504);
  assert.equal((await c.cmd('STRU F')).code, 200);
  assert.equal((await c.cmd('CWD windows')).code, 250);
  assert.equal((await c.cmd('XPWD')).text, '"/windows" is the current directory.');
  assert.equal((await c.cmd('CDUP')).code, 250);
  assert.equal((await c.cmd('PWD')).text, '"/" is the current directory.');
  assert.equal((await c.cmd('CWD /Windows/')).code, 250);
  assert.equal((await c.cmd('PWD')).text, '"/windows" is the current directory.');
  assert.equal((await c.cmd('CWD programs')).code, 250);
  assert.equal((await c.cmd('PWD')).text, '"/windows/programs" is the current directory.');
  assert.equal((await c.cmd('CWD tool-1.0.exe')).code, 550);
  assert.equal((await c.cmd('CWD /android')).code, 550);
  assert.equal((await c.cmd('CWD')).code, 501);
  assert.equal((await c.cmd('SIZE tool-1.0.exe')).text, String(bytes.tool.length));
  assert.equal((await c.cmd('SIZE /windows/programs/TOOL-1.0.EXE')).text, String(bytes.tool.length));
  assert.equal((await c.cmd('SIZE /windows')).code, 550);
  assert.equal((await c.cmd('MDTM tool-1.0.exe')).text, '20200203000000');
  const mlst = await c.cmd('MLST tool-1.0.exe');
  assert.equal(mlst.code, 250);
  assert.equal(mlst.lines[1], ` type=file;size=${bytes.tool.length};modify=20200203000000;perm=r; /windows/programs/tool-1.0.exe`);
  assert.equal((await c.cmd('REST 12')).code, 350);
  assert.equal((await c.cmd('REST -1')).code, 501);
  assert.equal((await c.cmd('EPSV 2')).code, 522);
  assert.equal((await c.cmd('EPSV ALL')).code, 200);
  assert.equal((await c.cmd('ABOR')).code, 225);
  assert.equal((await c.cmd('XYZZY')).code, 500);
  assert.equal((await c.cmd('QUIT')).code, 221);
  await once(c.sock, 'close');
});

test('LIST is ls -l, NLST names, MLSD facts, each over the data socket', async () => {
  const c = await s.open('xp');
  await c.login();
  const root = await c.transfer(s.run('xp'), 'LIST');
  assert.equal(root.first.code, 150);
  assert.equal(root.last.code, 226);
  assert.equal(root.body.toString(), 'dr-xr-xr-x    1 ftp      ftp             0 Feb 03  2020 windows\r\n');
  const folders = await c.transfer(s.run('xp'), 'LIST -la /windows');
  assert.equal(folders.body.toString(), 'dr-xr-xr-x    1 ftp      ftp             0 Feb 03  2020 programs\r\n');
  const list = await c.transfer(s.run('xp'), 'LIST -la /windows/programs');
  const lines = list.body.toString().split('\r\n').filter(Boolean);
  assert.deepEqual(lines.map((l) => l.split(/\s+/).at(-1)), ['bad.exe', 'long.exe', 'short.exe', 'tool-1.0.exe']);
  assert.match(lines[3], /^-r--r--r-- {4}1 ftp {6}ftp {6} {2}300000 Feb 03 {2}2020 tool-1\.0\.exe$/);
  const nlst = await c.transfer(s.run('xp'), 'NLST /windows/programs/*.exe', { extended: true });
  assert.equal(nlst.body.toString(), 'bad.exe\r\nlong.exe\r\nshort.exe\r\ntool-1.0.exe\r\n');
  await c.cmd('CWD /windows/programs');
  const mlsd = await c.transfer(s.run('xp'), 'MLSD');
  assert.ok(mlsd.body.toString().includes(`type=file;size=${bytes.tool.length};modify=20200203000000;perm=r; tool-1.0.exe\r\n`));
  const one = await c.transfer(s.run('xp'), 'LIST tool-1.0.exe');
  assert.equal(one.body.toString().split('\r\n').filter(Boolean).length, 1);
  assert.equal((await c.transfer(s.run('xp'), 'MLSD tool-1.0.exe')).first.code, 501);
  assert.equal((await c.transfer(s.run('xp'), 'LIST /nowhere')).first.code, 550);
  c.close();
});

test('each system sees only its own entries', async () => {
  const names = async (sys, path) => {
    const c = await s.open(sys);
    await c.login();
    const r = await c.transfer(s.run(sys), `NLST ${path}`);
    c.close();
    return r.first.code === 150 ? r.body.toString().split('\r\n').filter(Boolean) : r.first.code;
  };
  assert.deepEqual(await names('win98', '/'), ['windows']);
  assert.deepEqual(await names('win98', '/windows'), ['programs']);
  assert.deepEqual(await names('win98', '/windows/programs'), ['Retro98.exe']);
  assert.deepEqual(await names('vista', '/windows/programs'), ['tool-1.0.exe']);
  assert.deepEqual(await names('win10', '/windows/programs'), ['big1.exe', 'big2.exe', 'big3.exe', 'evil.exe', 'tool-1.0.exe']);
  assert.deepEqual(await names('android', '/'), ['android']);
  assert.deepEqual(await names('android', '/android'), ['games']);
  assert.deepEqual(await names('android', '/android/games'), ['game.apk']);
  assert.equal(await names('android', '/android/programs'), 550);
  assert.equal(await names('android', '/windows'), 550);
  assert.deepEqual(await names(null, '/'), ['windows', 'android', 'linux']);
  const c = await s.open('win98');
  await c.login();
  assert.equal((await c.cmd('SIZE /windows/programs/tool-1.0.exe')).code, 550);
  assert.equal((await c.transfer(s.run('win98'), 'RETR /windows/programs/tool-1.0.exe')).first.code, 550);
  c.close();
});

test('every write or admin command is refused, and nothing changes', async () => {
  const c = await s.open('xp');
  await c.login();
  const before = await cacheFiles();
  const sockets = (await readdir(s.run('xp'))).sort();
  for (const line of [
    'STOR x.exe', 'STOU', 'APPE tool-1.0.exe', 'DELE /windows/programs/tool-1.0.exe', 'MKD /windows/new', 'XMKD new',
    'RMD /windows', 'XRMD windows', 'RNFR /windows/programs/tool-1.0.exe', 'RNTO /windows/programs/evil.exe', 'SITE CHMOD 777 tool-1.0.exe',
    'SITE EXEC sh', 'CHMOD 777 x', 'ALLO 100', 'MFMT 20200101000000 tool-1.0.exe', 'SMNT /', 'ACCT root', 'REIN',
    'PORT 10,0,2,15,4,1', 'EPRT |1|10.0.2.15|1025|', 'LPRT 4,4,10,0,2,15,2,4,1', 'AUTH TLS', 'STAT', 'HOST apps',
  ]) {
    const r = await c.cmd(line);
    assert.ok(r.code >= 500 && r.code < 600, `${line} -> ${r.code}`);
  }
  const { first } = await c.transfer(s.run('xp'), 'STOR /windows/programs/upload.exe');
  assert.equal(first.code, 550);
  assert.deepEqual(await cacheFiles(), before);
  assert.deepEqual((await readdir(s.run('xp'))).sort(), sockets);
  assert.equal((await c.cmd('NOOP')).code, 200);
  c.close();
});

test('traversal attempts name nothing', async () => {
  const c = await s.open('xp');
  await c.login();
  const bad = [
    '../../../../etc/passwd', '/../../etc/passwd', '/windows/../../../etc/passwd', '..', '/windows/../..',
    '%2e%2e/%2e%2e/etc/passwd', '/windows/%2e%2e/%2e%2e/etc/passwd', '..%2f..%2fetc%2fpasswd', '%2E%2E%5C%2E%2E%5Cetc',
    '..\\..\\etc\\passwd', '\\windows\\tool-1.0.exe', 'windows\\..\\..\\etc', '/windows/programs/tool-1.0.exe\0.txt', '\0',
    '/windows/programs/tool-1.0.exe/', '/windows/programs/tool-1.0.exe/..', '~', '~root/.ssh/id_rsa', '/proc/self/environ', '/cache',
    `/windows/${'a'.repeat(300)}`, `${'../'.repeat(200)}etc/passwd`, `/${'x/'.repeat(500)}`, '/windows/programs/tool-1.0.exe%00',
    'C:\\Windows\\win.ini', '/windows/*', '/./windows/./../etc/passwd', '//etc//passwd', '/windows/programs/bad.exe/../../etc',
  ];
  for (const p of bad) {
    const size = await c.cmd(`SIZE ${p}`);
    assert.equal(size.code, 550, `SIZE ${JSON.stringify(p)}`);
    const retr = await c.transfer(s.run('xp'), `RETR ${p}`);
    assert.equal(retr.first.code, 550, `RETR ${JSON.stringify(p)}`);
  }
  assert.equal((await c.cmd('CWD ../../..')).code, 250);
  assert.equal((await c.cmd('PWD')).text, '"/" is the current directory.');
  assert.equal((await c.cmd('CWD /windows/../../windows')).code, 250);
  assert.equal((await c.cmd('PWD')).text, '"/windows" is the current directory.');
  assert.equal((await c.cmd(`CWD ${'a'.repeat(900)}`)).code, 550);
  assert.equal(s.calls.length, 0, 'nothing was fetched');
  c.send(`SIZE ${'a'.repeat(2000)}`);
  assert.equal((await c.reply()).code, 500);
  await once(c.sock, 'close');
});

test('PASV names 10.0.2.100 and a port whose socket carries the data', async () => {
  const a = await s.open('xp');
  const b = await s.open('xp');
  await a.login();
  await b.login();
  assert.equal((await a.transfer(s.run('xp'), 'LIST')).first.code, 150);
  const pa = await a.passive();
  const pb = await b.passive();
  assert.equal(pa.ip, '10.0.2.100');
  assert.match(pa.r.text, /^Entering Passive Mode \(10,0,2,100,117,\d+\)\.$/);
  assert.ok(pa.port >= 30000 && pa.port <= 30009 && pb.port >= 30000 && pb.port <= 30009);
  assert.notEqual(pa.port, pb.port, 'two waiting sessions never share a port');
  const free = [30000, 30001, 30002, 30003].find((p) => p !== pa.port && p !== pb.port);
  const stray = net.connect(join(s.run('xp'), `${free}.sock`));
  stray.on('error', () => {});
  await once(stray, 'close');
  a.close();
  assert.equal((await b.cmd('LIST')).code, 150);
  const data = net.connect(join(s.run('xp'), `${pb.port}.sock`));
  const chunks = [];
  data.on('data', (d) => chunks.push(d));
  await once(data, 'close');
  assert.equal((await b.reply()).code, 226);
  assert.equal(Buffer.concat(chunks).toString(), 'dr-xr-xr-x    1 ftp      ftp             0 Feb 03  2020 windows\r\n');
  assert.equal((await b.cmd('LIST')).code, 425);
  b.close();
});

test('RETR: fetched on first open with progress, then served from the cache; REST resumes', async () => {
  const slow = await startShare({ fetch: fakeFetcher({ delayMs: 15, chunk: 16384 }) });
  try {
    const c = await slow.open('vista');
    await c.login();
    await c.cmd('TYPE I');
    const t = await c.transfer(slow.run('vista'), 'RETR /windows/programs/tool-1.0.exe');
    assert.equal(t.first.code, 150);
    assert.equal(t.first.lines[0], '150-Fetching tool-1.0.exe from downloads.example.org');
    assert.ok(t.first.lines.slice(1, -1).some((l) => / of 0\.3 MB$/.test(l)), t.first.lines.join('|'));
    assert.ok(t.first.lines.slice(1, -1).every((l) => l.startsWith(' ')));
    assert.equal(t.first.text, 'Checked against the list, sending tool-1.0.exe (300000 bytes).');
    assert.equal(t.last.code, 226);
    assert.ok(t.body.equals(bytes.tool));
    assert.deepEqual(slow.calls, ['tool']);
    const again = await c.transfer(slow.run('vista'), 'RETR /windows/programs/tool-1.0.exe');
    assert.equal(again.first.lines.length, 1);
    assert.match(again.first.text, /^Opening BINARY mode data connection for tool-1\.0\.exe \(300000 bytes\)\.$/);
    assert.ok(again.body.equals(bytes.tool));
    await c.cmd('TYPE A');
    assert.ok((await c.transfer(slow.run('vista'), 'RETR /windows/programs/tool-1.0.exe')).body.equals(bytes.tool));
    await c.cmd('REST 299000');
    const tail = await c.transfer(slow.run('vista'), 'RETR /windows/programs/tool-1.0.exe');
    assert.ok(tail.body.equals(bytes.tool.subarray(299000)));
    await c.cmd('REST 300001');
    assert.equal((await c.transfer(slow.run('vista'), 'RETR /windows/programs/tool-1.0.exe')).first.code, 554);
    assert.deepEqual(slow.calls, ['tool']);
    assert.deepEqual((await readdir(join(slow.dir, 'cache'))).filter((n) => n !== 'tmp'), [sha(bytes.tool)]);
    const d = await slow.open('win10');
    await d.login();
    assert.ok((await d.transfer(slow.run('win10'), 'RETR /windows/programs/tool-1.0.exe')).body.equals(bytes.tool));
    assert.deepEqual(slow.calls, ['tool']);
    c.close();
    d.close();
  } finally {
    await slow.stop();
  }
});

test('two guests opening the same new file cause one fetch', async () => {
  const slow = await startShare({ fetch: fakeFetcher({ delayMs: 10 }) });
  try {
    const a = await slow.open('xp');
    const b = await slow.open('vista');
    await a.login();
    await b.login();
    const [ra, rb] = await Promise.all([
      a.transfer(slow.run('xp'), 'RETR /windows/programs/tool-1.0.exe'),
      b.transfer(slow.run('vista'), 'RETR /windows/programs/tool-1.0.exe'),
    ]);
    assert.ok(ra.body.equals(bytes.tool) && rb.body.equals(bytes.tool));
    assert.deepEqual(slow.calls, ['tool']);
    a.close();
    b.close();
  } finally {
    await slow.stop();
  }
});

test('a hash or size mismatch is never served or kept, and is not retried at once', async () => {
  const c = await s.open('xp');
  await c.login();
  const bad = await c.transfer(s.run('xp'), 'RETR /windows/programs/bad.exe');
  assert.deepEqual(outcome(bad), { code: 550, text: 'bad.exe did not match the list, stopped.', bytes: 0 });
  assert.ok(s.logs.some((l) => /fetch bad: mismatch: sha256 [0-9a-f]{64} is not the listed/.test(l)));
  assert.deepEqual(outcome(await c.transfer(s.run('xp'), 'RETR /windows/programs/long.exe')).code, 550);
  const short = outcome(await c.transfer(s.run('xp'), 'RETR /windows/programs/short.exe'));
  assert.equal(short.code, 451);
  assert.equal(short.bytes, 0);
  const calls = s.calls.length;
  const again = await c.transfer(s.run('xp'), 'RETR /windows/programs/bad.exe');
  assert.equal(again.first.code, 550);
  assert.equal(s.calls.length, calls);
  assert.ok(!(await cacheFiles()).includes(sha(bytes.bad)));
  assert.deepEqual(await readdir(join(s.dir, 'cache', 'tmp')), [], 'temp files are gone');
  c.close();
});

test('ABOR during a fetch stops the wait but not the fetch; QUIT closes', async () => {
  const slow = await startShare({ fetch: fakeFetcher({ delayMs: 50, chunk: 4096 }) });
  try {
    const c = await slow.open('vista');
    await c.login();
    const { port } = await c.passive();
    const data = net.connect(join(slow.run('vista'), `${port}.sock`));
    data.on('error', () => {});
    c.send('RETR /windows/programs/tool-1.0.exe');
    await sleep(200);
    c.send('ABOR');
    const r150 = await c.reply();
    assert.equal(r150.code, 150);
    assert.equal(r150.text, 'Stopped.');
    assert.equal((await c.reply()).code, 426);
    assert.equal((await c.reply()).code, 226);
    assert.equal((await c.cmd('NOOP')).code, 200);
    await until(() => !slow.cache.progress(slow.catalogue.current.byId.get('tool')), 10000);
    const again = await c.transfer(slow.run('vista'), 'RETR /windows/programs/tool-1.0.exe');
    assert.match(again.first.text, /^Opening BINARY mode/);
    assert.ok(again.body.equals(bytes.tool));
    assert.deepEqual(slow.calls, ['tool']);
    assert.equal((await c.cmd('QUIT')).code, 221);
    await once(c.sock, 'close');
  } finally {
    await slow.stop();
  }
});

test('the fetch limit per system per hour, and the session limit', async () => {
  const lim = await startShare({ settings: { fetchesPerHour: 1, sessionsPerSystem: 2 } });
  try {
    const c = await lim.open('win10');
    await c.login();
    assert.equal((await c.transfer(lim.run('win10'), 'RETR /windows/programs/big1.exe')).last.code, 226);
    const busy = await c.transfer(lim.run('win10'), 'RETR /windows/programs/big2.exe');
    assert.equal(busy.first.code, 450);
    assert.equal((await c.transfer(lim.run('win10'), 'RETR /windows/programs/big1.exe')).last.code, 226, 'cached files never count');
    const d = await lim.open('win10');
    const e = new net.Socket();
    e.connect(join(lim.run('win10'), '21.sock'));
    let got = '';
    e.on('data', (x) => { got += x; });
    await once(e, 'close');
    assert.match(got, /^421 /);
    c.close();
    d.close();
  } finally {
    await lim.stop();
  }
});

test('a data connection that never comes gets 425 and leaves no cached file open', async () => {
  const t = await startShare({ timing: { dataWaitMs: 150 } });
  const cacheFds = async () => {
    const fds = await readdir('/proc/self/fd');
    const targets = await Promise.all(fds.map((fd) => import('node:fs/promises').then((m) => m.readlink(`/proc/self/fd/${fd}`)).catch(() => '')));
    return targets.filter((p) => p.startsWith(join(t.dir, 'cache'))).length;
  };
  try {
    const c = await t.open('xp');
    await c.login();
    assert.equal((await c.transfer(t.run('xp'), 'RETR /windows/programs/tool-1.0.exe')).last.code, 226);
    await c.passive();
    assert.equal((await c.cmd('RETR /windows/programs/tool-1.0.exe')).code, 150);
    assert.equal((await c.reply()).code, 425);
    await c.passive();
    assert.equal((await c.cmd('LIST')).code, 150);
    assert.equal((await c.reply()).code, 425);
    await sleep(50);
    assert.equal(await cacheFds(), 0);
    assert.equal((await c.cmd('NOOP')).code, 200);
    c.close();
  } finally {
    await t.stop();
  }
});

async function startRetr(c, dir, path) {
  const { port } = await c.passive();
  const data = net.connect(join(dir, `${port}.sock`));
  const got = { chunks: [], closed: false, get length() { return this.chunks.reduce((n, b) => n + b.length, 0); } };
  data.on('data', (d) => got.chunks.push(d));
  data.on('error', () => {});
  data.on('close', () => { got.closed = true; });
  c.send(`RETR ${path}`);
  return got;
}

async function until(fn, ms = 3000) {
  for (const end = Date.now() + ms; !fn(); await sleep(10)) if (Date.now() > end) throw new Error('timed out');
}

test('no byte goes out before the whole file is checked', async () => {
  const pauseAt = bytes.big1.length - 1000;
  const t = await startShare({ fetch: fakeFetcher({ pauseAt }) });
  try {
    const c = await t.open('win10');
    await c.login();
    assert.equal((await c.cmd('SIZE /windows/programs/big1.exe')).text, '400000');
    assert.deepEqual(t.calls, []);
    const got = await startRetr(c, t.run('win10'), '/windows/programs/big1.exe');
    await until(() => t.cache.progress(t.catalogue.current.byId.get('big1'))?.received === pauseAt);
    await sleep(200);
    assert.equal(got.length, 0, 'the guest has nothing yet');
    assert.equal(got.closed, false);
    assert.ok(c.pending.length > 0 && c.pending[0].startsWith('150-Fetching big1.exe') && !c.pending.some((l) => l.startsWith('150 ')), 'the 150 is still open');
    t.release();
    const r150 = await c.reply();
    assert.equal(r150.text, 'Checked against the list, sending big1.exe (400000 bytes).');
    assert.equal((await c.reply()).code, 226);
    await until(() => got.closed);
    assert.ok(Buffer.concat(got.chunks).equals(bytes.big1));
    c.close();
  } finally {
    await t.stop();
  }
});

test('not one byte of a wrong file of the right size goes out', async () => {
  const t = await startShare({ fetch: fakeFetcher({ delayMs: 2 }) });
  try {
    const c = await t.open('win10');
    await c.login();
    const r = await c.transfer(t.run('win10'), 'RETR /windows/programs/evil.exe');
    assert.deepEqual(outcome(r), { code: 550, text: 'evil.exe did not match the list, stopped.', bytes: 0 });
    assert.deepEqual((await readdir(join(t.dir, 'cache'))).filter((n) => n !== 'tmp'), []);
    assert.deepEqual(await readdir(join(t.dir, 'cache', 'tmp')), []);
    assert.equal((await c.cmd('NOOP')).code, 200);
    c.close();
  } finally {
    await t.stop();
  }
});

test('a fetch that looks quick but outlasts waitS ends its 150 and gets 450; the next open is a cache hit', async () => {
  const pauseAt = 100_000;
  const t = await startShare({ settings: { waitS: 1 }, fetch: fakeFetcher({ pauseAt }) });
  try {
    const c = await t.open('win10');
    await c.login();
    const r = await c.transfer(t.run('win10'), 'RETR /windows/programs/big2.exe', { ms: 4000 });
    assert.equal(r.first.text, 'Still downloading.');
    assert.equal(r.last.code, 450);
    assert.equal(r.last.text, 'big2.exe is still downloading, open it again in a moment.');
    assert.equal(r.body.length, 0);
    t.release();
    await until(() => !t.cache.progress(t.catalogue.current.byId.get('big2')));
    const again = await c.transfer(t.run('win10'), 'RETR /windows/programs/big2.exe');
    assert.match(again.first.text, /^Opening BINARY mode/);
    assert.ok(again.body.equals(bytes.big2));
    assert.deepEqual(t.calls, ['big2']);
    c.close();
  } finally {
    await t.stop();
  }
});

test('a fetch too slow to wait for gets a clean 450, with no 150, and goes on', async () => {
  const t = await startShare({ settings: { waitS: 1 }, fetch: fakeFetcher({ pauseAt: 1000, chunk: 1000 }), timing: { quietMs: 300 } });
  try {
    const c = await t.open('win10');
    await c.login();
    const r = await c.transfer(t.run('win10'), 'RETR /windows/programs/big3.exe');
    assert.equal(r.first.code, 450);
    assert.equal(r.first.text, 'big3.exe is still downloading, open it again in a moment.');
    assert.ok(!c.lines.some((l) => l.startsWith('150')), 'no 150 at all');
    assert.ok(t.cache.progress(t.catalogue.current.byId.get('big3')), 'still fetching');
    t.release();
    await until(() => !t.cache.progress(t.catalogue.current.byId.get('big3')));
    const again = await c.transfer(t.run('win10'), 'RETR /windows/programs/big3.exe');
    assert.ok(again.body.equals(bytes.big3));
    assert.deepEqual(t.calls, ['big3']);
    c.close();
  } finally {
    await t.stop();
  }
});

const hasCurl = await promisify(execFile)('curl', ['--version']).then(() => true, () => false);
const curl = (args) => promisify(execFile)('curl', ['-sS', '--ftp-skip-pasv-ip', '--max-time', '30', ...args], { encoding: 'buffer', maxBuffer: 1 << 24 })
  .then(({ stdout }) => ({ code: 0, body: stdout }), (e) => ({ code: e.code, body: e.stdout ?? Buffer.alloc(0), err: String(e.stderr) }));

test('curl waits through a multi-line 150, then gets the checked file', { skip: !hasCurl && 'needs curl', timeout: 30000 }, async () => {
  const bridge = await tcpBridge();
  const t = await startShare({ ports: bridge.ports, fetch: fakeFetcher({ delayMs: 150, chunk: 16384 }), timing: { progressMs: 500 } });
  bridge.to(t.run());
  try {
    const started = Date.now();
    const r = await curl([`ftp://127.0.0.1:${bridge.ports[0]}/windows/programs/tool-1.0.exe`]);
    assert.equal(r.code, 0, r.err);
    assert.ok(Date.now() - started > 2500, 'the fetch took a while');
    assert.ok(r.body.equals(bytes.tool));
    const wrong = await curl([`ftp://127.0.0.1:${bridge.ports[0]}/windows/programs/evil.exe`]);
    assert.notEqual(wrong.code, 0);
    assert.equal(wrong.body.length, 0);
  } finally {
    await t.stop();
    await bridge.close();
  }
});

test('curl gets a clean 450 for a slow fetch, and the file on the next try', { skip: !hasCurl && 'needs curl', timeout: 30000 }, async () => {
  const bridge = await tcpBridge();
  const t = await startShare({ ports: bridge.ports, settings: { waitS: 1 }, fetch: fakeFetcher({ pauseAt: 1000, chunk: 1000 }), timing: { quietMs: 300 } });
  bridge.to(t.run());
  try {
    const url = `ftp://127.0.0.1:${bridge.ports[0]}/windows/programs/tool-1.0.exe`;
    const first = await curl([url]);
    assert.notEqual(first.code, 0);
    assert.match(first.err, /450/);
    assert.equal(first.body.length, 0);
    t.release();
    await until(() => !t.cache.progress(t.catalogue.current.byId.get('tool')), 10000);
    const second = await curl([url]);
    assert.equal(second.code, 0, second.err);
    assert.ok(second.body.equals(bytes.tool));
    assert.deepEqual(t.calls, ['tool']);
  } finally {
    await t.stop();
    await bridge.close();
  }
});
