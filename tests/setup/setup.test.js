import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { writeIso } from '../../images/windows/isowriter.js';
import { Setup, slug, androidHome } from '../../setup/session.js';
import { setupApi, directWhy } from '../../setup/api.js';
import { MinecraftAccount, minecraftOf } from '../../setup/minecraft.js';
import { forget, listSystems } from '../../config/systems.js';

async function rig(t) {
  const dir = await mkdtemp(join(tmpdir(), 'setup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const tools = {
    makeBase: async (id, o) => {
      calls.push(['makeBase', id, o.resume]);
      o.started(join(dir, 'run'));
      await o.ready({ still: () => new Promise(() => {}), screen: async () => ({ w: 1024, h: 768 }), slot: { vmctl: { combo: async () => {} } } });
      await writeFile(join(dir, id, 'base.state'), 'state');
    },
    buildWindows: async (id) => { calls.push(['buildWindows', id]); await writeFile(join(dir, id, 'base.qcow2'), 'disk'); },
    installByHand: async (id, o) => { calls.push(['installByHand', id]); await o.saved(); await writeFile(join(dir, id, 'base.qcow2'), 'disk'); },
  };
  const setup = new Setup({ dataRoot: dir, tools });
  return { dir, setup, calls };
}

const until = async (f, ms = 3000) => {
  const end = Date.now() + ms;
  while (!f()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); }
};

test('a Linux ISO dropped: kept as its live CD, a system.json with its names, booted, saved when the person says', async (t) => {
  const { dir, setup, calls } = await rig(t);
  await mkdir(join(dir, 'uploads'), { recursive: true });
  await writeIso(join(dir, 'uploads', 'deb.iso'), { '.disk/info': 'Debian GNU/Linux 12.7.0 "Bookworm" - Official amd64', 'live/vmlinuz': 'x' }, { volume: 'DEB' });
  const found = await setup.inspect('deb.iso');
  assert.equal(found.id, 'debian');
  await setup.create({ file: 'deb.iso', id: 'debian', label: 'Debian 12' });
  forget();
  const own = JSON.parse(await readFile(join(dir, 'debian', 'system.json'), 'utf8'));
  assert.deepEqual([own.label, own.word, own.family, own.vm.cdrom, own.setup.how], ['Debian 12', 'debian', 'linux', 'live.iso', 'live']);
  assert.ok(await stat(join(dir, 'debian', 'live.iso')));
  await until(() => setup.status()?.phase === 'waiting');
  assert.equal(setup.vncPath(), join(dir, 'run', 'vnc.sock'), 'its live view');
  setup.save();
  await until(() => setup.status()?.done);
  assert.equal(setup.status().phase, 'done');
  assert.deepEqual(calls, [['makeBase', 'debian', false]]);
  assert.equal(listSystems(dir).find((s) => s.id === 'debian').label, 'Debian 12');
});

