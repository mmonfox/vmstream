import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { rm, rename, stat, statfs, readdir, writeFile, readFile, open, mkdir, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';

const run = promisify(execFile);

export class Disk {
  constructor({ qemuImg = 'qemu-img', cp = 'cp' } = {}) {
    Object.assign(this, { qemuImg, cp });
  }

  async #img(...args) {
    try {
      await run(this.qemuImg, args);
    } catch (e) {
      throw new Error(`qemu-img ${args[0]} failed: ${(e.stderr || e.message).trim().split('\n')[0]}`);
    }
  }

  create(path, size) { return this.#img('create', '-q', '-f', 'qcow2', path, size); }

  overlay(path, backing) { return this.#img('create', '-q', '-f', 'qcow2', '-b', backing, '-F', 'qcow2', path); }

  rebase(path, backing) { return this.#img('rebase', '-u', '-f', 'qcow2', '-F', 'qcow2', '-b', backing, path); }

  async backing(path) {
    try {
      const { stdout } = await run(this.qemuImg, ['info', '-U', '--output=json', path]);
      return JSON.parse(stdout)['backing-filename'] ?? null;
    } catch (e) {
      throw new Error(`qemu-img info failed: ${(e.stderr || e.message).trim().split('\n')[0]}`);
    }
  }

  commit(path) { return this.#img('commit', '-q', '-f', 'qcow2', path); }

  async clone(src, dst) {
    const part = `${dst}.part`;
    await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
    try {
      await run(this.cp, ['--reflink=always', src, part]);
    } catch (e) {
      await rm(part, { force: true });
      throw new Error(`reflink copy failed: ${(e.stderr || e.message).trim().split('\n')[0]}`);
    }
    await rename(part, dst);
  }

  async probeReflink(dir) {
    const a = join(dir, '.reflink-probe');
    await writeFile(a, 'vmstream');
    try {
      await this.clone(a, `${a}2`);
    } finally {
      await this.remove(a, `${a}2`);
    }
  }

  async copyOut(src, dst) {
    const part = `${dst}.part`;
    await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
    try {
      await copyFile(src, part);
    } catch (e) {
      await rm(part, { force: true });
      throw e;
    }
    await rename(part, dst);
  }

  async move(src, dst) {
    await rename(src, dst);
  }

  async remove(...paths) {
    for (const p of paths) if (p) await rm(p, { force: true });
  }

  async exists(path) {
    return stat(path).then(() => true, () => false);
  }

  async size(path) {
    return stat(path).then((s) => s.blocks * 512, () => 0);
  }

  async free(dir) {
    const s = await statfs(dir);
    return s.bavail * s.bsize;
  }

  async list(dir) {
    return readdir(dir).catch(() => []);
  }

  async writeJson(path, value) {
    await writeFile(`${path}.part`, `${JSON.stringify(value)}\n`);
    await rename(`${path}.part`, path);
  }

  async readJson(path) {
    try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
  }

  async read(path) {
    return readFile(path).catch(() => null);
  }

  async identity(path, slices = 64, len = 65536) {
    let fh;
    try { fh = await open(path, 'r'); } catch { return null; }
    try {
      const { size } = await fh.stat();
      const h = createHash('sha256');
      const buf = Buffer.alloc(len);
      const n = size <= len ? 1 : slices;
      for (let i = 0; i < n; i++) {
        const pos = n === 1 ? 0 : Math.floor(((size - len) * i) / (n - 1));
        const { bytesRead } = await fh.read(buf, 0, len, pos);
        h.update(buf.subarray(0, bytesRead));
      }
      return `${size}:${h.digest('hex').slice(0, 32)}`;
    } finally {
      await fh.close();
    }
  }
}
