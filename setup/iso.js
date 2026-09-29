import { open } from 'node:fs/promises';

const SECTOR = 2048;

export class Image {
  static async open(path) {
    const fh = await open(path, 'r');
    const { size } = await fh.stat();
    return new Image(fh, size);
  }

  constructor(fh, size) { Object.assign(this, { fh, size }); }
  close() { return this.fh.close(); }

  async read(pos, len) {
    if (pos < 0 || pos >= this.size) return Buffer.alloc(0);
    const buf = Buffer.alloc(Math.min(len, this.size - pos));
    const { bytesRead } = await this.fh.read(buf, 0, buf.length, pos);
    return buf.subarray(0, bytesRead);
  }

  sector(n, count = 1) { return this.read(n * SECTOR, count * SECTOR); }
}

export async function iso9660(img) {
  let primary = null, joliet = null;
  for (let n = 16; n < 32; n++) {
    const d = await img.sector(n);
    if (d.length < SECTOR || d.toString('latin1', 1, 6) !== 'CD001') break;
    const type = d[0];
    if (type === 255) break;
    const root = { lba: d.readUInt32LE(156 + 2), size: d.readUInt32LE(156 + 10) };
    if (type === 1) primary = { label: d.toString('latin1', 40, 72).trim(), root, joliet: false };
    if (type === 2 && d[88] === 0x25 && d[89] === 0x2f && [0x40, 0x43, 0x45].includes(d[90])) joliet = { label: ucs2(d.subarray(40, 72)).trim(), root, joliet: true };
  }
  if (!primary) return null;
  return { label: primary.label, root: (joliet ?? primary).root, joliet: Boolean(joliet) };
}

const ucs2 = (b) => { let s = ''; for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode(b.readUInt16BE(i)); return s; };

async function isoDir(img, vol, { lba, size }) {
  const out = [];
  const data = await img.read(lba * SECTOR, Math.min(size, 4 * 1048576));
  for (let off = 0; off < data.length;) {
    const len = data[off];
    if (!len) { off = (Math.floor(off / SECTOR) + 1) * SECTOR; continue; }
    const nlen = data[off + 32];
    const raw = data.subarray(off + 33, off + 33 + nlen);
    if (!(nlen === 1 && raw[0] <= 1)) {
      let name = vol.joliet ? ucs2(raw) : raw.toString('latin1');
      name = name.replace(/;\d+$/, '').replace(/\.$/, '');
      out.push({ name, dir: Boolean(data[off + 25] & 2), lba: data.readUInt32LE(off + 2), size: data.readUInt32LE(off + 10) });
    }
    off += len;
  }
  return out;
}

export async function udf(img) {
  const avdp = await img.sector(256);
  if (avdp.length < 24 || avdp.readUInt16LE(0) !== 2) return null;
  const vdsLen = avdp.readUInt32LE(16), vdsAt = avdp.readUInt32LE(20);
  let partStart = null, fsd = null, label = '';
  for (let i = 0; i < Math.min(vdsLen / SECTOR, 64); i++) {
    const d = await img.sector(vdsAt + i);
    const tag = d.readUInt16LE(0);
    if (tag === 5) partStart = d.readUInt32LE(188);
    if (tag === 6) {
      fsd = d.readUInt32LE(248 + 4);
      label = dstring(d.subarray(84, 84 + 128));
    }
    if (tag === 8) break;
  }
  if (partStart === null || fsd === null) return null;
  const f = await img.sector(partStart + fsd);
  if (f.readUInt16LE(0) !== 256) return null;
  const root = await udfEntry(img, partStart, f.readUInt32LE(400 + 4));
  return root && { label, partStart, root };
}

function dstring(b) {
  const n = b[b.length - 1];
  if (!n) return '';
  return udfName(b.subarray(0, n));
}
function udfName(b) {
  if (!b.length) return '';
  if (b[0] === 16) return ucs2(b.subarray(1));
  return b.subarray(1).toString('latin1');
}

async function udfEntry(img, partStart, lbn) {
  const d = await img.sector(partStart + lbn);
  const tag = d.readUInt16LE(0);
  if (tag !== 261 && tag !== 266) return null;
  const ext = tag === 266;
  const size = Number(d.readBigUInt64LE(56));
  const lEa = d.readUInt32LE(ext ? 208 : 168), lAd = d.readUInt32LE(ext ? 212 : 172);
  const adAt = (ext ? 216 : 176) + lEa;
  const adType = d.readUInt16LE(16 + 18) & 7;
  if (adType === 3) return { size, embedded: d.subarray(adAt, adAt + lAd) };
  const extents = [];
  const step = adType === 1 ? 16 : 8;
  for (let o = adAt; o + step <= adAt + lAd && o + step <= d.length; o += step) {
    const len = d.readUInt32LE(o) & 0x3fffffff;
    if (!len) break;
    extents.push({ pos: (partStart + d.readUInt32LE(o + 4)) * SECTOR, len });
  }
  return { size, extents };
}

