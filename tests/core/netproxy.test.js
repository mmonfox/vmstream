import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decide, allowed, publicIp, startProxy, sniOf } from '../../core/netproxy.js';

const dns = (answers) => async (host) => {
  if (!(host in answers)) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
  return answers[host];
};

test('what may go out: nothing while off; the list; the filter; the web only; public addresses only', async () => {
  const resolve = dns({ 'wikipedia.org': ['198.35.26.96'], 'en.wikipedia.org': ['198.35.26.96'], 'blocked.example': ['0.0.0.0'], 'sneaky.example': ['192.168.1.1'] });
  assert.deepEqual(await decide('wikipedia.org', 443, { mode: 'off' }, { resolve }), { refuse: 'the internet is off here' });
  assert.deepEqual(await decide('wikipedia.org', 443, {}, { resolve }), { refuse: 'the internet is off here' }, 'no setting: off');
  const list = { mode: 'allowlist', allow: ['wikipedia.org'] };
  assert.deepEqual(await decide('en.wikipedia.org', 443, list, { resolve }), { ip: '198.35.26.96' });
  assert.match((await decide('example.com', 443, list, { resolve })).refuse, /isn't on the list/);
  const filtered = { mode: 'filtered', dns: 'cloudflare-family' };
  assert.deepEqual(await decide('wikipedia.org', 80, filtered, { resolve }), { ip: '198.35.26.96' });
  assert.match((await decide('blocked.example', 443, filtered, { resolve })).refuse, /blocks/);
  assert.match((await decide('sneaky.example', 443, filtered, { resolve })).refuse, /blocks/, 'a name for a private address is refused');
  assert.match((await decide('nothing.example', 443, filtered, { resolve })).refuse, /has no/);
  assert.match((await decide('wikipedia.org', 25, filtered, { resolve })).refuse, /only the web/);
  assert.match((await decide('10.0.0.1', 443, filtered, { resolve })).refuse, /by name only/);
  assert.equal(allowed('evilwikipedia.org', ['wikipedia.org']), false);
  assert.equal(allowed('a.lichess.org', ['*.lichess.org']), true);
  assert.deepEqual(['8.8.8.8', '127.0.0.1', '10.1.2.3', '172.20.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '224.0.0.1'].map(publicIp), [true, false, false, false, false, false, false, false]);
});

test('the proxy: CONNECT to an allowed site is piped through; anything else gets a 403 with the reason', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'proxy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const origin = net.createServer((s) => s.on('data', (d) => s.write(`echo ${d}`)));
  await new Promise((ok) => origin.listen(0, '127.0.0.1', ok));
  t.after(() => origin.close());
  const path = join(dir, 'proxy.sock');
  const proxy = startProxy({
    paths: () => [path], rules: () => ({ mode: 'allowlist', allow: ['ok.example'] }),
    resolve: dns({ 'ok.example': ['93.184.216.34'] }), connect: () => net.connect(origin.address().port, '127.0.0.1'),
  });
  t.after(() => proxy.close());
  const talk = (text, name) => new Promise((resolve) => {
    const c = net.connect(path);
    let got = '';
    c.on('data', (d) => {
      got += d;
      if (got.includes('Established') && !c.sent) {
        c.sent = true;
        const h = hello(name);
        c.write(h.subarray(0, 20));
        setTimeout(() => c.write(h.subarray(20)), 20);
      }
      if (got.includes('echo') || got.includes('403')) { c.end(); resolve(got); }
    });
    c.on('close', () => resolve(got));
    c.write(text);
  });
  assert.match(await talk('CONNECT ok.example:443 HTTP/1.1\r\nHost: ok.example\r\n\r\n', 'ok.example'), /200 Connection Established\r\n\r\necho /);
  assert.doesNotMatch(await talk('CONNECT ok.example:443 HTTP/1.1\r\n\r\n', 'other.example'), /echo/, 'a hello naming another site on the same address goes nowhere');
  assert.doesNotMatch(await talk('CONNECT ok.example:443 HTTP/1.1\r\n\r\n', null), /echo/, 'nor one naming none');
  assert.match(await talk('CONNECT other.example:443 HTTP/1.1\r\n\r\n'), /403 Forbidden[\s\S]*other.example isn't on the list/);
  assert.match(await talk('CONNECT ok.example:80 HTTP/1.1\r\n\r\n'), /403 Forbidden[\s\S]*port 443 only/);
});

function hello(host) {
  const u16 = (n) => Buffer.from([n >> 8, n & 255]);
  const name = Buffer.from(host ?? '');
  const grease = Buffer.concat([u16(0xfe0d), u16(4), Buffer.from([0, 0, 1, 2])]);
  const sni = host ? Buffer.concat([u16(0), u16(name.length + 5), u16(name.length + 3), Buffer.from([0]), u16(name.length), name]) : Buffer.alloc(0);
  const exts = Buffer.concat([grease, sni]);
  const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32), Buffer.from([0]), u16(2), Buffer.from([0x13, 1]), Buffer.from([1, 0]), u16(exts.length), exts]);
  const hs = Buffer.concat([Buffer.from([1, 0, body.length >> 8, body.length & 255]), body]);
  return Buffer.concat([Buffer.from([0x16, 3, 1]), u16(hs.length), hs]);
}

test('a TLS hello: its server name, more to come, or not one at all', () => {
  assert.deepEqual(sniOf(hello('Example.org')), { sni: 'example.org' });
  assert.deepEqual(sniOf(hello(null)), { sni: null });
  assert.deepEqual(sniOf(hello('example.org').subarray(0, 30)), { more: true });
  assert.deepEqual(sniOf(Buffer.from('GET / HTTP/1.1\r\n')), { bad: true });
});
