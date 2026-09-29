import { open, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { FILENAME } from './catalogue.js';

export class LocalFiles {
  #ok = new Map();
  #said = new Map();

  constructor(dir, { log = () => {} } = {}) {
    Object.assign(this, { dir, log });
  }

  async open(entry) {
    if (!this.dir || !FILENAME.test(entry.local ?? '')) return null;
    let fh;
    try {
      fh = await open(join(this.dir, entry.local), constants.O_RDONLY | constants.O_NOFOLLOW);
      const st = await fh.stat();
      if (!st.isFile()) throw new Error('not a file');
      if (st.size !== entry.size) throw new Error(`${st.size} bytes, the list says ${entry.size}`);
      const mark = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}:${entry.sha256}`;
      if (this.#ok.get(entry.local) !== mark) {
        const h = createHash('sha256');
        for await (const chunk of fh.createReadStream({ start: 0, autoClose: false })) h.update(chunk);
        if (h.digest('hex') !== entry.sha256) throw new Error('its sha256 differs from the list');
        this.#ok.set(entry.local, mark);
        this.#said.delete(entry.local);
      }
      return fh;
    } catch (e) {
      await fh?.close().catch(() => {});
      this.#ok.delete(entry.local);
      const why = e.code === 'ENOENT' ? 'missing' : e.code === 'ELOOP' ? 'a link, not served' : e.message;
      if (this.#said.get(entry.local) !== why) {
        this.#said.set(entry.local, why);
        this.log(`local file ${entry.local}: ${why}`);
      }
      return null;
    }
  }

  async check(entries) {
    let ok = 0;
    for (const e of entries.filter((x) => x.local)) {
      const fh = await this.open(e);
      if (fh) { ok++; await fh.close(); }
    }
    return ok;
  }

  async strays(entries) {
    const named = new Set(entries.filter((e) => e.local).map((e) => e.local));
    const names = await readdir(this.dir).catch(() => []);
    return names.filter((n) => !named.has(n) && n !== 'catalogue.json' && n !== 'systems.json' && !n.endsWith('.tmp'));
  }
}