async function udfData(img, entry, cap) {
  if (entry.embedded) return entry.embedded.subarray(0, cap);
  const parts = [];
  let got = 0;
  for (const e of entry.extents) {
    if (got >= cap) break;
    const b = await img.read(e.pos, Math.min(e.len, cap - got));
    parts.push(b);
    got += b.length;
  }
  return Buffer.concat(parts).subarray(0, Math.min(entry.size, cap));
}

async function udfDir(img, vol, entry) {
  const data = await udfData(img, entry, 4 * 1048576);
  const out = [];
  for (let off = 0; off + 38 <= data.length;) {
    if (data.readUInt16LE(off) !== 257) break;
    const chars = data[off + 18], lFi = data[off + 19], lIu = data.readUInt16LE(off + 36);
    const lbn = data.readUInt32LE(off + 20 + 4);
    const name = udfName(data.subarray(off + 38 + lIu, off + 38 + lIu + lFi));
    if (!(chars & 8) && !(chars & 4)) out.push({ name, dir: Boolean(chars & 2), lbn });
    off += (38 + lIu + lFi + 3) & ~3;
  }
  return out;
}

export async function files(img) {
  const u = await udf(img).catch(() => null);
  if (u) {
    const find = async (path) => {
      let e = u.root;
      for (const part of path.split('/').filter(Boolean)) {
        const hit = (await udfDir(img, u, e)).find((x) => x.name.toLowerCase() === part.toLowerCase());
        if (!hit) return null;
        e = await udfEntry(img, u.partStart, hit.lbn);
        if (!e) return null;
        e.dir = hit.dir;
      }
      return e;
    };
    return {
      label: u.label, kind: 'udf',
      list: async (path = '/') => { const e = await find(path); return e ? (await udfDir(img, u, e)).map((x) => ({ name: x.name, dir: x.dir })) : []; },
      read: async (path, cap = 1048576) => { const e = await find(path); return e && !e.dir ? udfData(img, e, cap) : null; },
      has: async (path) => Boolean(await find(path)),
      readAt: async (path, pos, len) => {
        const e = await find(path);
        if (!e || e.dir) return null;
        if (e.embedded) return e.embedded.subarray(pos, pos + len);
        const parts = [];
        let skip = pos, want = Math.min(len, Math.max(0, e.size - pos));
        for (const x of e.extents) {
          if (want <= 0) break;
          if (skip >= x.len) { skip -= x.len; continue; }
          const b = await img.read(x.pos + skip, Math.min(x.len - skip, want));
          parts.push(b);
          want -= b.length;
          skip = 0;
        }
        return Buffer.concat(parts);
      },
    };
  }
  const v = await iso9660(img);
  if (!v) return null;
  const find = async (path) => {
    let e = { dir: true, ...v.root };
    for (const part of path.split('/').filter(Boolean)) {
      if (!e.dir) return null;
      const hit = (await isoDir(img, v, e)).find((x) => x.name.toLowerCase() === part.toLowerCase());
      if (!hit) return null;
      e = hit;
    }
    return e;
  };
  return {
    label: v.label, kind: 'iso9660',
    list: async (path = '/') => { const e = await find(path); return e?.dir ? (await isoDir(img, v, e)).map((x) => ({ name: x.name, dir: x.dir })) : []; },
    read: async (path, cap = 1048576) => { const e = await find(path); return e && !e.dir ? img.read(e.lba * SECTOR, Math.min(e.size, cap)) : null; },
    has: async (path) => Boolean(await find(path)),
    readAt: async (path, pos, len) => { const e = await find(path); return e && !e.dir ? img.read(e.lba * SECTOR + pos, Math.min(len, Math.max(0, e.size - pos))) : null; },
  };
}

export async function partitions(img) {
  const mbr = await img.read(0, 512);
  if (mbr.length < 512 || mbr.readUInt16LE(510) !== 0xaa55) return [];
  const gpt = await img.read(512, 512);
  if (gpt.toString('latin1', 0, 8) === 'EFI PART') {
    const at = Number(gpt.readBigUInt64LE(72)) * 512, n = gpt.readUInt32LE(80), size = gpt.readUInt32LE(84);
    const table = await img.read(at, Math.min(n, 256) * size);
    const out = [];
    for (let i = 0; i + size <= table.length; i += size) {
      const e = table.subarray(i, i + size);
      if (e.subarray(0, 16).every((b) => b === 0)) continue;
      const first = Number(e.readBigUInt64LE(32)), last = Number(e.readBigUInt64LE(40));
      out.push({ type: 'gpt', name: e.subarray(56, 128).toString('utf16le').replace(/\0.*$/, ''), start: first * 512, size: (last - first + 1) * 512 });
    }
    return out;
  }
  const out = [];
  for (let i = 0; i < 4; i++) {
    const e = mbr.subarray(446 + i * 16, 462 + i * 16);
    if (!e[4]) continue;
    out.push({ type: `mbr:${e[4].toString(16)}`, name: '', start: e.readUInt32LE(8) * 512, size: e.readUInt32LE(12) * 512 });
  }
  return out;
}
