import net from 'node:net';
import { rm, unlink, mkdir } from 'node:fs/promises';
import { join, normalize, isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { PageStore } from './store.js';

const { values: opt } = parseArgs({
  options: {
    socket: { type: 'string' },
    stage: { type: 'string' },
    data: { type: 'string' },
    workers: { type: 'string' },
    'checkpoint-minutes': { type: 'string', default: '60' },
  },
});
const log = (...a) => console.log('[states]', ...a);
const MB = (n) => `${(n / 1e6).toFixed(0)} MB`;

function inStage(file) {
  if (typeof file !== 'string' || !file || isAbsolute(file)) throw new Error('file must be a name in the stage folder');
  const rel = normalize(file);
  if (rel.startsWith('..') || rel.includes('/../')) throw new Error('file must be a name in the stage folder');
  return join(opt.stage, rel);
}

const key = (k) => {
  if (typeof k !== 'string' || !/^[A-Za-z0-9@._/-]{1,200}$/.test(k)) throw new Error('bad key');
  return k;
};

const store = new PageStore(opt.workers ? { workers: Number(opt.workers) } : {});
const legacy = join(opt.data, 'store.bin');
await mkdir(opt.data, { recursive: true, mode: 0o700 });

let writing = Promise.resolve();
function checkpoint(why) {
  const run = writing.then(async () => {
    if (!store.dirty) return { skipped: true };
    const r = await store.checkpoint(opt.data);
    log(`checkpoint (${why}): ${r.states} states, ${MB(r.wrote)} written${r.compacted ? ', packs file compacted' : ''}, ${r.file} ${MB(r.size)}, in ${r.ms} ms`);
    return r;
  });
  writing = run.catch((e) => log(`checkpoint (${why}) failed: ${e.message}`));
  return run;
}
let soon = null;
const checkpointSoon = () => { soon ??= setTimeout(() => { soon = null; checkpoint('durable put'); }, 60_000); };

{
  const t = performance.now();
  const took = () => `${Math.round(performance.now() - t)} ms`;
  if (await store.loadCheckpoint(opt.data)) {
    const s = store.stats();
    log(`read the checkpoint: ${s.states} states (${MB(s.raw)} as files, ${MB(s.bytes)} in RAM) in ${took()}`);
  } else if (await store.load(legacy)) {
    await store.checkpoint(opt.data);
    await rm(legacy, { force: true });
    const s = store.stats();
    log(`read ${s.states} states from the last shutdown's store.bin and made them the first checkpoint in ${took()}`);
  }
}
setInterval(() => checkpoint('hourly'), Number(opt['checkpoint-minutes']) * 60_000).unref();

let stopping = false;
const ops = {
  async put({ key: k, file, durable = false }) {
    const path = inStage(file);
    try {
      const r = await store.put(key(k), path);
      if (durable) checkpointSoon();
      const s = store.stats();
      log(`put ${k}: ${MB(r.size)}, ${MB(r.fresh * 4096)} new -> ${MB(r.stored)} in ${r.ms} ms; store ${MB(s.bytes)} for ${s.states} states`);
      return r;
    } finally {
      await unlink(path).catch(() => {});
    }
  },
  async get({ key: k, file }) {
    const r = await store.get(key(k), inStage(file));
    log(`get ${k}: ${MB(r.size)} in ${r.ms} ms`);
    return r;
  },
  drop({ key: k }) { return { dropped: store.drop(key(k)) }; },
  copy({ from, to }) { store.copy(key(from), key(to)); return {}; },
  list() { return { states: store.list() }; },
  stats() { return store.stats(); },
  checkpoint() { return checkpoint('asked'); },
  async shutdown() {
    await stop();
    return {};
  },
};

async function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  clearTimeout(soon);
  await checkpoint('shutdown').catch(() => {});
  await store.close();
  setImmediate(() => process.exit(0));
}

const server = net.createServer((sock) => {
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (d) => {
    buf += d;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let req;
      try { req = JSON.parse(line); } catch { continue; }
      const op = Object.hasOwn(ops, req?.op) ? ops[req.op] : null;
      Promise.resolve()
        .then(() => {
          if (!op) throw new Error(`unknown op ${req?.op}`);
          if (stopping && req.op !== 'shutdown') throw new Error('shutting down');
          return op(req);
        })
        .then((r) => ({ id: req.id, ok: true, ...r }), (e) => ({ id: req.id, ok: false, error: e.message }))
        .then((a) => { if (!sock.destroyed) sock.write(`${JSON.stringify(a)}\n`); });
    }
  });
  sock.on('error', () => {});
});
await rm(opt.socket, { force: true });
server.listen(opt.socket, () => log(`listening, ${store.pool.size} workers`));
process.on('SIGTERM', () => { stop(); });
process.on('SIGINT', () => { stop(); });
