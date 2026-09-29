import { parentPort } from 'node:worker_threads';
import { openSync, closeSync, readSync, writeSync } from 'node:fs';
import { hash } from 'node:crypto';
import zlib from 'node:zlib';

const PAGE = 4096;
const CHUNK = 256;
const ZERO = Buffer.alloc(PAGE);

function hashRange({ path, from, to, holes }) {
  const n = to - from;
  const flags = new Uint8Array(n);
  const digests = new Uint8Array(n * 16);
  const buf = Buffer.alloc(CHUNK * PAGE);
  const fd = openSync(path, 'r');
  try {
    for (let b = from; b < to; b += CHUNK) {
      const count = Math.min(CHUNK, to - b);
      const got = readSync(fd, buf, 0, count * PAGE, b * PAGE);
      if (got < count * PAGE) buf.fill(0, got, count * PAGE);
      for (let k = 0; k < count; k++) {
        const i = b - from + k;
        const page = buf.subarray(k * PAGE, (k + 1) * PAGE);
        if (holes[b + k] || page.equals(ZERO)) { flags[i] = 1; continue; }
        digests.set(hash('sha256', page, 'buffer').subarray(0, 16), i * 16);
      }
    }
  } finally {
    closeSync(fd);
  }
  return { flags, digests };
}

function runs(blocks, slots) {
  const out = [];
  for (let i = 0; i < blocks.length; i++) {
    const last = out.at(-1);
    if (last && blocks[i] === last[0] + last[2] && slots[i] === last[1] + last[2]) last[2]++;
    else out.push([blocks[i], slots[i], 1]);
  }
  return out;
}

let scratch = Buffer.alloc(0);

function pack({ path, packs, level }) {
  const fd = openSync(path, 'r');
  try {
    return packs.map((blocks) => {
      if (scratch.length < blocks.length * PAGE) scratch = Buffer.alloc(blocks.length * PAGE);
      const raw = scratch.subarray(0, blocks.length * PAGE);
      for (const [block, slot, count] of runs(blocks, blocks.map((_, i) => i))) {
        const got = readSync(fd, raw, slot * PAGE, count * PAGE, block * PAGE);
        if (got < count * PAGE) raw.fill(0, slot * PAGE + got, (slot + count) * PAGE);
      }
      const z = zlib.zstdCompressSync(raw, { chunkSize: raw.length, params: { [zlib.constants.ZSTD_c_compressionLevel]: level } });
      const sab = new SharedArrayBuffer(z.length);
      Buffer.from(sab).set(z);
      return sab;
    });
  } finally {
    closeSync(fd);
  }
}


function build({ path, from, packOf, slotOf, packs }) {
  const sabs = new Map(packs.map(([pid, sab, pages]) => [pid, { sab, pages }]));
  const n = packOf.length;
  const byPack = new Map();
  for (let k = 0; k < n; k++) {
    const p = packOf[k];
    if (!p) continue;
    let list = byPack.get(p - 1);
    if (!list) byPack.set(p - 1, (list = []));
    list.push(k);
  }
  const buf = Buffer.allocUnsafe(n * PAGE);
  for (const [pid, list] of byPack) {
    const { sab, pages } = sabs.get(pid);
    const raw = zlib.zstdDecompressSync(Buffer.from(sab), { chunkSize: pages * PAGE });
    if (raw.length !== pages * PAGE) throw new Error(`pack is ${raw.length} bytes, expected ${pages * PAGE}`);
    for (const k of list) raw.copy(buf, k * PAGE, slotOf[k] * PAGE, (slotOf[k] + 1) * PAGE);
  }
  const fd = openSync(path, 'r+');
  try {
    for (let k = 0; k < n;) {
      if (!packOf[k]) { k++; continue; }
      let end = k + 1;
      while (end < n && packOf[end]) end++;
      writeSync(fd, buf, k * PAGE, (end - k) * PAGE, (from + k) * PAGE);
      k = end;
    }
  } finally {
    closeSync(fd);
  }
  return byPack.size;
}

const OPS = { hash: hashRange, pack, build };

parentPort.on('message', ({ id, op, args }) => {
  try {
    const result = OPS[op](args);
    const transfer = op === 'hash' ? [result.flags.buffer, result.digests.buffer] : [];
    parentPort.postMessage({ id, result }, transfer);
  } catch (e) {
    parentPort.postMessage({ id, error: e.message });
  }
});
