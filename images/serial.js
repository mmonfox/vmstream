import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

export const serialArgs = (path) => ['-chardev', `socket,id=ser0,path=${path},server=on,wait=off`, '-serial', 'chardev:ser0'];

export class SerialShell {
  #sock = null;
  #buf = '';
  #waiters = [];
  #n = 0;
  log = '';

  constructor(path) { this.path = path; }

  async connect(timeoutMs = 20_000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      try {
        this.#sock = await new Promise((resolve, reject) => {
          const s = net.connect(this.path, () => resolve(s));
          s.once('error', reject);
        });
        break;
      } catch (e) {
        if (Date.now() > end) throw new Error(`serial ${this.path}: ${e.message}`);
        await sleep(300);
      }
    }
    this.#sock.setEncoding('latin1');
    this.#sock.on('data', (d) => {
      this.#buf += d;
      this.log += d;
      if (this.log.length > 1 << 20) this.log = this.log.slice(-(1 << 19));
      for (const w of [...this.#waiters]) w();
    });
    this.#sock.on('error', () => {});
  }

  async expect(re, timeoutMs = 60_000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const m = re.exec(this.#buf);
      if (m) {
        const upTo = m.index + m[0].length;
        const out = this.#buf.slice(0, upTo);
        this.#buf = this.#buf.slice(upTo);
        return { out, m };
      }
      const left = end - Date.now();
      if (left <= 0) throw new Error(`serial: no ${re} after ${timeoutMs / 1000} s; last output: ${JSON.stringify(this.#buf.slice(-300))}`);
      await new Promise((resolve) => {
        const w = () => { clearTimeout(t); this.#waiters.splice(this.#waiters.indexOf(w), 1); resolve(); };
        const t = setTimeout(w, Math.min(left, 1000));
        this.#waiters.push(w);
      });
    }
  }

  write(text) { this.#sock.write(text, 'latin1'); }

  async ready(timeoutMs = 180_000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      this.write('\n');
      try {
        await this.expect(/# $/m, 3000);
        return;
      } catch {
        if (Date.now() > end) throw new Error(`serial: no shell prompt after ${timeoutMs / 1000} s`);
      }
    }
  }

  async run(cmd, { timeoutMs = 60_000, check = true } = {}) {
    const n = ++this.#n;
    const tag = `Q${process.pid}x${n}`;
    this.write(`echo ${tag}'<'; ${cmd}; echo ${tag}'>'$?\n`);
    await this.expect(new RegExp(`^${tag}<\\r?$`, 'm'), timeoutMs);
    const { out, m } = await this.expect(new RegExp(`${tag}>(\\d+)\\r?\\n`), timeoutMs);
    const text = out.slice(0, m.index).replace(/\r/g, '').replace(/^\n/, '');
    const code = Number(m[1]);
    if (check && code !== 0) throw new Error(`guest: "${cmd}" exited ${code}: ${text.slice(-500)}`);
    return { out: text, code };
  }

  close() { this.#sock?.destroy(); this.#sock = null; }
}
