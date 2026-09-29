import { open, rename, rm, mkdir, readdir, lstat, statfs, utimes } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';

const MiB = 1024 * 1024;
const HASH_NAME = /^[0-9a-f]{64}$/;
const STALL_MS = 120_000;

export class FetchError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const aborted = (signal) => signal?.reason instanceof FetchError ? signal.reason : new FetchError('aborted', 'stopped');

export function raceAbort(p, signal) {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(aborted(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(aborted(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

class Slots {
  #busy = 0;
  #queue = [];
  constructor(limit) { this.limit = limit; }

  acquire(signal) {
    if (this.#busy < this.limit()) {
      this.#busy++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const w = { resolve, reject };
      this.#queue.push(w);
      signal?.addEventListener('abort', () => {
        const i = this.#queue.indexOf(w);
        if (i >= 0) { this.#queue.splice(i, 1); reject(aborted(signal)); }
      }, { once: true });
    });
  }

  release() {
    const next = this.#queue.shift();
    if (next) next.resolve();
    else this.#busy--;
  }
}

class Job {
  constructor(entry) {
    this.entry = entry;
    this.ac = new AbortController();
    this.state = 'queued';
    this.startedAt = null;
    this.received = 0;
    this.done = null;
  }
}

async function writeAll(fh, chunk) {
  for (let off = 0; off < chunk.length;) off += (await fh.write(chunk, off, chunk.length - off, null)).bytesWritten;
}

export class Cache {
  constructor({ dir, fetcher, settings, log = () => {}, now = Date.now, stallMs = STALL_MS, local = null }) {
    Object.assign(this, { dir, fetcher, settings, log, now, stallMs, local });
    this.tmp = join(dir, 'tmp');
    this.index = new Map();
    this.jobs = new Map();
    this.failed = new Map();
    this.reserved = 0;
    this.slots = new Slots(() => this.settings().fetchesAtOnce);
  }

  async init() {
    await mkdir(this.tmp, { recursive: true, mode: 0o700 });
    for (const name of await readdir(this.tmp)) await rm(join(this.tmp, name), { force: true, recursive: true });
    for (const name of await readdir(this.dir)) {
      if (!HASH_NAME.test(name)) continue;
      const st = await lstat(join(this.dir, name));
      if (st.isFile()) this.index.set(name, { size: st.size, used: st.mtimeMs });
    }
    await this.#unlink(this.#reserve(0));
    return this;
  }

  path(sha) { return join(this.dir, sha); }

  get usedBytes() {
    let n = 0;
    for (const f of this.index.values()) n += f.size;
    return n;
  }

  async lookup(entry) {
    if (entry.local) return (await this.local?.open(entry)) ?? null;
    const sha = entry.sha256;
    if (!this.index.has(sha)) return null;
    let fh;
    try {
      fh = await open(this.path(sha), constants.O_RDONLY | constants.O_NOFOLLOW);
      if ((await fh.stat()).size !== entry.size) throw new Error('wrong size');
    } catch {
      await fh?.close().catch(() => {});
      this.index.delete(sha);
      await rm(this.path(sha), { force: true });
      return null;
    }
    const f = this.index.get(sha);
    if (f) f.used = this.now();
    const t = new Date(this.now());
    utimes(this.path(sha), t, t).catch(() => {});
    return fh;
  }

  refusal(entry) {
    const f = this.failed.get(entry.sha256);
    if (!f) return null;
    if (this.now() - f.at < this.settings().retryAfterS * 1000) return f.err;
    this.failed.delete(entry.sha256);
    return null;
  }

  progress(entry) {
    const j = this.jobs.get(entry.sha256);
    return j ? { state: j.state, startedAt: j.startedAt, received: j.received, total: entry.size } : null;
  }

  close() {
    for (const j of this.jobs.values()) j.ac.abort(new FetchError('aborted', 'shutting down'));
  }

  fetch(entry, { admit } = {}) {
    if (entry.local) throw new FetchError('mismatch', `${entry.local} is built here, and is missing or not what the list says`);
    const job = this.jobs.get(entry.sha256);
    if (job) return job;
    const refused = this.refusal(entry);
    if (refused) throw refused;
    if (admit && !admit()) throw new FetchError('busy', 'too many new downloads this hour');
    return this.#start(entry);
  }

  async wait(job, { signal } = {}) {
    await raceAbort(job.done, signal);
    const fh = await this.lookup(job.entry);
    if (!fh) throw new FetchError('space', 'the file was dropped from the cache at once');
    return fh;
  }

  async obtain(entry, { signal, admit } = {}) {
    return this.wait(this.fetch(entry, { admit }), { signal });
  }

  #start(entry) {
    const job = new Job(entry);
    job.done = this.#run(job).finally(() => this.jobs.delete(entry.sha256));
    job.done.catch(() => {});
    this.jobs.set(entry.sha256, job);
    return job;
  }

  #reserve(size) {
    const cap = this.settings().cacheMaxMB * MiB;
    if (size > cap) throw new FetchError('space', `${size} bytes is more than the whole cache`);
    let used = this.usedBytes + this.reserved;
    const victims = [];
    for (const [sha, f] of [...this.index].sort((a, b) => a[1].used - b[1].used)) {
      if (used + size <= cap) break;
      this.index.delete(sha);
      used -= f.size;
      victims.push(sha);
    }
    if (used + size > cap) throw new FetchError('space', 'the cache is full of downloads in progress');
    this.reserved += size;
    return victims;
  }

  async #unlink(victims) {
    for (const sha of victims) {
      await rm(this.path(sha), { force: true });
      this.log(`cache: dropped ${sha.slice(0, 12)}`);
    }
  }

  async #run(job) {
    const { entry } = job;
    let reserved = false, slot = false;
    try {
      await this.slots.acquire(job.ac.signal);
      slot = true;
      await this.#unlink(this.#reserve(entry.size));
      reserved = true;
      const fs = await statfs(this.dir);
      if (fs.bavail * fs.bsize - entry.size < this.settings().minFreeMB * MiB) throw new FetchError('space', 'the disk is nearly full');
      job.state = 'fetching';
      job.startedAt = this.now();
      this.log(`fetch ${entry.id}: ${entry.url}`);
      const body = await this.fetcher(entry, job.ac.signal);
      await this.#store(job, body, job.ac);
      this.log(`fetch ${entry.id}: checked, ${entry.size} bytes`);
    } catch (e) {
      const err = e instanceof FetchError ? e : new FetchError('upstream', e.message);
      if (err.code !== 'busy' && err.code !== 'aborted') {
        this.failed.set(entry.sha256, { at: this.now(), err });
        this.log(`fetch ${entry.id}: ${err.code}: ${err.message}`);
      }
      throw err;
    } finally {
      if (reserved) this.reserved -= entry.size;
      if (slot) this.slots.release();
    }
  }

  async #store(job, body, ac) {
    const { entry } = job;
    const tmp = join(this.tmp, `${entry.sha256}.${randomBytes(6).toString('hex')}.part`);
    const fh = await open(tmp, 'wx', 0o600);
    let closed = false, stall = null;
    const arm = () => {
      clearTimeout(stall);
      stall = setTimeout(() => ac.abort(new FetchError('upstream', `no data for ${this.stallMs / 1000} s`)), this.stallMs);
    };
    const onAbort = () => body.destroy(ac.signal.reason);
    ac.signal.addEventListener('abort', onAbort, { once: true });
    try {
      arm();
      const hash = createHash('sha256');
      let n = 0;
      for await (const chunk of body) {
        arm();
        n += chunk.length;
        if (n > entry.size) throw new FetchError('mismatch', `more than the listed ${entry.size} bytes`);
        hash.update(chunk);
        await writeAll(fh, chunk);
        job.received = n;
      }
      if (n !== entry.size) throw new FetchError('upstream', `download stopped at ${n} of ${entry.size} bytes`);
      const got = hash.digest('hex');
      if (got !== entry.sha256) throw new FetchError('mismatch', `sha256 ${got} is not the listed ${entry.sha256}`);
      await fh.sync();
      await fh.close();
      closed = true;
      await rename(tmp, this.path(entry.sha256));
      this.index.set(entry.sha256, { size: entry.size, used: this.now() });
    } catch (e) {
      body.destroy?.();
      throw e;
    } finally {
      clearTimeout(stall);
      ac.signal.removeEventListener('abort', onAbort);
      if (!closed) await fh.close().catch(() => {});
      await rm(tmp, { force: true });
    }
  }
}
