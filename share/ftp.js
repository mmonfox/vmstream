import net from 'node:net';
import { mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { treeFor, resolve, listing, stripListOptions, lsLine, mlsdLine, facts, mdtm } from './vfs.js';
import { FetchError } from './cache.js';

export const APPS_IP = '10.0.2.100';
export const CONTROL_PORT = 21;
export const DATA_PORTS = Object.freeze(Array.from({ length: 10 }, (_, i) => 30000 + i));

const MAX_LINE = 1024;
const MAX_QUEUED = 16;
const MiB = 1024 * 1024;
export const TIMING = Object.freeze({ quietMs: 5000, progressMs: 3000, dataWaitMs: 30_000, pasvMs: 60_000, lingerMs: 10_000 });

const WRITE = new Set(['STOR', 'STOU', 'APPE', 'DELE', 'MKD', 'XMKD', 'RMD', 'XRMD', 'RNFR', 'RNTO', 'ALLO', 'MFMT', 'MFCT', 'MFF', 'SMNT', 'CHMOD']);
const ACTIVE = new Set(['PORT', 'EPRT', 'LPRT']);
const OFF = new Set(['SITE', 'ACCT', 'REIN', 'STAT', 'AUTH', 'PBSZ', 'PROT', 'CCC', 'ADAT', 'HOST', 'CLNT', 'LPSV', 'AVBL', 'HASH', 'XCRC', 'XMD5', 'XSHA1', 'LANG']);
const BEFORE_LOGIN = new Set(['USER', 'PASS', 'QUIT', 'FEAT', 'SYST', 'NOOP', 'OPTS', 'HELP']);
const ABORTED = 'ABOR DONE';

const FEATURES = ['EPSV', 'MDTM', 'MLST type*;size*;modify*;perm*;', 'REST STREAM', 'SIZE', 'TVFS', 'UTF8'];
const HELP = 'USER PASS SYST FEAT OPTS PWD XPWD CWD XCWD CDUP XCUP TYPE MODE STRU PASV EPSV LIST NLST MLSD MLST SIZE MDTM REST RETR ABOR NOOP HELP QUIT';

class NoDataConnection extends Error {}

class PortPool {
  #owner = new Map();
  #next = 0;
  constructor(ports) { this.ports = ports; }

  reserve(passive) {
    for (let i = 0; i < this.ports.length; i++) {
      const k = (this.#next + i) % this.ports.length;
      const port = this.ports[k];
      if (!this.#owner.has(port)) {
        this.#owner.set(port, passive);
        this.#next = (k + 1) % this.ports.length;
        return port;
      }
    }
    return null;
  }

  take(port) {
    const p = this.#owner.get(port);
    this.#owner.delete(port);
    return p ?? null;
  }

  release(port, passive) {
    if (this.#owner.get(port) === passive) this.#owner.delete(port);
  }
}

class Passive {
  #waiter = null;
  constructor(pool, timing) {
    this.pool = pool;
    this.timing = timing;
    this.socket = null;
    this.closed = false;
    this.port = pool.reserve(this);
    this.expiry = setTimeout(() => this.close(), timing.pasvMs);
    this.expiry.unref?.();
  }

  attach(sock) {
    sock.on('error', () => {});
    if (this.closed || this.socket) return sock.destroy();
    this.socket = sock;
    this.#waiter?.(sock);
  }

  hold() { clearTimeout(this.expiry); }

  connection(ms, signal) {
    if (this.socket) return Promise.resolve(this.socket);
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const fail = (e) => { clearTimeout(timer); this.#waiter = null; reject(e); };
      const timer = setTimeout(() => fail(new NoDataConnection()), ms);
      signal?.addEventListener('abort', () => fail(signal.reason), { once: true });
      this.#waiter = (sock) => { clearTimeout(timer); this.#waiter = null; resolve(sock); };
    });
  }

  close({ linger = false } = {}) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.expiry);
    this.pool.release(this.port, this);
    const s = this.socket;
    if (!s || s.destroyed) return;
    if (linger) setTimeout(() => s.destroy(), this.timing.lingerMs).unref?.();
    else s.destroy();
  }
}

const mb = (n) => (n / MiB).toFixed(1);

