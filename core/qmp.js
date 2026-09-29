import { connect } from 'node:net';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

export class QMP extends EventEmitter {
  #sock = null;
  #buf = '';
  #waiting = [];
  #chain = Promise.resolve();

  async connect(path, timeoutMs = 10000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      try {
        await this.#open(path);
        break;
      } catch (e) {
        if (Date.now() > end || !['ENOENT', 'ECONNREFUSED'].includes(e.code)) throw e;
        await sleep(100);
      }
    }
    await this.execute('qmp_capabilities');
  }

  #open(path) {
    return new Promise((resolve, reject) => {
      const s = connect(path);
      let greeted = false;
      s.setEncoding('utf8');
      s.once('error', reject);
      s.on('data', (chunk) => {
        this.#buf += chunk;
        let i;
        while ((i = this.#buf.indexOf('\n')) >= 0) {
          const line = this.#buf.slice(0, i).trim();
          this.#buf = this.#buf.slice(i + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.QMP && !greeted) { greeted = true; this.#sock = s; s.off('error', reject); s.on('error', (e) => { if (this.listenerCount('error')) this.emit('error', e); }); resolve(); }
          else if (msg.event) this.emit('event', msg);
          else this.#waiting.shift()?.(msg);
        }
      });
      s.on('close', () => { this.#sock = null; for (const w of this.#waiting.splice(0)) w({ error: { class: 'Closed', desc: 'QMP socket closed' } }); this.emit('close'); });
    });
  }

  execute(command, args) {
    const run = async () => {
      if (!this.#sock) throw new Error('QMP not connected');
      const reply = new Promise((r) => this.#waiting.push(r));
      this.#sock.write(JSON.stringify(args ? { execute: command, arguments: args } : { execute: command }) + '\n');
      const msg = await reply;
      if (msg.error) throw Object.assign(new Error(`${command}: ${msg.error.desc}`), { qmpClass: msg.error.class });
      return msg.return;
    };
    const p = this.#chain.then(run, run);
    this.#chain = p.catch(() => {});
    return p;
  }

  close() { this.#sock?.end(); }
}
