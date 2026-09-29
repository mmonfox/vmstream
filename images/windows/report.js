import net from 'node:net';
import { rm } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

export class ReportServer extends EventEmitter {
  constructor(socketPath) {
    super();
    this.socketPath = socketPath;
    this.facts = {};
    this.done = false;
    this.connections = 0;
    this.lines = [];
    this.closed = false;
  }

  async listen() {
    await rm(this.socketPath, { force: true });
    this.server = net.createServer((c) => this.#ftpSession(c));
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.socketPath, resolve); });
  }

  #line(raw) {
    const line = raw.replace(/[\r\0]/g, '').trim();
    if (!line || line.length > 4096) return null;
    this.lines.push(line);
    const [cmd, ...rest] = line.split(' ');
    const arg = rest.join(' ');
    switch (cmd.toUpperCase()) {
      case 'USER': this.#fact('user', arg); return '331 Any password.';
      case 'PASS': return '230 Logged in.';
      case 'XREP': {
        if (arg === 'done') {
          if (!this.done) { this.done = true; this.emit('done', this.facts); }
          return '200 Thanks.';
        }
        const eq = arg.indexOf('=');
        if (eq > 0) {
          this.#fact(arg.slice(0, eq).trim(), arg.slice(eq + 1).trim());
          this.emit('xrep', arg.slice(0, eq).trim(), arg.slice(eq + 1).trim(), Date.now());
        }
        return '200 Noted.';
      }
      case 'QUIT': return '221 Bye.';
      default: return '200 OK.';
    }
  }

  #fact(k, v) {
    if (this.done) return;
    this.facts[k] = k in this.facts ? `${this.facts[k]} | ${v}` : v;
  }

  #lines(stream, each) {
    let buf = '';
    stream.setEncoding('latin1');
    stream.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        each(line);
      }
      if (buf.length > 65536) buf = '';
    });
  }

  #ftpSession(c) {
    this.connections++;
    this.emit('connection');
    const reply = (s) => c.write(`${s}\r\n`);
    reply('220 vmstream build');
    this.#lines(c, (line) => {
      const r = this.#line(line);
      if (r) reply(r);
      if (r?.startsWith('221')) c.end();
    });
    c.on('error', () => {});
  }

  attachSerial(path) {
    const loop = async () => {
      while (!this.closed) {
        const c = net.connect(path);
        this.serial = c;
        c.on('error', () => {});
        await new Promise((resolve) => {
          c.on('connect', () => this.emit('serial'));
          this.#lines(c, (line) => this.#line(line));
          c.on('close', resolve);
        });
        if (!this.closed) await sleep(1000);
      }
    };
    this.serialLoop = loop();
  }

  wait() {
    return this.done ? Promise.resolve(this.facts) : new Promise((resolve) => this.once('done', resolve));
  }

  async close() {
    this.closed = true;
    this.serial?.destroy();
    await this.serialLoop;
    await new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
    await rm(this.socketPath, { force: true });
  }
}
