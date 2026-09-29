import net from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { start } from '../main.js';

export const sha = (b) => createHash('sha256').update(b).digest('hex');

export class FtpClient {
  constructor(path) {
    this.sock = net.connect(path);
    this.buf = '';
    this.lines = [];
    this.pending = [];
    this.waiters = [];
    this.closed = false;
    this.sock.on('data', (d) => {
      this.buf += d.toString('latin1');
      let i;
      while ((i = this.buf.indexOf('\r\n')) >= 0) {
        const l = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        this.lines.push(l);
        this.pending.push(l);
      }
      this.#wake();
    });
    this.sock.on('close', () => { this.closed = true; this.#wake(); });
    this.sock.on('error', () => {});
  }

  static async open(path) {
    const c = new FtpClient(path);
    const hello = await c.reply();
    if (hello.code !== 220) throw new Error(`greeting ${hello.text}`);
    return c;
  }

  #wake() { for (const w of this.waiters.splice(0)) w(); }

  #take() {
    const first = this.pending[0];
    if (first === undefined) return null;
    const m = /^(\d{3})([ -])/.exec(first);
    if (!m) throw new Error(`not a reply: ${JSON.stringify(first)}`);
    if (m[2] === ' ') {
      this.pending.shift();
      return { code: Number(m[1]), text: first.slice(4), lines: [first] };
    }
    const end = this.pending.findIndex((l, i) => i > 0 && l.startsWith(`${m[1]} `));
    if (end < 0) return null;
    const lines = this.pending.splice(0, end + 1);
    return { code: Number(m[1]), text: lines.at(-1).slice(4), lines };
  }

  async reply(ms = 5000) {
    const until = Date.now() + ms;
    for (;;) {
      const r = this.#take();
      if (r) return r;
      if (this.closed) throw new Error('control connection closed');
      if (Date.now() > until) throw new Error(`no reply; got ${JSON.stringify(this.pending)}`);
      await new Promise((res) => { this.waiters.push(res); setTimeout(res, 50); });
    }
  }

  send(line) { this.sock.write(`${line}\r\n`, 'latin1'); }
  async cmd(line, ms) { this.send(line); return this.reply(ms); }

  async login() {
    await this.cmd('USER anonymous');
    return this.cmd('PASS IEUser@');
  }

  async passive(extended = false) {
    const r = await this.cmd(extended ? 'EPSV' : 'PASV');
    if (extended) return { r, port: Number(/\(\|\|\|(\d+)\|\)/.exec(r.text)[1]) };
    const n = /\((\d+),(\d+),(\d+),(\d+),(\d+),(\d+)\)/.exec(r.text).slice(1).map(Number);
    return { r, ip: n.slice(0, 4).join('.'), port: n[4] * 256 + n[5] };
  }

  async transfer(dir, line, { extended = false, ms = 5000 } = {}) {
    const { port } = await this.passive(extended);
    const data = net.connect(join(dir, `${port}.sock`));
    const chunks = [];
    data.on('data', (c) => chunks.push(c));
    data.on('error', () => {});
    const closed = new Promise((res) => data.on('close', res));
    const first = await this.cmd(line, ms);
    if (first.code >= 400) { data.destroy(); return { first, port }; }
    const last = await this.reply(ms);
    await closed;
    return { first, last, port, body: Buffer.concat(chunks) };
  }

  close() { this.sock.destroy(); }
}

export const bytes = {
  tool: randomBytes(300_000),
  retro: randomBytes(1_000),
  game: randomBytes(50_000),
  bad: randomBytes(20_000),
  short: randomBytes(10_000),
  long: randomBytes(10_000),
  big1: randomBytes(400_000),
  big2: randomBytes(400_000),
  big3: randomBytes(400_000),
  evil: randomBytes(400_000),
};

const RUNS = { 'xp,vista,win10': { min: '5.1' }, win98: { max: '4.90' }, android: {}, xp: { min: '5.1', max: '5.2' }, win10: { arch: 'x86_64' } };
const entry = (id, filename, platform, os, body, extra = {}) => ({
  id, name: id, version: '1.0', platform, folder: platform === 'android' ? 'games' : 'programs', runs: RUNS[os.join()], filename,
  url: `https://downloads.example.org/${filename}`, sha256: sha(body), size: body.length, date: '2020-02-03', ...extra,
});

export const entries = [
  entry('tool', 'tool-1.0.exe', 'windows', ['xp', 'vista', 'win10'], bytes.tool),
  entry('retro', 'Retro98.exe', 'windows', ['win98'], bytes.retro),
  entry('game', 'game.apk', 'android', ['android'], bytes.game),
  entry('bad', 'bad.exe', 'windows', ['xp'], bytes.bad, { sha256: sha(Buffer.from('something else')) }),
  entry('short', 'short.exe', 'windows', ['xp'], bytes.short),
  entry('long', 'long.exe', 'windows', ['xp'], bytes.long),
  entry('big1', 'big1.exe', 'windows', ['win10'], bytes.big1),
  entry('big2', 'big2.exe', 'windows', ['win10'], bytes.big2),
  entry('big3', 'big3.exe', 'windows', ['win10'], bytes.big3),
  entry('evil', 'evil.exe', 'windows', ['win10'], bytes.evil, { sha256: sha(Buffer.from('the real evil.exe')) }),
];

export function served(id) {
  if (id === 'short') return bytes.short.subarray(0, 5000);
  if (id === 'long') return Buffer.concat([bytes.long, Buffer.from('extra')]);
  return bytes[id];
}

export function fakeFetcher({ delayMs = 0, chunk = 16384, pauseAt = Infinity } = {}) {
  const calls = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const fetcher = async (e, signal) => {
    calls.push(e.id);
    const body = served(e.id);
    return Readable.from((async function* gen() {
      for (let i = 0; i < body.length;) {
        if (i === pauseAt) {
          await new Promise((resolve, reject) => {
            gate.then(resolve);
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        if (delayMs) await sleep(delayMs, null, { signal });
        const end = Math.min(i + chunk, body.length, i < pauseAt ? pauseAt : Infinity);
        yield body.subarray(i, end);
        i = end;
      }
    })());
  };
  return { fetcher, calls, release: () => release() };
}

export async function catalogueFile(dir, list = entries, settings = {}, local = []) {
  const file = join(dir, 'catalogue.js');
  await writeFile(file, `export default ${JSON.stringify(list, null, 1)};\nexport const local = ${JSON.stringify(local, null, 1)};\nexport const share = ${JSON.stringify(settings)};\n`);
  return file;
}

export async function startShare({ settings = {}, fetch = fakeFetcher(), timing = {}, ports, local = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'apps-'));
  const catalogue = await catalogueFile(dir, entries, settings, local?.entries ?? []);
  if (local) {
    await mkdir(join(dir, 'local'));
    for (const [name, body] of Object.entries(local.files ?? {})) await writeFile(join(dir, 'local', name), body);
  }
  const logs = [];
  const s = await start({
    catalogue, cache: join(dir, 'cache'), sockets: join(dir, 'run'), fetch: fetch.fetcher, ports, local: join(dir, 'local'),
    timing: { quietMs: 50, progressMs: 40, dataWaitMs: 2000, pasvMs: 5000, lingerMs: 200, ...timing },
  }, (m) => logs.push(m));
  return {
    ...s, dir, logs, calls: fetch.calls, release: fetch.release,
    run: (sys) => (sys ? join(dir, 'run', sys) : join(dir, 'run')),
    open: (sys) => FtpClient.open(join(dir, 'run', ...(sys ? [sys] : []), '21.sock')),
    async stop() {
      s.cache.close();
      await s.share.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export async function tcpBridge(count = 11) {
  const servers = [];
  let dir = null;
  for (let i = 0; i < count; i++) {
    const srv = net.createServer({ allowHalfOpen: true }, (tcp) => {
      const port = srv.address().port;
      const unix = net.connect({ path: join(dir, `${port}.sock`), allowHalfOpen: true });
      for (const [a, b] of [[tcp, unix], [unix, tcp]]) {
        a.on('error', () => b.destroy());
        a.on('close', () => b.end());
        a.pipe(b);
      }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    servers.push(srv);
  }
  return {
    ports: servers.map((s) => s.address().port),
    to(d) { dir = d; },
    close: () => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))),
  };
}
