import { open } from 'node:fs/promises';

const SECTOR = 2048;

export class Iso {
  static async open(path) {
    const iso = new Iso();
    iso.fh = await open(path, 'r');
    const pvd = await iso.read(16 * SECTOR, SECTOR);
    if (pvd[0] !== 1 || pvd.toString('latin1', 1, 6) !== 'CD001') throw new Error(`${path}: not an ISO 9660 image`);
    iso.root = Iso.#record(pvd, 156);
    return iso;
  }

  async read(pos, len) {
    const buf = Buffer.alloc(len);
    const { bytesRead } = await this.fh.read(buf, 0, len, pos);
    return buf.subarray(0, bytesRead);
  }

  static #record(buf, off) {
    const len = buf[off];
    const nameLen = buf[off + 32];
    let name = buf.toString('latin1', off + 33, off + 33 + nameLen);
    if (nameLen === 1 && (buf[off + 33] === 0 || buf[off + 33] === 1)) name = buf[off + 33] === 0 ? '.' : '..';
    const clean = name === '.' || name === '..' ? name : name.replace(/;1$/, '').replace(/\.$/, '');
    return { len, lba: buf.readUInt32LE(off + 2), size: buf.readUInt32LE(off + 10), dir: Boolean(buf[off + 25] & 2), name: clean };
  }

  async list(dir = this.root) {
    const buf = await this.read(dir.lba * SECTOR, dir.size);
    const out = [];
    for (let off = 0; off < buf.length;) {
      if (buf[off] === 0) { off = (Math.floor(off / SECTOR) + 1) * SECTOR; continue; }
      const r = Iso.#record(buf, off);
      if (r.name !== '.' && r.name !== '..') out.push(r);
      off += r.len;
    }
    return out;
  }

  async find(path) {
    let cur = this.root;
    for (const part of path.split('/').filter(Boolean)) {
      const hit = (await this.list(cur)).find((r) => r.name.toLowerCase() === part.toLowerCase());
      if (!hit) return null;
      cur = hit;
    }
    return cur;
  }

  async file(path) {
    const r = await this.find(path);
    if (!r || r.dir) throw new Error(`no file ${path} in the ISO`);
    return this.read(r.lba * SECTOR, r.size);
  }

  close() { return this.fh.close(); }
}