test('a compressed image is unpacked as it lands, then seen for what it is', async (t) => {
  const { dir, setup } = await rig(t);
  await writeIso(join(dir, 'deb.iso'), { '.disk/info': 'Debian GNU/Linux 12.7.0 "Bookworm" - Official amd64', 'live/vmlinuz': 'x' }, { volume: 'DEB' });
  const packed = gzipSync(await readFile(join(dir, 'deb.iso')));
  const r = await setup.receive('deb.iso.gz', Readable.from([packed]));
  assert.deepEqual([r.file, r.id, r.info.family], ['deb.iso', 'debian', 'linux']);
  await assert.rejects(stat(join(dir, 'uploads', 'deb.iso.gz')), 'the packed one is gone');
  await assert.rejects(setup.receive('bad.img.gz', Readable.from([Buffer.from('not gzip')])), /couldn't unpack bad.img.gz/);
  await assert.rejects(stat(join(dir, 'uploads', 'bad.img')), 'nothing half-unpacked is left');
});

const qemuImg = (() => { try { execFileSync('qemu-img', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('a disk image: copied into its base.qcow2, then booted for its base', { skip: !qemuImg && 'needs qemu-img (nix-shell)' }, async (t) => {
  const { dir, setup, calls } = await rig(t);
  await mkdir(join(dir, 'uploads'), { recursive: true });
  execFileSync('qemu-img', ['create', '-q', '-f', 'qcow2', join(dir, 'uploads', 'old.qcow2'), '16M']);
  assert.equal((await setup.inspect('old.qcow2')).info.how, 'disk');
  await setup.create({ file: 'old.qcow2', id: 'old', family: 'linux' });
  await until(() => setup.status()?.phase === 'waiting');
  assert.ok(await stat(join(dir, 'old', 'base.qcow2')));
  assert.deepEqual(calls, [['makeBase', 'old', false]]);
});

test('a system that fails to be made leaves nothing behind, and its upload where it was', async (t) => {
  const { dir, setup } = await rig(t);
  await mkdir(join(dir, 'uploads'), { recursive: true });
  await writeIso(join(dir, 'uploads', 'broken.iso'), { 'system.sfs': 'x', 'ramdisk.img': 'x' }, { volume: 'Android-x86 9.0-r2 (x86_64)' });
  await assert.rejects(setup.create({ file: 'broken.iso', id: 'broken' }));
  assert.equal(setup.busy(), false, 'the page is free to go on');
  assert.ok(await stat(join(dir, 'uploads', 'broken.iso')), 'the upload is still there');
  await assert.rejects(stat(join(dir, 'broken')), 'no half-made system');
});

test('an installer done by hand: Installed, then the base; an edit resumes the base', async (t) => {
  const { dir, setup, calls } = await rig(t);
  await mkdir(join(dir, 'uploads'), { recursive: true });
  await writeIso(join(dir, 'uploads', 'xp.iso'), { WIN51: '', 'I386/X': 'x' }, { volume: 'XP' });
  await setup.create({ file: 'xp.iso', id: 'xp', productKey: 'abcde-12345-fghij-67890-klmno' });
  await until(() => calls.length === 1);
  const sif = await readFile(join(dir, 'xp', 'answer', 'WINNT.SIF'), 'utf8');
  assert.match(sif, /UnattendMode=FullUnattended\r\n/, 'XP installs by itself from its answer file');
  assert.match(sif, /ProductKey="ABCDE-12345-FGHIJ-67890-KLMNO"/);
  assert.equal((await stat(join(dir, 'xp', 'answer', 'WINNT.SIF'))).mode & 0o777, 0o600, 'the key is for the owner only');
  assert.equal(setup.status().phase, 'installing');
  setup.save();
  await until(() => setup.status()?.phase === 'waiting');
  setup.save();
  await until(() => setup.status()?.done);
  assert.deepEqual(calls, [['installByHand', 'xp'], ['makeBase', 'xp', false]]);
  setup.start('xp', 'edit');
  await until(() => setup.status()?.phase === 'waiting');
  assert.equal(setup.status().auto, false, 'an edit never saves by itself');
  setup.save();
  await until(() => setup.status()?.done);
  assert.deepEqual(calls.at(-1), ['makeBase', 'xp', true]);
});

test('Android-x86 answers its home app on its own console; without one, the person does', async () => {
  const frame = (rgb) => ({ w: 20, h: 20, rgb: Array.from({ length: 400 }, () => rgb).flat() });
  const run = async (frames) => {
    const keys = [];
    const ok = await androidHome({ slot: { vmctl: { combo: async (k) => { keys.push(k.join('+')); } } }, screen: async () => frames.shift() ?? frames.last });
    return { ok, keys };
  };
  const steps = [frame([0, 0, 0]), frame([200, 40, 90]), frame([0, 0, 170]), frame([170, 170, 170])];
  const yes = await run(steps);
  assert.equal(yes.ok, true);
  assert.equal(yes.keys[0], 'l_alt+f1');
  assert.equal(yes.keys.at(-1), 'l_alt+f7', 'back to Android');
  assert.match(yes.keys.slice(1, -1).map((k) => k.replace(/^l_shift\+/, '')).join(' '), /c m d space p a c k a g e space s e t - h o m e - a c t i v i t y/);
  const frames = [frame([200, 40, 90])];
  frames.last = frame([30, 30, 30]);
  const no = await run(frames);
  assert.equal(no.ok, false);
  assert.equal(no.keys.at(-1), 'l_alt+f7');
});

test('a finished download is listed only while its file waits to be set up', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'setup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const setup = new Setup({ dataRoot: dir });
  await mkdir(setup.uploads, { recursive: true });
  await writeFile(join(setup.uploads, 'a.iso'), 'iso');
  setup.fetches = new Map([['a.iso', { file: 'a.iso', state: 'done' }], ['b.iso', { file: 'b.iso', state: 'done' }], ['c.iso', { file: 'c.iso', state: 'getting' }]]);
  assert.deepEqual(setup.downloads().map((d) => d.file), ['a.iso', 'c.iso'], 'b.iso was set up (or removed) already');
});

test('two systems never share a word; names become ids', async (t) => {
  const { dir, setup } = await rig(t);
  await mkdir(join(dir, 'uploads'), { recursive: true });
  const android = { 'system.sfs': 'x', 'ramdisk.img': 'x', kernel: 'k', 'initrd.img': 'i' };
  await writeIso(join(dir, 'uploads', 'a9.iso'), android, { volume: 'Android-x86 9.0-r2 (x86_64)' });
  await writeIso(join(dir, 'uploads', 'a9b.iso'), android, { volume: 'Android-x86 9.0-r2 (x86_64)' });
  await setup.create({ file: 'a9.iso', id: 'android9' });
  await until(() => setup.status()?.phase === 'waiting');
  const own = JSON.parse(await readFile(join(dir, 'android9', 'system.json'), 'utf8'));
  assert.equal(own.vm.boot.kernel, 'kernel', 'Android boots its own kernel with its options');
  assert.match(own.vm.boot.append, /HWACCEL=0/);
  assert.equal(setup.status().auto, false, 'Android asks things first: the person saves');
  setup.save();
  await until(() => setup.status()?.done);
  forget();
  const second = await setup.inspect('a9b.iso');
  assert.equal(second.id, 'android2', 'a second Android gets its own id');
  await setup.create({ file: 'a9b.iso', id: second.id });
  forget();
  const two = JSON.parse(await readFile(join(dir, 'android2', 'system.json'), 'utf8'));
  assert.equal(two.word, 'android2', 'its word is its id: android9 is taken');
  assert.equal(slug('Windows 10!'), 'windows10');
});

async function api(t, { minecraft = null } = {}) {
  const r = await rig(t);
  const handle = setupApi({ setup: r.setup, dataRoot: r.dir, keysDir: join(r.dir, 'keys'), minecraft });
  const server = http.createServer((req, res) => handle(req, res, new URL(req.url, 'http://x')));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`, { method, body, headers: typeof body === 'string' && body.startsWith('{') ? { 'content-type': 'application/json' } : {} });
    return { status: res.status, json: await res.json() };
  };
  return { ...r, call };
}

test('the API: settings in and out, a key written for the owner only and never read back', async (t) => {
  const { dir, call } = await api(t);
  assert.deepEqual((await call('GET', 'settings')).json, {});
  assert.equal((await call('PUT', 'settings', JSON.stringify({ chat: { twitch: { channel: 'me' } } }))).status, 200);
  assert.deepEqual((await call('GET', 'settings')).json, { chat: { twitch: { channel: 'me' } } });
  assert.equal((await stat(join(dir, 'settings.json'))).mode & 0o777, 0o600);
  assert.equal((await call('PUT', 'settings', '[1]')).status, 400);
  assert.equal((await call('PUT', 'keys/twitch', 'live_123')).status, 200);
  assert.equal(await readFile(join(dir, 'keys', 'twitch'), 'utf8'), 'live_123\n');
  assert.equal((await stat(join(dir, 'keys', 'twitch'))).mode & 0o777, 0o600);
  assert.equal((await call('GET', 'keys')).json.twitch, true, 'only whether it is set');
  assert.equal((await call('PUT', 'keys/twitch', 'a b')).status, 400);
  assert.equal((await call('GET', 'nothing')).status, 404);
});

test('the API: a program dropped gets what it runs on, and a person can say where it shows', async (t) => {
  const { dir, call } = await api(t);
  const exe = Buffer.alloc(0x200);
  exe.write('MZ', 0, 'latin1'); exe.writeUInt32LE(0x80, 0x3c); exe.write('PE\0\0', 0x80, 'latin1'); exe.writeUInt16LE(0x8664, 0x84); exe.writeUInt16LE(6, 0x80 + 24 + 0x30);
  const up = await call('POST', 'programs/upload?name=tool64.exe', exe);
  assert.equal(up.status, 200);
  assert.deepEqual([up.json.platform, up.json.runs, up.json.size], ['windows', { arch: 'x86_64', min: '6.0' }, 0x200]);
  assert.match(up.json.sha256, /^[0-9a-f]{64}$/);
  assert.ok(await stat(join(dir, 'apps-local', 'tool64.exe')));
  await call('PATCH', 'programs/tool64.exe', JSON.stringify({ only: ['win10'] }));
  const list = (await call('GET', 'programs')).json.dropped;
  assert.deepEqual(list[0].only, ['win10']);
  await call('DELETE', 'programs/tool64.exe');
  assert.deepEqual((await call('GET', 'programs')).json.dropped, []);
});

test('the API: background songs go into the music folder, and out again; nothing else does', async (t) => {
  const { dir, call } = await api(t);
  assert.equal((await call('POST', 'music/upload?name=Rain%20%231.mp3', Buffer.from('ID3'))).status, 200);
  assert.ok(await stat(join(dir, 'music', 'Rain_1.mp3')));
  assert.equal((await call('POST', 'music/upload?name=run.sh', Buffer.from('#!'))).status, 400, 'only songs');
  await mkdir(join(dir, 'music', 'album'), { recursive: true });
  await writeFile(join(dir, 'music', 'album', '02.ogg'), 'OggS');
  assert.deepEqual((await call('GET', 'music')).json.songs, [{ file: 'Rain_1.mp3', bytes: 3 }, { file: 'album/02.ogg', bytes: 4 }]);
  await writeFile(join(dir, 'settings.mp3'), 'keep');
  assert.equal((await call('DELETE', `music/${encodeURIComponent('../settings.mp3')}`)).status, 404, 'never outside the folder');
  assert.ok(await stat(join(dir, 'settings.mp3')));
  await call('DELETE', `music/${encodeURIComponent('album/02.ogg')}`);
  await call('DELETE', 'music/Rain_1.mp3');
  assert.deepEqual((await call('GET', 'music')).json.songs, []);
});

test('straight to the platforms is offered only where it can work', () => {
  assert.match(directWhy({ PATH: '' }), /Docker image streams through OBS/, 'no renderer or encoder here');
  if (directWhy(process.env, () => true)) return;
  assert.match(directWhy(process.env, () => false), /NVIDIA/);
  assert.equal(directWhy(process.env, () => true), null);
});

test('Minecraft: an account that owns it is allowed, checked lately; one that doesn\'t, or none, is not', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const owns = (items) => ({
    post: async (url) => ({
      'https://user.auth.xboxlive.com/user/authenticate': { Token: 'xbl', DisplayClaims: { xui: [{ uhs: 'u' }] } },
      'https://xsts.auth.xboxlive.com/xsts/authorize': { Token: 'xsts' },
      'https://api.minecraftservices.com/authentication/login_with_xbox': { access_token: 'mc' },
    })[url] ?? { access_token: 'ms', refresh_token: 'r2' },
    get: async (url) => (url.endsWith('/entitlements/mcstore') ? { items } : { id: 'abc', name: 'Steve' }),
  });
  assert.deepEqual(await minecraftOf('t', owns([{ name: 'game_minecraft' }])), { owns: true, name: 'Steve', id: 'abc' });
  assert.equal((await minecraftOf('t', owns([{ name: 'game_dungeons' }]))).owns, false);
  let now = Date.now();
  const acct = new MinecraftAccount({ dataRoot: dir, keysDir: join(dir, 'keys'), clientId: () => 'app', http: owns([{ name: 'product_minecraft' }]), now: () => now });
  await acct.load();
  assert.equal(acct.allowed(), false, 'nobody signed in');
  await mkdir(join(dir, 'keys'), { recursive: true });
  await writeFile(join(dir, 'keys', 'minecraft'), 'r1\n');
  await acct.recheck();
  assert.equal(acct.allowed(), true);
  assert.equal(acct.status().owner, 'Steve');
  assert.equal(await readFile(join(dir, 'keys', 'minecraft'), 'utf8'), 'r2\n', 'the new refresh token is kept');
  now += 15 * 86_400_000;
  assert.equal(acct.allowed(), false, 'a check more than two weeks old no longer counts');
  const none = new MinecraftAccount({ dataRoot: dir, keysDir: join(dir, 'keys'), clientId: () => '' });
  await assert.rejects(none.signIn(), /app ID/);
  await acct.signOut();
  assert.equal(acct.allowed(), false);
});

