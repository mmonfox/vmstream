import { writeFile } from 'node:fs/promises';

const SECTOR = 2048;

const bothU16 = (b, off, v) => { b.writeUInt16LE(v, off); b.writeUInt16BE(v, off + 2); };
const bothU32 = (b, off, v) => { b.writeUInt32LE(v, off); b.writeUInt32BE(v, off + 4); };

function primaryName(name, isDir) {
  const up = name.toUpperCase().replace(/[^A-Z0-9_.]/g, '_');
  if (isDir) return up.replace(/\./g, '_').slice(0, 31);
  const dot = up.lastIndexOf('.');
  const base = (dot < 0 ? up : up.slice(0, dot)).replace(/\./g, '_');
  const ext = dot < 0 ? '' : up.slice(dot + 1);
  return `${base.slice(0, 30 - ext.length)}.${ext}`.slice(0, 31) + ';1';
}

const jolietName = (name) => Buffer.from(name.slice(0, 64), 'utf16le').swap16();

function dateBytes(d) {
  return Buffer.from([d.getUTCFullYear() - 1900, d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), 0]);
}

function longDate(d) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const s = `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}00`;
  return Buffer.concat([Buffer.from(s, 'latin1'), Buffer.from([0])]);
}

function record(id, lba, size, isDir, date) {
  const len = 33 + id.length + (id.length % 2 === 0 ? 1 : 0);
  const r = Buffer.alloc(len);
  r[0] = len;
  bothU32(r, 2, lba);
  bothU32(r, 10, size);
  dateBytes(date).copy(r, 18);
  r[25] = isDir ? 2 : 0;
  bothU16(r, 28, 1);
  r[32] = id.length;
  id.copy(r, 33);
  return r;
}

function packRecords(recs) {
  const sectors = [];
  let cur = [];
  let used = 0;
  for (const r of recs) {
    if (used + r.length > SECTOR) { sectors.push(Buffer.concat(cur, SECTOR)); cur = []; used = 0; }
    cur.push(r); used += r.length;
  }
  sectors.push(Buffer.concat([...cur, Buffer.alloc(SECTOR - used)]));
  return sectors;
}

