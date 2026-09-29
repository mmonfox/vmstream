import { EventEmitter } from 'node:events';

export class CDP extends EventEmitter {
  #out; #nextId = 1; #pending = new Map(); #buf = [];

  constructor(out, input) {
    super();
    this.#out = out;
    this.closed = false;
    input.on('data', (chunk) => this.#onData(chunk));
    const close = () => this.#close(new Error('CDP pipe closed'));
    input.on('end', close);
    input.on('error', close);
    out.on('error', close);
  }

  #onData(chunk) {
    let start = 0;
    for (let i = chunk.indexOf(0); i !== -1; i = chunk.indexOf(0, start)) {
      this.#buf.push(chunk.subarray(start, i));
      const text = Buffer.concat(this.#buf).toString('utf8');
      this.#buf = [];
      start = i + 1;
      let msg;
      try { msg = JSON.parse(text); } catch { continue; }
      if (msg.id !== undefined) {
        const p = this.#pending.get(msg.id);
        if (!p) continue;
        this.#pending.delete(msg.id);
        if (msg.error) p.reject(Object.assign(new Error(`${p.method}: ${msg.error.message}`), { code: msg.error.code }));
        else p.resolve(msg.result);
      } else if (msg.method) {
        this.emit('event', msg);
        this.emit(msg.method, msg.params, msg.sessionId);
      }
    }
    if (start < chunk.length) this.#buf.push(chunk.subarray(start));
  }

  #close(err) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.#pending.values()) p.reject(err);
    this.#pending.clear();
    this.emit('close');
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error('CDP pipe closed'));
    const id = this.#nextId++;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, method });
      this.#out.write(JSON.stringify(msg) + '\0');
    });
  }

  async attachPage({ timeoutMs = 15000 } = {}) {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const { targetInfos } = await this.send('Target.getTargets');
      const page = targetInfos.find((t) => t.type === 'page');
      if (page) {
        const { sessionId } = await this.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
        return sessionId;
      }
      if (Date.now() > until) throw new Error('no page target');
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async evaluate(sessionId, expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.text}`);
    return r.result.value;
  }
}
