import net from 'node:net';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { FetchError } from './cache.js';

export const USER_AGENT = 'vmstream-apps/1';
const MAX_REDIRECTS = 5;
const HEADER_MAX = 4096;

export function checkUrl(url) {
  if (url.protocol !== 'https:') throw new FetchError('upstream', `refused ${url.protocol} URL, https only`);
  if (url.username || url.password) throw new FetchError('upstream', 'refused URL with credentials');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host) || host === 'localhost' || host.endsWith('.localhost') || !host.includes('.')) {
    throw new FetchError('upstream', `refused host ${host}`);
  }
}

export async function upstream(entry, { fetchImpl = fetch, signal } = {}) {
  let url = new URL(entry.url);
  for (let hop = 0; ; hop++) {
    checkUrl(url);
    const res = await fetchImpl(url, { redirect: 'manual', signal, headers: { 'user-agent': USER_AGENT, 'accept-encoding': 'identity' } });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel().catch(() => {});
      const to = res.headers.get('location');
      if (!to || hop >= MAX_REDIRECTS) throw new FetchError('upstream', `too many redirects from ${entry.url}`);
      url = new URL(to, url);
      continue;
    }
    if (res.status !== 200 || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new FetchError('upstream', `HTTP ${res.status} from ${url.hostname}`);
    }
    const encoding = res.headers.get('content-encoding');
    if (encoding && encoding !== 'identity') {
      await res.body.cancel().catch(() => {});
      throw new FetchError('upstream', `${url.hostname} sent it ${encoding}-encoded`);
    }
    const length = res.headers.get('content-length');
    if (entry.size !== undefined && length !== null && Number(length) !== entry.size) {
      await res.body.cancel().catch(() => {});
      throw new FetchError('mismatch', `${url.hostname} says ${length} bytes, the list says ${entry.size}`);
    }
    return res;
  }
}

function guard(limit, stallMs, ac) {
  let n = 0, timer = null;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ac.abort(new FetchError('upstream', `no data for ${stallMs / 1000} s`)), stallMs);
  };
  arm();
  return new Transform({
    transform(chunk, _enc, cb) {
      n += chunk.length;
      if (n > limit) return cb(new FetchError('mismatch', `more than the listed ${limit} bytes`));
      arm();
      cb(null, chunk);
    },
    flush(cb) { clearTimeout(timer); cb(); },
    destroy(err, cb) { clearTimeout(timer); cb(err); },
  });
}

export class Throttle {
  #free = -Infinity;

  constructor(rate, { now = () => performance.now(), wait = (ms, signal) => sleep(ms, undefined, { signal }), burstMs = 250 } = {}) {
    Object.assign(this, { rate, now, wait, burstMs });
  }

  async take(n, signal) {
    const r = await this.rate();
    if (!(r > 0)) return;
    const t = this.now();
    this.#free = Math.max(this.#free, t - this.burstMs) + (n / r) * 1000;
    if (this.#free > t) await this.wait(this.#free - t, signal);
  }

  stream(signal) {
    return new Transform({ transform: (chunk, _enc, cb) => this.take(chunk.length, signal).then(() => cb(null, chunk), cb) });
  }
}

export const settingsRate = (catalogue) => async () => ((await catalogue.get())?.settings?.fetchMaxMbps ?? 0) * 125_000;

function readLine(sock, max, ms) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => done(new Error('no header in time')), ms);
    const done = (err, v) => {
      clearTimeout(timer);
      sock.off('data', onData); sock.off('error', done); sock.off('end', onEnd);
      if (err) reject(err); else resolve(v);
    };
    const onEnd = () => done(new Error('closed before the header'));
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const i = buf.indexOf(10);
      if (i >= 0) {
        sock.pause();
        done(null, [buf.subarray(0, i).toString('utf8'), buf.subarray(i + 1)]);
      } else if (buf.length > max) done(new Error('header too long'));
    };
    sock.on('data', onData); sock.once('error', done); sock.once('end', onEnd);
  });
}