export function buildIso(files, { volume = 'CDROM', date = new Date('2026-01-01T00:00:00Z') } = {}) {
  const root = { name: '', dirs: new Map(), files: [], parent: null };
  for (const [path, content] of Object.entries(files)) {
    const parts = path.split('/').filter(Boolean);
    let d = root;
    for (const part of parts.slice(0, -1)) {
      if (!d.dirs.has(part.toLowerCase())) d.dirs.set(part.toLowerCase(), { name: part, dirs: new Map(), files: [], parent: d });
      d = d.dirs.get(part.toLowerCase());
    }
    d.files.push({ name: parts.at(-1), data: Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8') });
  }
  const dirs = [];
  for (let q = [root]; q.length;) {
    const d = q.shift();
    d.number = dirs.length + 1;
    dirs.push(d);
    const kids = [...d.dirs.values()].sort((a, b) => (a.name.toUpperCase() < b.name.toUpperCase() ? -1 : 1));
    d.kids = kids;
    q.push(...kids);
  }

  let lba = 16 + 3;
  const pt = { pl: lba++, pm: lba++, jl: lba++, jm: lba++ };
  const measure = (d, joliet) => {
    const name = (n, isDir) => (joliet ? jolietName(n) : Buffer.from(primaryName(n, isDir), 'latin1'));
    const recs = [record(Buffer.from([0]), 0, 0, true, date), record(Buffer.from([1]), 0, 0, true, date)];
    for (const k of d.kids) recs.push(record(name(k.name, true), 0, 0, true, date));
    for (const f of d.files) recs.push(record(name(f.name, false), 0, 0, false, date));
    return packRecords(recs).length;
  };
  for (const d of dirs) { d.p = { lba, sectors: measure(d, false) }; lba += d.p.sectors; }
  for (const d of dirs) { d.j = { lba, sectors: measure(d, true) }; lba += d.j.sectors; }
  for (const d of dirs) for (const f of d.files) { f.lba = lba; lba += Math.max(1, Math.ceil(f.data.length / SECTOR)); }
  const total = lba;

  const img = Buffer.alloc(total * SECTOR);
  const at = (n) => n * SECTOR;

  const writeDir = (d, joliet) => {
    const own = joliet ? d.j : d.p;
    const parent = d.parent ? (joliet ? d.parent.j : d.parent.p) : own;
    const name = (n, isDir) => (joliet ? jolietName(n) : Buffer.from(primaryName(n, isDir), 'latin1'));
    const recs = [record(Buffer.from([0]), own.lba, own.sectors * SECTOR, true, date),
      record(Buffer.from([1]), parent.lba, parent.sectors * SECTOR, true, date)];
    for (const k of d.kids) { const e = joliet ? k.j : k.p; recs.push(record(name(k.name, true), e.lba, e.sectors * SECTOR, true, date)); }
    const sorted = [...d.files].sort((a, b) => (a.name.toUpperCase() < b.name.toUpperCase() ? -1 : 1));
    for (const f of sorted) recs.push(record(name(f.name, false), f.lba, f.data.length, false, date));
    packRecords(recs).forEach((s, i) => s.copy(img, at(own.lba + i)));
  };
  for (const d of dirs) { writeDir(d, false); writeDir(d, true); }
  for (const d of dirs) for (const f of d.files) f.data.copy(img, at(f.lba));

  const pathTable = (joliet, bigEndian) => {
    const parts = [];
    for (const d of dirs) {
      const id = d === root ? Buffer.from([0]) : joliet ? jolietName(d.name) : Buffer.from(primaryName(d.name, true), 'latin1');
      const e = Buffer.alloc(8 + id.length + (id.length % 2));
      e[0] = id.length;
      const ext = (joliet ? d.j : d.p).lba;
      const parentNo = d.parent ? d.parent.number : 1;
      if (bigEndian) { e.writeUInt32BE(ext, 2); e.writeUInt16BE(parentNo, 6); } else { e.writeUInt32LE(ext, 2); e.writeUInt16LE(parentNo, 6); }
      id.copy(e, 8);
      parts.push(e);
    }
    return Buffer.concat(parts);
  };
  const tables = { pl: pathTable(false, false), pm: pathTable(false, true), jl: pathTable(true, false), jm: pathTable(true, true) };
  for (const [k, t] of Object.entries(tables)) {
    if (t.length > SECTOR) throw new Error('too many folders for this writer');
    t.copy(img, at(pt[k]));
  }

  const descriptor = (joliet) => {
    const v = Buffer.alloc(SECTOR, 0);
    v[0] = joliet ? 2 : 1;
    v.write('CD001', 1, 'latin1');
    v[6] = 1;
    const text = (off, len, s) => {
      if (joliet) { const b = Buffer.from(s.padEnd(len / 2, ' ').slice(0, len / 2), 'utf16le').swap16(); b.copy(v, off); } else v.write(s.padEnd(len, ' ').slice(0, len), off, 'latin1');
    };
    text(8, 32, '');
    text(40, 32, volume);
    bothU32(v, 80, total);
    if (joliet) v.write('%/E', 88, 'latin1');
    bothU16(v, 120, 1);
    bothU16(v, 124, 1);
    bothU16(v, 128, SECTOR);
    bothU32(v, 132, (joliet ? tables.jl : tables.pl).length);
    v.writeUInt32LE(joliet ? pt.jl : pt.pl, 140);
    v.writeUInt32BE(joliet ? pt.jm : pt.pm, 148);
    const r = joliet ? root.j : root.p;
    record(Buffer.from([0]), r.lba, r.sectors * SECTOR, true, date).copy(v, 156);
    for (const [off, len] of [[190, 128], [318, 128], [446, 128], [574, 128], [702, 37], [739, 37], [776, 37]]) text(off, len, off === 574 ? 'VMSTREAM' : '');
    longDate(date).copy(v, 813);
    longDate(date).copy(v, 830);
    Buffer.concat([Buffer.from('0000000000000000', 'latin1'), Buffer.from([0])]).copy(v, 847);
    longDate(date).copy(v, 864);
    v[881] = 1;
    return v;
  };
  descriptor(false).copy(img, at(16));
  descriptor(true).copy(img, at(17));
  const term = Buffer.alloc(SECTOR);
  term[0] = 255; term.write('CD001', 1, 'latin1'); term[6] = 1;
  term.copy(img, at(18));
  return img;
}

export async function writeIso(path, files, opts) {
  const img = buildIso(files, opts);
  await writeFile(path, img);
  return img.length;
}
