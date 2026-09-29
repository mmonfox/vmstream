import { readSync } from 'node:fs';

export const PAGE = 4096;
const HEADER = 28;
const ALIGN = 0x100000;
const SCAN = 1 << 20;

const roundUp = (x, a) => Math.ceil(x / a) * a;
const be64 = (b, o) => Number(b.readBigUInt64BE(o));

function readAt(fd, pos, len) {
  const b = Buffer.alloc(len);
  const n = readSync(fd, b, 0, len, pos);
  return b.subarray(0, n);
}

function headerAt(b, base, at) {
  const o = at - base;
  if (o < 9 || o + HEADER > b.length) return null;
  if (b.readUInt32BE(o) !== 1 || be64(b, o + 4) !== PAGE) return null;
  const bitmapOffset = be64(b, o + 12);
  const pagesOffset = be64(b, o + 20);
  const used = be64(b, o - 8);
  if (bitmapOffset !== at + HEADER || used <= 0 || used % PAGE) return null;
  const bitmapBytes = Math.ceil(used / PAGE / 64) * 8;
  if (pagesOffset !== roundUp(bitmapOffset + bitmapBytes, ALIGN)) return null;
  return { used, bitmapOffset, bitmapBytes, pagesOffset };
}

export function ramBlocks(fd, size) {
  const head = readAt(fd, 0, Math.min(SCAN, size));
  if (head.readUInt32BE(0) !== 0x5145564d) throw new Error('not a QEMU state file');
  let first = null;
  for (let at = 9; at + HEADER <= head.length && !first; at++) {
    if (head[at] === 0 && head[at + 1] === 0 && head[at + 2] === 0 && head[at + 3] === 1) first = headerAt(head, 0, at) && at;
  }
  if (!first) throw new Error('no mapped-ram block found');
  const blocks = [];
  let at = first;
  let b = head;
  let base = 0;
  for (;;) {
    const h = headerAt(b, base, at);
    if (!h) break;
    let id = null;
    for (let len = 1; len < 256 && at - 8 - len - 1 >= base; len++) {
      if (b[at - 8 - len - 1 - base] === len) { id = b.toString('latin1', at - 8 - len - base, at - 8 - base); break; }
    }
    const bitmap = readAt(fd, h.bitmapOffset, h.bitmapBytes);
    if (bitmap.length !== h.bitmapBytes) throw new Error('state file cut short');
    blocks.push({ id, ...h, bitmap });
    const next = h.pagesOffset + h.used;
    if (next >= size) break;
    b = readAt(fd, next, 1 + 255 + 8 + HEADER);
    base = next;
    at = next + 1 + b[0] + 8;
  }
  if (!blocks.length) throw new Error('no mapped-ram block found');
  return blocks;
}

export function holes(blocks, size) {
  const n = Math.ceil(size / PAGE);
  const out = new Uint8Array(n);
  for (const blk of blocks) {
    const first = blk.pagesOffset / PAGE;
    const pages = blk.used / PAGE;
    for (let i = 0; i < pages && first + i < n; i++) if (!(blk.bitmap[i >> 3] & (1 << (i & 7)))) out[first + i] = 1;
  }
  return out;
}