export async function serveFetcher({ socketPath, catalogue, fetchImpl = fetch, maxConns = 4, stallMs = 60_000, log = () => {}, throttle = new Throttle(settingsRate(catalogue)) }) {
  await unlink(socketPath).catch(() => {});
  const server = net.createServer(async (conn) => {
    if (server.busy >= maxConns) return conn.destroy();
    server.busy++;
    const ac = new AbortController();
    conn.on('close', () => { server.busy--; ac.abort(new FetchError('aborted', 'the share hung up')); });
    conn.on('error', () => {});
    try {
      const [line] = await readLine(conn, 1024, 5000);
      conn.resume();
      const req = JSON.parse(line);
      const snap = await catalogue.get();
      const entry = snap.byId.get(req?.id);
      if (!entry || entry.sha256 !== String(req.sha256).toLowerCase()) throw new FetchError('upstream', 'not in the list');
      if (entry.local || !entry.url) throw new FetchError('upstream', 'built on this host, never downloaded');
      const res = await upstream(entry, { fetchImpl, signal: ac.signal });
      conn.write(`${JSON.stringify({ ok: true })}\n`);
      await pipeline(Readable.fromWeb(res.body), guard(entry.size, stallMs, ac), throttle.stream(ac.signal), conn, { signal: ac.signal });
      log(`sent ${entry.id}`);
    } catch (e) {
      const reason = ac.signal.reason instanceof FetchError ? ac.signal.reason : e;
      log(`fetch failed: ${reason.message}`);
      if (!conn.destroyed && conn.bytesWritten === 0) {
        conn.end(`${JSON.stringify({ ok: false, code: reason.code ?? 'upstream', error: String(reason.message).slice(0, 300) })}\n`);
      } else conn.destroy();
    }
  });
  server.busy = 0;
  server.maxConnections = maxConns * 2;
  await new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
  return server;
}

export function socketFetcher(socketPath) {
  return (entry, signal) => new Promise((resolve, reject) => {
    const sock = net.connect(socketPath);
    const onAbort = () => sock.destroy();
    signal?.addEventListener('abort', onAbort, { once: true });
    sock.once('connect', async () => {
      try {
        sock.write(`${JSON.stringify({ id: entry.id, sha256: entry.sha256 })}\n`);
        const [line, rest] = await readLine(sock, HEADER_MAX, 120_000);
        const h = JSON.parse(line);
        if (!h.ok) throw new FetchError(h.code === 'mismatch' ? 'mismatch' : 'upstream', h.error || 'the fetcher refused');
        if (rest.length) sock.unshift(rest);
        resolve(sock);
      } catch (e) {
        sock.destroy();
        reject(e instanceof FetchError ? e : new FetchError('upstream', e.message));
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    });
    sock.once('error', (e) => reject(new FetchError('upstream', `fetcher: ${e.code ?? e.message}`)));
  });
}

async function pin(url) {
  const res = await upstream({ url });
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of Readable.fromWeb(res.body)) { hash.update(chunk); size += chunk.length; }
  console.log(`url: '${url}',\nsha256: '${hash.digest('hex')}',\nsize: ${size},`);
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === 'pin' && rest[0]) {
    await pin(rest[0]);
  } else if (mode === 'serve') {
    const { values } = parseArgs({ args: rest, options: { socket: { type: 'string' }, catalogue: { type: 'string' } } });
    if (!values.socket || !values.catalogue) throw new Error('serve needs --socket and --catalogue');
    const { CatalogueStore } = await import('./catalogue.js');
    const log = (m) => console.error(`apps-fetcher: ${m}`);
    const catalogue = new CatalogueStore(values.catalogue, { log });
    await catalogue.load();
    await serveFetcher({ socketPath: values.socket, catalogue, log });
    log(`listening on ${values.socket}`);
  } else {
    console.error('usage: fetcher.js serve --socket PATH --catalogue FILE | fetcher.js pin URL');
    process.exit(2);
  }
}
