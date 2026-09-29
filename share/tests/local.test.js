import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFile, symlink, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCatalogue, snapshot, staticStore } from '../catalogue.js';
import { serveFetcher } from '../fetcher.js';
import { readZip, writeZip } from '../local/lib.mjs';
import { entries, sha, startShare } from './helpers.js';
import net from 'node:net';

const built = randomBytes(120_000);
const pinball = {
  id: 'pinball', name: 'Pinball', version: 'XP', platform: 'windows', folder: 'games', runs: { min: '5.1', max: '5.2' },
  filename: 'Pinball-XP.zip', local: 'Pinball-XP.zip', sha256: sha(built), size: built.length,
};

test('two kinds: a url in the default list, local (and no url) in the local list, unique across both', () => {
  assert.doesNotThrow(() => checkCatalogue(entries, [pinball]));
  const { url: _, ...noUrl } = entries[0];
  assert.throws(() => checkCatalogue(entries, [{ ...pinball, url: 'https://example.org/p.zip' }]), /local\[0\]\.url must be left out/);
  assert.throws(() => checkCatalogue(entries, [{ ...pinball, local: undefined }]), /local\[0\]\.local /);
  assert.throws(() => checkCatalogue(entries, [{ ...pinball, local: '../p.zip' }]), /local\[0\]\.local /);
  assert.throws(() => checkCatalogue([{ ...noUrl, local: 'tool.exe' }]), /catalogue\[0\]\.local must be left out here/);
  assert.throws(() => checkCatalogue([noUrl]), /catalogue\[0\]\.url /);
  assert.throws(() => checkCatalogue(entries, [{ ...pinball, id: 'tool' }]), /local\[0\]\.id repeats/);
  assert.throws(() => checkCatalogue(entries, [{ ...pinball, filename: 'TOOL-1.0.EXE', folder: 'programs' }]), /local\[0\]\.filename repeats/);
  assert.throws(() => checkCatalogue([], [pinball, { ...pinball, id: 'p2', filename: 'p2.zip' }]), /local\[1\]\.local repeats/);
  assert.throws(() => checkCatalogue(entries, [{ ...pinball, sha256: 'abc' }]), /local\[0\]\.sha256 /);
  const snap = snapshot({ default: entries, local: [pinball] });
  const e = snap.byId.get('pinball');
  assert.deepEqual([e.local, e.url, e.host], ['Pinball-XP.zip', null, null]);
  assert.equal(snap.byId.get('tool').local, null);
});

test('a file built here is served from the local folder while it matches its pin, and never fetched', async () => {
  const s = await startShare({ local: { entries: [pinball], files: { 'Pinball-XP.zip': built, 'stray.zip': Buffer.from('x') } } });
  try {
    assert.ok(s.logs.some((l) => /\(1 of 1 built here match\)/.test(l)), s.logs.join('\n'));
    assert.ok(s.logs.some((l) => /local file stray\.zip: in no entry, not served/.test(l)));
    const c = await s.open('xp');
    await c.login();
    const list = await c.transfer(s.run('xp'), 'NLST /windows/games');
    assert.equal(list.body.toString().trim(), 'Pinball-XP.zip');
    assert.equal((await c.cmd('SIZE /windows/games/Pinball-XP.zip')).text, String(built.length));
    const r = await c.transfer(s.run('xp'), 'RETR /windows/games/Pinball-XP.zip');
    assert.equal(r.first.code, 150);
    assert.equal(r.last.code, 226);
    assert.ok(r.body.equals(built));
    const again = await c.transfer(s.run('xp'), 'RETR /windows/games/pinball-xp.zip');
    assert.ok(again.body.equals(built), 'twice, any case');
    assert.deepEqual(s.calls, [], 'the fetcher never heard of it');

    await rm(join(s.dir, 'local', 'Pinball-XP.zip'));
    await writeFile(join(s.dir, 'local', 'Pinball-XP.zip'), randomBytes(built.length));
    const bad = await c.transfer(s.run('xp'), 'RETR /windows/games/Pinball-XP.zip');
    assert.equal(bad.first.code, 550);
    assert.ok(s.logs.some((l) => /Pinball-XP\.zip: its sha256 differs/.test(l)));
    await writeFile(join(s.dir, 'elsewhere.zip'), built);
    await rm(join(s.dir, 'local', 'Pinball-XP.zip'));
    await symlink(join(s.dir, 'elsewhere.zip'), join(s.dir, 'local', 'Pinball-XP.zip'));
    assert.equal((await c.transfer(s.run('xp'), 'RETR /windows/games/Pinball-XP.zip')).first.code, 550);
    await rm(join(s.dir, 'local', 'Pinball-XP.zip'));
    assert.equal((await c.transfer(s.run('xp'), 'RETR /windows/games/Pinball-XP.zip')).first.code, 550, 'missing');
    await writeFile(join(s.dir, 'local', 'Pinball-XP.zip'), built);
    assert.ok((await c.transfer(s.run('xp'), 'RETR /windows/games/Pinball-XP.zip')).body.equals(built));
    assert.deepEqual(s.calls, []);
    const v = await s.open('vista');
    await v.login();
    assert.equal((await v.transfer(s.run('vista'), 'RETR /windows/games/Pinball-XP.zip')).first.code, 550);
    c.close();
    v.close();
  } finally {
    await s.stop();
  }
});

test('the fetcher refuses a local entry by id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apps-fetch-'));
  const sock = join(dir, 'f.sock');
  let fetched = 0;
  const server = await serveFetcher({ socketPath: sock, catalogue: staticStore(snapshot({ default: entries, local: [pinball] })), fetchImpl: async () => { fetched++; throw new Error('no'); } });
  try {
    const reply = await new Promise((resolve) => {
      const c = net.connect(sock, () => c.write(`${JSON.stringify({ id: 'pinball', sha256: pinball.sha256 })}\n`));
      let buf = '';
      c.on('data', (d) => { buf += d; });
      c.on('close', () => resolve(buf));
    });
    assert.match(reply, /"ok":false.*never downloaded/);
    assert.equal(fetched, 0);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the local builds\' zips: the same bytes every time, folders listed, names that Windows would merge refused', () => {
  const files = { 'b/x.txt': Buffer.from('hello hello hello hello'), 'a.cmd': Buffer.from('@echo off\r\n'), 'b/c/d.bin': randomBytes(5000) };
  const z = writeZip(files);
  assert.ok(z.equals(writeZip({ 'b/c/d.bin': files['b/c/d.bin'], 'a.cmd': files['a.cmd'], 'b/x.txt': files['b/x.txt'] })), 'order of the input does not matter');
  const back = readZip(z);
  assert.deepEqual(back.map((e) => e.name), ['a.cmd', 'b/', 'b/c/', 'b/c/d.bin', 'b/x.txt']);
  for (const e of back.filter((x) => !x.dir)) assert.ok(e.data.equals(files[e.name]), e.name);
  assert.throws(() => writeZip({ 'A.txt': Buffer.alloc(1), 'a.txt': Buffer.alloc(1) }), /repeats, ignoring case/);
  assert.throws(() => writeZip({ '../x': Buffer.alloc(1) }), /bad path/);
  assert.throws(() => writeZip({ '/x': Buffer.alloc(1) }), /bad path/);
});
