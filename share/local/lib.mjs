import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile, open } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { crc32, deflateRawSync, inflateRawSync, constants as Z } from 'node:zlib';
import { upstream } from '../fetcher.js';

export const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const DATA = process.env.VMSTREAM_DATA || join(REPO, 'data');
export const BUILD = join(DATA, 'apps-build');
export const LOCAL = join(DATA, 'apps-local');

export const sha256 = (b) => createHash('sha256').update(b).digest('hex');

export function needTools(tools, packages) {
  const missing = tools.filter((t) => spawnSync('sh', ['-c', `command -v ${t}`], { stdio: 'ignore' }).status !== 0);
  if (!missing.length) return;
  if (process.env.VMSTREAM_LOCAL_NIX) throw new Error(`${missing.join(', ')} still missing inside nix-shell`);
  const q = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
  const cmd = [process.execPath, ...process.argv.slice(1)].map(q).join(' ');
  const r = spawnSync('nix-shell', ['-p', ...packages, '--run', cmd], { stdio: 'inherit', env: { ...process.env, VMSTREAM_LOCAL_NIX: '1' } });
  process.exit(r.status ?? 1);
}

export const run = (cmd, args) => execFileSync(cmd, args, { maxBuffer: 1 << 30 });

export async function input({ name, url, sha256: want, size }) {
  const path = join(BUILD, name);
  let buf = await readFile(path).catch(() => null);
  if (!buf) {
    await mkdir(BUILD, { recursive: true, mode: 0o700 });
    console.error(`local: downloading ${url}`);
    const res = await upstream({ url });
    const chunks = [];
    for await (const c of Readable.fromWeb(res.body)) chunks.push(c);
    buf = Buffer.concat(chunks);
    if (sha256(buf) === want && (size === undefined || buf.length === size)) {
      await writeFile(`${path}.part`, buf, { mode: 0o600 });
      await rename(`${path}.part`, path);
    }
  }
  const got = sha256(buf);
  if (got !== want || (size !== undefined && buf.length !== size)) {
    throw new Error(`${name}: sha256 ${got}, ${buf.length} bytes; pinned ${want}${size !== undefined ? `, ${size} bytes` : ''}`);
  }
  return buf;
}

export async function hostFile({ path, sha256: want, size }) {
  const st = await stat(path);
  if (st.size !== size) throw new Error(`${path}: ${st.size} bytes, pinned ${size}`);
  const h = createHash('sha256');
  const fh = await open(path);
  try {
    for await (const c of fh.createReadStream()) h.update(c);
  } finally {
    await fh.close().catch(() => {});
  }
  const got = h.digest('hex');
  if (got !== want) throw new Error(`${path}: sha256 ${got}, pinned ${want}`);
  return path;
}

export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === 0xffffffff) throw new Error('zip64 is not supported');
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory');
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nlen);
    p += 46 + nlen + xlen + clen;
    if (flags & 1) throw new Error(`${name}: encrypted`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    const data = method === 0 ? raw : method === 8 ? inflateRawSync(raw) : null;
    if (!data) throw new Error(`${name}: compression method ${method}`);
    if (data.length !== usize || crc32(data) !== crc) throw new Error(`${name}: bad size or CRC`);
    out.push({ name, dir: name.endsWith('/'), data });
  }
  return out;
}

const DOS_DATE = ((2026 - 1980) << 9) | (8 << 5) | 20;
const DOS_TIME = 0;

export function writeZip(files) {
  const names = new Set();
  for (const path of Object.keys(files)) {
    if (!/^[^/\\][^\\]*$/.test(path) || path.endsWith('/') || path.split('/').includes('..')) throw new Error(`bad path ${path}`);
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) names.add(`${parts.slice(0, i).join('/')}/`);
    names.add(path);
  }
  const lower = new Set();
  for (const n of names) {
    if (lower.has(n.toLowerCase())) throw new Error(`${n} repeats, ignoring case (Windows would merge them)`);
    lower.add(n.toLowerCase());
  }
  const sorted = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sorted.length >= 0xffff) throw new Error('too many entries for a zip without zip64');
  const chunks = [], central = [];
  let offset = 0;
  for (const name of sorted) {
    const dir = name.endsWith('/');
    const data = dir ? Buffer.alloc(0) : files[name];
    const deflated = dir ? null : deflateRawSync(data, { level: 9, memLevel: 9, strategy: Z.Z_DEFAULT_STRATEGY });
    const store = dir || deflated.length >= data.length;
    const body = store ? data : deflated;
    const nameBuf = Buffer.from(name, 'utf8');
    const flags = /^[\x20-\x7e]*$/.test(name) ? 0 : 0x800;
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(flags, 6);
    head.writeUInt16LE(store ? 0 : 8, 8);
    head.writeUInt16LE(DOS_TIME, 10);
    head.writeUInt16LE(DOS_DATE, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    head.writeUInt16LE(0, 28);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    head.copy(cd, 8, 6, 30);
    cd.writeUInt32LE(dir ? 0x10 : 0x20, 38);
    cd.writeUInt32LE(offset, 42);
    chunks.push(head, nameBuf, body);
    central.push(cd, nameBuf);
    offset += head.length + nameBuf.length + body.length;
    if (offset >= 0xffffffff) throw new Error('over 4 GiB: zip64 is not supported');
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cdBuf, end]);
}

export const crlf = (text) => Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf8');

export async function output(name, buf) {
  await mkdir(LOCAL, { recursive: true, mode: 0o755 });
  const path = join(LOCAL, name);
  const part = `${path}.part`;
  await rm(part, { force: true });
  await writeFile(part, buf, { mode: 0o444 });
  await rename(part, path);
  const hash = sha256(buf);
  let pinned = null;
  try {
    const mod = await import(`${pathToFileURL(join(REPO, 'config', 'catalogue.js')).href}?t=${Date.now()}`);
    pinned = (mod.local ?? []).find((e) => e.local === name) ?? null;
  } catch (e) {
    console.error(`local: config/catalogue.js didn't load: ${e.message}`);
  }
  const same = pinned && pinned.sha256 === hash && pinned.size === buf.length;
  console.log(`${path}\n  local: '${name}', sha256: '${hash}', size: ${buf.length},`);
  console.log(`  ${same ? 'matches config/catalogue.js' : pinned ? 'DIFFERS from config/catalogue.js' : 'not in config/catalogue.js yet'} (node ${process.version}, zlib ${process.versions.zlib})`);
  return { path, sha256: hash, size: buf.length, same };
}
