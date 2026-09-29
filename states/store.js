import { Worker } from 'node:worker_threads';
import { openSync, closeSync, fstatSync, readSync } from 'node:fs';
import { open, rename, truncate, rm, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { PAGE, ramBlocks, holes as holesOf } from './mapped.js';

export const PACK_PAGES = 64;
const CHUNK = 256;
const PACKS_PER_TASK = 16;
const STRETCH = 16384;
const MAGIC = 'VMSTATES1\n';
const INDEX_MAGIC = 'VMSTATES2\n';
const COMPACT_MIN = 1024 ** 3;

const IDLE_MS = 90_000;

class Pool {
  #workers = [];
  #idle = [];
  #queue = [];
  #pending = new Map();
  #next = 1;
  #timer = null;

  constructor(n, { idleMs = IDLE_MS } = {}) {
    this.n = n;
    this.idleMs = idleMs;
  }

  #start() {
    for (let i = 0; i < this.n; i++) {
      const w = new Worker(new URL('./worker.js', import.meta.url));
      w.unref();
      w.on('message', ({ id, result, error }) => {
        const t = this.#pending.get(id);
        this.#pending.delete(id);
        this.#idle.push(w);
        this.#pump();
        if (error) t.reject(new Error(error));
        else t.resolve(result);
      });
      w.on('error', (e) => { for (const t of this.#pending.values()) t.reject(e); this.#pending.clear(); });
      this.#workers.push(w);
      this.#idle.push(w);
    }
  }

  run(op, args, { urgent = false } = {}) {
    clearTimeout(this.#timer);
    if (!this.#workers.length) this.#start();
    return new Promise((resolve, reject) => {
      const t = { op, args, resolve, reject };
      if (urgent) this.#queue.unshift(t);
      else this.#queue.push(t);
      this.#pump();
    });
  }

  #pump() {
    while (this.#idle.length && this.#queue.length) {
      const w = this.#idle.pop();
      const t = this.#queue.shift();
      const id = this.#next++;
      this.#pending.set(id, t);
      w.postMessage({ id, op: t.op, args: t.args });
    }
    if (!this.#pending.size && !this.#queue.length && this.#workers.length) {
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => this.#end(), this.idleMs);
      this.#timer.unref();
    }
  }

  #end() {
    if (this.#pending.size || this.#queue.length) return;
    const ws = this.#workers;
    this.#workers = [];
    this.#idle = [];
    for (const w of ws) w.terminate();
  }

  get size() { return this.n; }
  get running() { return this.#workers.length; }

  async close() {
    clearTimeout(this.#timer);
    const ws = this.#workers;
    this.#workers = [];
    this.#idle = [];
    await Promise.all(ws.map((w) => w.terminate()));
  }
}

class Pages {
  constructor(cap = 1 << 16) {
    this.cap = cap;
    this.hashes = new Uint32Array(cap * 4);
    this.pack = new Uint32Array(cap);
    this.slot = new Uint16Array(cap);
    this.refs = new Uint32Array(cap);
    this.next = 1;
    this.free = [];
    this.count = 0;
    this.table = new Uint32Array(cap * 2);
  }

  #grow() {
    const cap = this.cap * 2;
    const grow = (a, n) => { const b = new a.constructor(n); b.set(a); return b; };
    this.hashes = grow(this.hashes, cap * 4);
    this.pack = grow(this.pack, cap);
    this.slot = grow(this.slot, cap);
    this.refs = grow(this.refs, cap);
    this.cap = cap;
  }

  #rehash(size) {
    this.table = new Uint32Array(size);
    for (let id = 1; id < this.next; id++) if (this.refs[id]) this.#place(id);
  }

  #place(id) {
    const mask = this.table.length - 1;
    let i = this.hashes[id * 4] & mask;
    while (this.table[i]) i = (i + 1) & mask;
    this.table[i] = id;
  }

  find(d, i) {
    const mask = this.table.length - 1;
    const h = this.hashes;
    for (let s = d[i * 4] & mask; ; s = (s + 1) & mask) {
      const id = this.table[s];
      if (!id) return 0;
      if (h[id * 4] === d[i * 4] && h[id * 4 + 1] === d[i * 4 + 1] && h[id * 4 + 2] === d[i * 4 + 2] && h[id * 4 + 3] === d[i * 4 + 3]) return id;
    }
  }

  add(d, i) {
    let id = this.free.pop();
    if (id === undefined) {
      if (this.next >= this.cap) this.#grow();
      id = this.next++;
    }
    this.hashes.set(d.subarray(i * 4, i * 4 + 4), id * 4);
    this.refs[id] = 0;
    this.count++;
    if (this.count * 2 > this.table.length) this.#rehash(this.table.length * 2);
    this.#place(id);
    return id;
  }

  remove(id) {
    const mask = this.table.length - 1;
    let i = this.hashes[id * 4] & mask;
    while (this.table[i] !== id) i = (i + 1) & mask;
    for (let j = (i + 1) & mask; this.table[j]; j = (j + 1) & mask) {
      const home = this.hashes[this.table[j] * 4] & mask;
      if ((j > i && (home <= i || home > j)) || (j < i && home <= i && home > j)) {
        this.table[i] = this.table[j];
        i = j;
      }
    }
    this.table[i] = 0;
    this.free.push(id);
    this.count--;
  }

  bytes() {
    return this.hashes.byteLength + this.pack.byteLength + this.slot.byteLength + this.refs.byteLength + this.table.byteLength;
  }
}

const zstd = (buf) => zlib.zstdCompressSync(buf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } });
const idsOf = (st) => new Uint32Array(new Uint8Array(zlib.zstdDecompressSync(st.index)).buffer);

export class PageStore {
  #pages = new Pages();
  #packs = [];
  #freePacks = [];
  #states = new Map();
  #putting = Promise.resolve();
  #dirty = false;
  #disk = null;

  constructor({ workers = Math.max(2, Math.min(8, Math.floor(os.availableParallelism() / 3))), level = 1, compactMin = COMPACT_MIN, idleMs } = {}) {
    this.pool = new Pool(workers, { idleMs });
    this.level = level;
    this.compactMin = compactMin;
  }

  has(key) { return this.#states.has(key); }

  list() {
    return [...this.#states.values()].map(({ key, size, pages, at, meta }) => ({ key, size, pages, at, meta }));
  }

  stats() {
    let packed = 0;
    let waste = 0;
    for (const p of this.#packs) if (p) { packed += p.sab.byteLength; waste += (p.sab.byteLength * (p.pages - p.live)) / p.pages; }
    let index = 0;
    let raw = 0;
    for (const st of this.#states.values()) { index += st.index.length; raw += st.size; }
    return {
      states: this.#states.size, pages: this.#pages.count, packs: this.#packs.filter(Boolean).length,
      bytes: packed + index + this.#pages.bytes(), packed, waste: Math.round(waste), index, table: this.#pages.bytes(), raw,
    };
  }

  put(key, path, meta = {}) {
    const run = this.#putting.then(() => this.#put(key, path, meta));
    this.#putting = run.catch(() => {});
    return run;
  }

  async #put(key, path, meta) {
    const t0 = performance.now();
    const fd = openSync(path, 'r');
    let size;
    let skip;
    try {
      size = fstatSync(fd).size;
      const n = Math.ceil(size / PAGE);
      try {
        skip = holesOf(ramBlocks(fd, size), size);
      } catch {
        skip = new Uint8Array(n);
      }
    } finally {
      closeSync(fd);
    }
    const n = skip.length;

    const per = Math.ceil(n / this.pool.size / CHUNK) * CHUNK || CHUNK;
    const ranges = [];
    for (let from = 0; from < n; from += per) ranges.push([from, Math.min(n, from + per)]);
    const hashed = await Promise.all(ranges.map(([from, to]) => this.pool.run('hash', { path, from, to, holes: skip })));
    const t1 = performance.now();

    const P = this.#pages;
    const ids = new Uint32Array(n);
    const fresh = [];
    let pages = 0;
    ranges.forEach(([from], r) => {
      const { flags, digests } = hashed[r];
      const d = new Uint32Array(digests.buffer);
      for (let i = 0; i < flags.length; i++) {
        if (flags[i]) continue;
        let id = P.find(d, i);
        if (!id) { id = P.add(d, i); fresh.push([id, from + i]); }
        P.refs[id]++;
        ids[from + i] = id;
        pages++;
      }
    });
    const t2 = performance.now();
    const packs = [];
    for (let k = 0; k < fresh.length; k += PACK_PAGES) packs.push(fresh.slice(k, k + PACK_PAGES));
    const packIds = packs.map((group) => {
      const pid = this.#freePacks.pop() ?? this.#packs.length;
      this.#packs[pid] = null;
      group.forEach(([id], slot) => { P.pack[id] = pid; P.slot[id] = slot; });
      return pid;
    });

    let stored = 0;
    try {
      const tasks = [];
      for (let k = 0; k < packs.length; k += PACKS_PER_TASK) {
        const some = packs.slice(k, k + PACKS_PER_TASK);
        tasks.push(this.pool.run('pack', { path, level: this.level, packs: some.map((g) => g.map(([, block]) => block)) }).then((sabs) => {
          sabs.forEach((sab, j) => {
            this.#packs[packIds[k + j]] = { sab, pages: some[j].length, live: some[j].length };
            stored += sab.byteLength;
          });
        }));
      }
      await Promise.all(tasks);
    } catch (e) {
      this.#release(ids);
      for (const pid of packIds) { this.#packs[pid] = null; this.#freePacks.push(pid); }
      throw e;
    }
    for (const [id] of fresh) if (!this.#packs[P.pack[id]]) throw new Error('page packed nowhere');

    const old = this.#states.get(key);
    this.#states.set(key, { key, size, blocks: n, pages, index: zstd(Buffer.from(ids.buffer)), at: Date.now(), meta });
    if (old) this.#release(idsOf(old));
    this.#dirty = true;
    const t3 = performance.now();
    return { size, pages, fresh: fresh.length, stored, ms: Math.round(t3 - t0), phases: { hash: Math.round(t1 - t0), lookup: Math.round(t2 - t1), pack: Math.round(t3 - t2) } };
  }

  #release(ids) {
    const P = this.#pages;
    for (const id of ids) {
      if (!id) continue;
      if (--P.refs[id]) continue;
      const pid = P.pack[id];
      P.remove(id);
      const pk = this.#packs[pid];
      if (pk && --pk.live === 0) { this.#packs[pid] = null; this.#freePacks.push(pid); }
    }
  }

  async get(key, path) {
    const t0 = performance.now();
    const st = this.#states.get(key);
    if (!st) throw new Error(`no state ${key}`);
    const ids = idsOf(st);
    const P = this.#pages;
    const fh = await open(path, 'w', 0o600);
    await fh.close();
    const tasks = [];
    for (let from = 0; from < ids.length; from += STRETCH) {
      const to = Math.min(ids.length, from + STRETCH);
      const packOf = new Uint32Array(to - from);
      const slotOf = new Uint16Array(to - from);
      const used = new Map();
      for (let i = from; i < to; i++) {
        const id = ids[i];
        if (!id) continue;
        const pid = P.pack[id];
        packOf[i - from] = pid + 1;
        slotOf[i - from] = P.slot[id];
        if (!used.has(pid)) used.set(pid, [pid, this.#packs[pid].sab, this.#packs[pid].pages]);
      }
      if (used.size) tasks.push(this.pool.run('build', { path, from, packOf, slotOf, packs: [...used.values()] }, { urgent: true }));
    }
    const unpacked = (await Promise.all(tasks)).reduce((a, b) => a + b, 0);
    await truncate(path, st.size);
    return { size: st.size, pages: st.pages, unpacked, ms: Math.round(performance.now() - t0) };
  }

  copy(from, to, meta) {
    const st = this.#states.get(from);
    if (!st) throw new Error(`no state ${from}`);
    const ids = idsOf(st);
    for (const id of ids) if (id) this.#pages.refs[id]++;
    const old = this.#states.get(to);
    this.#states.set(to, { ...st, key: to, at: Date.now(), meta: meta ?? st.meta });
    if (old) this.#release(idsOf(old));
    this.#dirty = true;
  }

  drop(key) {
    const st = this.#states.get(key);
    if (!st) return false;
    this.#states.delete(key);
    this.#release(idsOf(st));
    this.#dirty = true;
    return true;
  }

  get dirty() { return this.#dirty; }

  async checkpoint(dir) {
    await this.#putting;
    const t0 = performance.now();
    const P = this.#pages;
    const n = P.next;
    const arrays = [P.hashes.slice(0, n * 4), P.pack.slice(0, n), P.slot.slice(0, n), P.refs.slice(0, n), Uint32Array.from(P.free)];
    const packs = this.#packs.map((p) => (p ? { p, pages: p.pages, live: p.live } : null));
    const states = [...this.#states.values()];
    const head = { next: n, count: P.count, free: P.free.length };
    this.#dirty = false;
    const d = this.#disk;
    let kept = 0;
    for (const x of packs) if (x && d && x.p.disk?.gen === d.gen) kept += x.p.sab.byteLength;
    const unused = d ? d.size - kept : 0;
    const compact = !d || (unused >= this.compactMin && unused * 2 > d.size);
    const gen = compact ? (d?.gen ?? 0) + 1 : d.gen;
    const file = `packs-${gen}.bin`;
    const at = new Map();
    let wrote = 0;
    let packBytes = 0;
    try {
      const fh = await open(join(dir, file), compact ? 'w' : 'a', 0o600);
      try {
        const start = compact ? 0 : (await fh.stat()).size;
        let off = start;
        for (const x of packs) {
          if (!x || (!compact && x.p.disk?.gen === gen)) continue;
          const b = Buffer.from(x.p.sab);
          await fh.write(b);
          at.set(x.p, off);
          off += b.length;
        }
        packBytes = off - start;
        wrote = packBytes;
        await fh.sync();
      } finally {
        await fh.close();
      }
      const index = {
        ...head, gen, packsFile: file,
        packs: packs.map((x) => (x ? { off: at.get(x.p) ?? x.p.disk.off, len: x.p.sab.byteLength, pages: x.pages, live: x.live } : null)),
        states: states.map(({ index: _, ...st }) => ({ ...st, indexLen: _.length })),
      };
      const hb = Buffer.from(JSON.stringify(index));
      const len = Buffer.alloc(4);
      len.writeUInt32LE(hb.length);
      const u8 = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
      const ih = await open(join(dir, 'index.part'), 'w', 0o600);
      try {
        for (const b of [Buffer.from(INDEX_MAGIC), len, hb, ...arrays.map(u8), ...states.map((st) => st.index)]) {
          await ih.write(b);
          wrote += b.length;
        }
        await ih.sync();
      } finally {
        await ih.close();
      }
      await rename(join(dir, 'index.part'), join(dir, 'index.bin'));
    } catch (e) {
      this.#dirty = true;
      throw e;
    }
    for (const [p, off] of at) p.disk = { gen, off };
    const { size } = await stat(join(dir, file));
    this.#disk = { gen, file, size };
    if (compact && d) await rm(join(dir, d.file), { force: true });
    return { wrote, packBytes, packs: at.size, states: states.length, compacted: compact && Boolean(d), file, size, ms: Math.round(performance.now() - t0) };
  }

  async loadCheckpoint(dir) {
    let fd;
    try { fd = openSync(join(dir, 'index.bin'), 'r'); } catch { return false; }
    let head;
    let pf = null;
    try {
      let pos = 0;
      const read = (k) => { const b = Buffer.alloc(k); const got = readSync(fd, b, 0, k, pos); if (got !== k) throw new Error('checkpoint index cut short'); pos += k; return b; };
      if (read(INDEX_MAGIC.length).toString() !== INDEX_MAGIC) throw new Error('not a checkpoint index');
      head = JSON.parse(read(read(4).readUInt32LE(0)).toString());
      const P = pagesFrom(head, read);
      pf = openSync(join(dir, head.packsFile), 'r');
      const packs = head.packs.map((p) => {
        if (!p) return null;
        const sab = new SharedArrayBuffer(p.len);
        if (readSync(pf, new Uint8Array(sab), 0, p.len, p.off) !== p.len) throw new Error('packs file cut short');
        return { sab, pages: p.pages, live: p.live, disk: { gen: head.gen, off: p.off } };
      });
      const states = new Map();
      for (const { indexLen, ...st } of head.states) states.set(st.key, { ...st, index: read(indexLen) });
      this.#pages = P;
      this.#packs = packs;
      this.#freePacks = packs.flatMap((p, i) => (p ? [] : [i]));
      this.#states = states;
      this.#disk = { gen: head.gen, file: head.packsFile, size: fstatSync(pf).size };
      this.#dirty = false;
    } finally {
      closeSync(fd);
      if (pf !== null) closeSync(pf);
    }
    for (const f of await readdir(dir)) if (/^packs-\d+\.bin$/.test(f) && f !== head.packsFile) await rm(join(dir, f), { force: true });
    return true;
  }

  async save(path) {
    await this.#putting;
    const P = this.#pages;
    const packs = this.#packs.map((p) => (p ? { pages: p.pages, live: p.live, len: p.sab.byteLength } : null));
    const states = [...this.#states.values()].map(({ index, ...st }) => ({ ...st, indexLen: index.length }));
    const head = Buffer.from(JSON.stringify({ next: P.next, count: P.count, free: P.free.length, packs, states }));
    const fh = await open(`${path}.part`, 'w', 0o600);
    try {
      const len = Buffer.alloc(4);
      len.writeUInt32LE(head.length);
      const u8 = (a, n) => Buffer.from(a.buffer, a.byteOffset, n * a.BYTES_PER_ELEMENT);
      const parts = [Buffer.from(MAGIC), len, head,
        u8(P.hashes, P.next * 4), u8(P.pack, P.next), u8(P.slot, P.next), u8(P.refs, P.next), Buffer.from(Uint32Array.from(P.free).buffer)];
      for (const p of this.#packs) if (p) parts.push(Buffer.from(p.sab));
      for (const st of this.#states.values()) parts.push(st.index);
      for (const b of parts) await fh.write(b);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(`${path}.part`, path);
  }

  async load(path) {
    let fd;
    try { fd = openSync(path, 'r'); } catch { return false; }
    try {
      let pos = 0;
      const read = (n) => { const b = Buffer.alloc(n); const got = readSync(fd, b, 0, n, pos); if (got !== n) throw new Error('store file cut short'); pos += n; return b; };
      if (read(MAGIC.length).toString() !== MAGIC) throw new Error('not a store file');
      const head = JSON.parse(read(read(4).readUInt32LE(0)).toString());
      const P = pagesFrom(head, read);
      const packs = head.packs.map((p) => {
        if (!p) return null;
        const sab = new SharedArrayBuffer(p.len);
        const b = read(p.len);
        Buffer.from(sab).set(b);
        return { sab, pages: p.pages, live: p.live };
      });
      const states = new Map();
      for (const { indexLen, ...st } of head.states) states.set(st.key, { ...st, index: read(indexLen) });
      this.#pages = P;
      this.#packs = packs;
      this.#freePacks = packs.flatMap((p, i) => (p ? [] : [i]));
      this.#states = states;
      return true;
    } finally {
      closeSync(fd);
    }
  }

  close() { return this.pool.close(); }
}

function pagesFrom(head, read) {
  const P = new Pages(Math.max(1 << 16, 2 ** Math.ceil(Math.log2(head.next + 1))));
  const into = (a, n) => { const b = read(n * a.BYTES_PER_ELEMENT); new Uint8Array(a.buffer, 0, b.length).set(b); };
  into(P.hashes, head.next * 4);
  into(P.pack, head.next);
  into(P.slot, head.next);
  into(P.refs, head.next);
  P.free = [...new Uint32Array(new Uint8Array(read(head.free * 4)).buffer)];
  P.next = head.next;
  P.count = head.count;
  P.table = new Uint32Array(2 ** Math.ceil(Math.log2(head.count * 2 + 2)));
  for (let id = 1; id < P.next; id++) if (P.refs[id]) {
    const mask = P.table.length - 1;
    let i = P.hashes[id * 4] & mask;
    while (P.table[i]) i = (i + 1) & mask;
    P.table[i] = id;
  }
  return P;
}