function refusalReply(e, name) {
  switch (e?.code) {
    case 'mismatch': return [550, `${name} did not match the list, stopped.`];
    case 'upstream': return [451, `Could not fetch ${name}, try again later.`];
    case 'busy': return [450, 'Too many new downloads, try again later.'];
    case 'later': return [450, `${name} is still downloading, open it again in a moment.`];
    case 'space': return [452, `No room to keep ${name}, try again later.`];
    default: return [426, 'Transfer aborted.'];
  }
}

class Session {
  constructor(share, view, sock) {
    Object.assign(this, { share, view, sock });
    this.user = null;
    this.loggedIn = false;
    this.cwd = '/';
    this.type = 'A';
    this.rest = 0;
    this.passive = null;
    this.transfer = null;
    this.queue = [];
    this.busy = false;
    this.open = null;
    this.closed = false;
    this.buf = '';
    sock.on('data', (d) => this.#onData(d));
    sock.on('error', () => {});
    sock.on('close', () => this.#cleanup());
    this.#armIdle();
    this.reply(220, 'Apps drive, read-only.');
  }

  #write(line) {
    if (!this.sock.destroyed && this.sock.writable) this.sock.write(`${line}\r\n`, 'latin1');
  }

  reply(code, text) {
    const lines = String(text).split('\n');
    if (lines.length === 1) return this.#write(`${code} ${lines[0]}`);
    this.#write(`${code}-${lines[0]}`);
    for (const l of lines.slice(1, -1)) this.#write(` ${l}`);
    this.#write(`${code} ${lines.at(-1)}`);
  }

  begin(code, text) { this.#write(`${code}-${text}`); this.open = code; }
  more(text) { if (this.open) this.#write(` ${text}`); }
  end(text) { if (this.open) { this.#write(`${this.open} ${text}`); this.open = null; } }

  #onData(d) {
    if (this.closed) return;
    this.buf += d.toString('latin1');
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const raw = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (raw.length > MAX_LINE) return this.#kill(500, 'Line too long.');
      this.#line(raw.replace(/\r$/, ''));
      if (this.closed) return;
    }
    if (this.buf.length > MAX_LINE) this.#kill(500, 'Line too long.');
  }

  #line(raw) {
    this.#armIdle();
    const line = raw.replace(/\xff\xff|\xff[\xfb-\xfe][\s\S]?|\xff[\xf0-\xfa]/g, (m) => (m === '\xff\xff' ? '\xff' : ''));
    const sp = line.indexOf(' ');
    const cmd = (sp < 0 ? line : line.slice(0, sp)).trim().toUpperCase();
    const arg = sp < 0 ? '' : line.slice(sp + 1).trim();
    if (!cmd) return;
    if ((cmd === 'ABOR' || cmd === 'QUIT') && this.transfer) {
      this.transfer.abort(new FetchError('aborted', cmd));
      this.queue.unshift({ cmd: cmd === 'ABOR' ? ABORTED : 'QUIT', arg: '' });
      return;
    }
    if (this.queue.length >= MAX_QUEUED) return this.#kill(421, 'Too many commands at once.');
    this.queue.push({ cmd, arg });
    this.#pump();
  }

  async #pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length && !this.closed) {
        const { cmd, arg } = this.queue.shift();
        try {
          await this.#dispatch(cmd, arg);
        } catch (e) {
          this.share.log(`${this.view.name}: ${JSON.stringify(cmd)} failed: ${e.stack ?? e}`);
          this.end('Stopped.');
          this.reply(451, 'Local error.');
        }
      }
    } finally {
      this.busy = false;
    }
  }

  #armIdle() {
    clearTimeout(this.idle);
    const ms = this.share.settings().idleS * 1000;
    this.idle = setTimeout(() => {
      if (this.transfer) return this.#armIdle();
      this.#kill(421, 'Idle too long, goodbye.');
    }, ms);
    this.idle.unref?.();
  }

  #kill(code, text) {
    if (this.closed) return;
    this.reply(code, text);
    this.closed = true;
    this.sock.end();
    setTimeout(() => this.sock.destroy(), 2000).unref?.();
  }

  #cleanup() {
    this.closed = true;
    clearTimeout(this.idle);
    this.transfer?.abort(new FetchError('aborted', 'hung up'));
    this.passive?.close();
    this.passive = null;
  }

  async #dispatch(cmd, arg) {
    if (cmd === ABORTED) return this.reply(226, 'Abort successful.');
    if (WRITE.has(cmd)) return this.reply(550, 'The Apps drive is read-only.');
    if (ACTIVE.has(cmd)) return this.reply(502, 'Active mode is off, use PASV.');
    if (OFF.has(cmd)) return this.reply(502, 'Not available here.');
    const h = Object.hasOwn(this.#handlers, cmd) ? this.#handlers[cmd] : null;
    if (!h) return this.reply(500, 'Unknown command.');
    if (!this.loggedIn && !BEFORE_LOGIN.has(cmd)) return this.reply(530, 'Log in as anonymous first.');
    return h.call(this, arg);
  }

  async #tree() {
    return treeFor(await this.share.catalogue.get(), this.view);
  }

  #takePassive() {
    const p = this.passive;
    this.passive = null;
    if (!p || p.closed) return null;
    p.hold();
    return p;
  }

  #pasv(extended) {
    this.passive?.close();
    const p = new Passive(this.view.pool, this.share.timing);
    if (p.port === null) {
      p.close();
      this.passive = null;
      return this.reply(425, 'No free data port, try again.');
    }
    this.passive = p;
    if (extended) return this.reply(229, `Entering Extended Passive Mode (|||${p.port}|)`);
    const ip = this.share.ip.split('.').join(',');
    this.reply(227, `Entering Passive Mode (${ip},${p.port >> 8},${p.port & 255}).`);
  }

  async #send(passive, source, signal) {
    const sock = await passive.connection(this.share.timing.dataWaitMs, signal);
    await pipeline(source(), sock, { signal });
    passive.close({ linger: true });
    this.reply(226, 'Transfer complete.');
  }

  async #waitFor(job, ms, signal) {
    const timeout = AbortSignal.timeout(Math.max(0, ms));
    try {
      return await this.share.cache.wait(job, { signal: AbortSignal.any([signal, timeout]) });
    } catch (e) {
      if (timeout.aborted && !signal.aborted) return null;
      throw e;
    }
  }

  #fitsIn(entry, ms) {
    const p = this.share.cache.progress(entry);
    if (!p || p.state !== 'fetching' || !p.received) return true;
    const rate = p.received / Math.max(1, Date.now() - p.startedAt);
    return (p.total - p.received) / rate * 1.25 < ms;
  }

  async #list(kind, arg) {
    const tree = await this.#tree();
    const path = kind === 'MLSD' ? arg : stripListOptions(arg);
    const r = path ? resolve(tree, this.cwd, path) : null;
    const nodes = listing(tree, this.cwd, path);
    const passive = this.#takePassive();
    if (!passive) return this.reply(425, 'Use PASV or EPSV first.');
    if (!nodes) { passive.close(); return this.reply(550, 'No such file or folder.'); }
    if (kind === 'MLSD' && r?.node.type === 'file') { passive.close(); return this.reply(501, 'Not a folder.'); }
    const fmt = kind === 'LIST' ? lsLine : kind === 'NLST' ? (n) => n.name : mlsdLine;
    const text = nodes.map((n) => `${fmt(n)}\r\n`).join('');
    const ac = new AbortController();
    this.transfer = ac;
    try {
      this.reply(150, 'Here comes the listing.');
      await this.#send(passive, () => Readable.from([Buffer.from(text, 'latin1')]), ac.signal);
    } catch (e) {
      passive.close();
      if (e instanceof NoDataConnection) this.reply(425, "Can't open data connection.");
      else this.reply(426, 'Transfer aborted.');
    } finally {
      this.transfer = null;
    }
  }

  async #retr(arg) {
    const offset = this.rest;
    this.rest = 0;
    const tree = await this.#tree();
    const r = arg ? resolve(tree, this.cwd, arg) : null;
    const passive = this.#takePassive();
    if (!passive) return this.reply(425, 'Use PASV or EPSV first.');
    if (!r || r.node.type !== 'file') { passive.close(); return this.reply(550, 'No such file.'); }
    const { entry } = r.node;
    const name = entry.filename;
    if (offset > entry.size) { passive.close(); return this.reply(554, 'Restart point is past the end of the file.'); }
    const { cache } = this.share;
    const ac = new AbortController();
    this.transfer = ac;
    let fh = null, tick = null;
    try {
      fh = await cache.lookup(entry);
      if (!fh) {
        let job;
        try {
          job = cache.fetch(entry, { admit: () => this.share.admitFetch(this.view) });
        } catch (e) {
          passive.close();
          return this.reply(...refusalReply(e, name));
        }
        const t0 = Date.now();
        const { quietMs, progressMs } = this.share.timing;
        const waitMs = this.share.settings().waitS * 1000;
        fh = await this.#waitFor(job, Math.min(quietMs, waitMs), ac.signal);
        if (!fh) {
          if (!this.#fitsIn(entry, waitMs - (Date.now() - t0))) throw new FetchError('later', 'too slow to wait for');
          this.begin(150, `Fetching ${name} from ${entry.host}`);
          tick = setInterval(() => {
            const p = cache.progress(entry);
            this.more(!p || p.state === 'queued' ? 'Waiting for another download to finish' : `${mb(p.received)} of ${mb(p.total)} MB`);
          }, progressMs);
          fh = await this.#waitFor(job, waitMs - (Date.now() - t0), ac.signal);
          if (!fh) throw new FetchError('later', 'still downloading');
        }
        clearInterval(tick);
        const ready = `Checked against the list, sending ${name} (${entry.size} bytes).`;
        if (this.open) this.end(ready);
        else this.reply(150, ready);
      } else {
        this.reply(150, `Opening BINARY mode data connection for ${name} (${entry.size} bytes).`);
      }
      await this.#send(passive, () => {
        const stream = fh.createReadStream({ start: offset });
        fh = null;
        return stream;
      }, ac.signal);
    } catch (e) {
      clearInterval(tick);
      this.end(e?.code === 'later' ? 'Still downloading.' : 'Stopped.');
      passive.close();
      if (e instanceof NoDataConnection) this.reply(425, "Can't open data connection.");
      else this.reply(...refusalReply(e instanceof FetchError ? e : null, name));
    } finally {
      await fh?.close().catch(() => {});
      this.transfer = null;
    }
  }

  #handlers = {
    USER(arg) {
      this.loggedIn = false;
      if (!arg) return this.reply(501, 'Send USER anonymous.');
      if (!['anonymous', 'ftp'].includes(arg.toLowerCase())) { this.user = null; return this.reply(530, 'Only anonymous login.'); }
      this.user = 'anonymous';
      this.reply(331, 'Anonymous login ok, send any password.');
    },
    PASS() {
      if (this.loggedIn) return this.reply(230, 'Already logged in.');
      if (!this.user) return this.reply(503, 'Send USER first.');
      this.loggedIn = true;
      this.reply(230, 'Logged in, read-only.');
    },
    SYST() { this.reply(215, 'UNIX Type: L8'); },
    FEAT() { this.reply(211, ['Features:', ...FEATURES, 'End'].join('\n')); },
    OPTS(arg) {
      const a = arg.toUpperCase();
      if (/^UTF-?8( (ON|OFF))?$/.test(a)) return this.reply(200, 'UTF8 set to on.');
      if (/^MLST( |$)/.test(a)) return this.reply(200, 'MLST OPTS type;size;modify;perm;');
      this.reply(501, 'Option not understood.');
    },
    HELP() { this.reply(214, `The following commands are recognized.\n${HELP}\nHelp OK.`); },
    NOOP() { this.reply(200, 'NOOP ok.'); },
    PWD() { this.reply(257, `"${this.cwd}" is the current directory.`); },
    XPWD() { this.reply(257, `"${this.cwd}" is the current directory.`); },
    async CWD(arg) {
      if (!arg) return this.reply(501, 'Which folder?');
      const r = resolve(await this.#tree(), this.cwd, arg);
      if (!r || r.node.type !== 'dir') return this.reply(550, 'No such folder.');
      this.cwd = r.path;
      this.reply(250, 'Folder changed.');
    },
    XCWD(arg) { return this.#handlers.CWD.call(this, arg); },
    CDUP() { return this.#handlers.CWD.call(this, '..'); },
    XCUP() { return this.#handlers.CWD.call(this, '..'); },
    TYPE(arg) {
      const a = arg.toUpperCase().replace(/\s+/g, ' ');
      if (a === 'A' || a === 'A N') { this.type = 'A'; return this.reply(200, 'Switching to ASCII mode.'); }
      if (a === 'I' || a === 'L 8' || a === 'L8') { this.type = 'I'; return this.reply(200, 'Switching to Binary mode.'); }
      this.reply(a ? 504 : 501, 'Only TYPE A and I.');
    },
    MODE(arg) { this.reply(arg.toUpperCase() === 'S' ? 200 : 504, arg.toUpperCase() === 'S' ? 'Mode set to S.' : 'Only MODE S.'); },
    STRU(arg) { this.reply(arg.toUpperCase() === 'F' ? 200 : 504, arg.toUpperCase() === 'F' ? 'Structure set to F.' : 'Only STRU F.'); },
    PASV() { this.#pasv(false); },
    EPSV(arg) {
      const a = arg.toUpperCase();
      if (a === 'ALL') return this.reply(200, 'EPSV ALL ok.');
      if (a === '' || a === '1') return this.#pasv(true);
      this.reply(a === '2' ? 522 : 501, 'Only IPv4, use (1).');
    },
    LIST(arg) { return this.#list('LIST', arg); },
    NLST(arg) { return this.#list('NLST', arg); },
    MLSD(arg) { return this.#list('MLSD', arg); },
    async MLST(arg) {
      const r = resolve(await this.#tree(), this.cwd, arg || '.');
      if (!r) return this.reply(550, 'No such file or folder.');
      this.reply(250, `Listing ${r.path}\n${facts(r.node)} ${r.path}\nEnd`);
    },
    async SIZE(arg) {
      const r = arg ? resolve(await this.#tree(), this.cwd, arg) : null;
      if (!r || r.node.type !== 'file') return this.reply(550, 'No such file.');
      this.reply(213, String(r.node.size));
    },
    async MDTM(arg) {
      const r = arg ? resolve(await this.#tree(), this.cwd, arg) : null;
      if (!r || r.node.type !== 'file') return this.reply(550, 'No such file.');
      this.reply(213, mdtm(r.node.date));
    },
    REST(arg) {
      if (!/^\d{1,15}$/.test(arg)) return this.reply(501, 'REST needs a byte offset.');
      this.rest = Number(arg);
      this.reply(350, `Restarting at ${this.rest}. Send RETR.`);
    },
    RETR(arg) { return this.#retr(arg); },
    ABOR() {
      this.passive?.close();
      this.passive = null;
      this.reply(225, 'No transfer to abort.');
    },
    QUIT() {
      this.reply(221, 'Goodbye.');
      this.closed = true;
      this.sock.end();
    },
  };
}

export class Share {
  constructor({ catalogue, cache, ip = APPS_IP, controlPort = CONTROL_PORT, dataPorts = DATA_PORTS, timing = {}, log = () => {} }) {
    Object.assign(this, { catalogue, cache, ip, controlPort, dataPorts, log });
    this.timing = { ...TIMING, ...timing };
    this.views = [];
    this.servers = [];
  }

  settings() { return this.catalogue.current.settings; }

  #recent(v) {
    const now = Date.now();
    v.fetches = v.fetches.filter((t) => now - t < 3_600_000);
    return v.fetches;
  }

  canFetch(v) { return this.#recent(v).length < this.settings().fetchesPerHour; }

  admitFetch(v) {
    if (!this.canFetch(v)) return false;
    v.fetches.push(Date.now());
    return true;
  }

  async #listen(path, opts, onConn) {
    await unlink(path).catch(() => {});
    const server = net.createServer(opts, onConn);
    await new Promise((res, rej) => server.once('error', rej).listen(path, res));
    this.servers.push(server);
    return server;
  }

  async listen(view, dir) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const v = { ...view, dir, pool: new PortPool(this.dataPorts), sessions: new Set(), fetches: [] };
    this.views.push(v);
    await this.#listen(join(dir, `${this.controlPort}.sock`), {}, (sock) => {
      sock.on('error', () => {});
      if (v.sessions.size >= this.settings().sessionsPerSystem) return sock.end('421 Too many connections, try again later.\r\n');
      const s = new Session(this, v, sock);
      v.sessions.add(s);
      sock.on('close', () => v.sessions.delete(s));
    });
    for (const port of this.dataPorts) {
      await this.#listen(join(dir, `${port}.sock`), { allowHalfOpen: true }, (sock) => {
        const p = v.pool.take(port);
        if (p) p.attach(sock);
        else { sock.on('error', () => {}); sock.destroy(); }
      });
    }
    this.log(`${v.name}: listening in ${dir}`);
    return v;
  }

  async close() {
    for (const v of this.views) for (const s of v.sessions) s.sock.destroy();
    await Promise.all(this.servers.map((s) => new Promise((r) => s.close(r))));
  }
}
