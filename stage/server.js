import http from 'node:http';
import { readFile, readdir, stat } from 'node:fs/promises';
import { watch } from 'node:fs';
import { dirname, join, resolve, sep, extname } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { upgrade, refuse } from './ws.js';
import { themeCss } from './themes.js';
import { DATA_DIR } from '../config/settings.js';
import { StageState } from './state.js';
import { VncHub, vncSocketPath, bridgeVnc, HUB_RETRY_MS } from './vnc.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PAGE_DIR = join(HERE, 'page');
export const VENDOR_DIR = join(HERE, 'vendor');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
  '.woff': 'font/woff', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8',
};

const sameToken = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

function under(root, rel) {
  let p;
  try { p = decodeURIComponent(rel); } catch { return null; }
  if (p.includes('\0')) return null;
  const full = resolve(root, '.' + (p.startsWith('/') ? p : '/' + p));
  return full === root || full.startsWith(root + sep) ? full : null;
}

async function newestMtime(dir) {
  let max = 0;
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const { mtimeMs } = await stat(join(e.parentPath ?? e.path, e.name));
    if (mtimeMs > max) max = mtimeMs;
  }
  return max;
}

export async function readIcons(dir = join(VENDOR_DIR, 'lucide')) {
  const out = {};
  for (const f of (await readdir(dir)).filter((n) => n.endsWith('.svg')).sort()) {
    const src = await readFile(join(dir, f), 'utf8');
    const m = /<svg[^>]*>([\s\S]*?)<\/svg>/.exec(src);
    if (m) out[f.slice(0, -4)] = m[1].replace(/\s+/g, ' ').replace(/> </g, '><').trim();
  }
  return out;
}

export async function startStage({
  port = 8420, state = new StageState(), handlers = {}, token = randomBytes(18).toString('base64url'),
  socketPath = (vm) => vncSocketPath(vm), watchFiles = true, log = (s) => console.log(s), vncHub = null,
} = {}) {
  let version = Date.now().toString(36);
  let icons = await readIcons();
  const clients = new Set();
  const vncConns = new Set();
  const hubs = new Map();
  const hubFor = (vm) => {
    if (!hubs.has(vm)) hubs.set(vm, new VncHub(() => socketPath(vm), { log, ...vncHub }));
    return hubs.get(vm);
  };
  const sockets = new Set();
  let boundPort = port;
  const extraHosts = (process.env.VMSTREAM_HOSTS ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const hostOk = (host) => {
    const h = String(host ?? '').toLowerCase();
    return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(h) || extraHosts.includes(h) || extraHosts.includes(h.replace(/:\d+$/, ''));
  };
  const originOk = (origin) => { try { const u = new URL(origin); return (u.protocol === 'http:' || u.protocol === 'https:') && hostOk(u.host); } catch { return false; } };

  const unsubscribe = state.subscribe(({ rev, ops }) => {
    const now = Date.now();
    const all = JSON.stringify({ t: 'patch', rev, now, ops });
    const pub = ops.some(([p]) => p[0] === 'console') ? JSON.stringify({ t: 'patch', rev, now, ops: ops.filter(([p]) => p[0] !== 'console') }) : all;
    for (const c of clients) {
      if (c.ws.bufferedAmount > 8 * 1024 * 1024) { c.ws.terminate(); continue; }
      c.ws.send(c.host ? all : pub);
    }
  });

  const server = http.createServer((req, res) => {
    serve(req, res).catch((e) => {
      log(`stage: ${req.url}: ${e.message}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  const NO_KEY = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>vmstream setup</title><style>:root { color-scheme: light dark } body { font: 16px/1.5 system-ui, sans-serif; max-width: 560px; margin: 15vh auto; padding: 0 16px }
code { font: 14px ui-monospace, monospace; padding: 2px 6px; border-radius: 6px; background: rgba(127,127,127,.16) }</style>
<h1 style="font-size: 22px">This link is missing its key, or it's an old one</h1>
<p>vmstream prints the setup link, key and all, when it starts:</p>
<p>With Docker: <code>docker compose logs vmstream | grep setup</code><br>Otherwise: <code>bin/vmstream status</code></p>`;

  async function serve(req, res) {
    if (!hostOk(req.headers.host)) return send(res, 403, 'text/plain', 'wrong host');
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) {
      const origin = req.headers.origin;
      if (origin && !originOk(origin)) return send(res, 403, 'text/plain', 'Forbidden');
      if (!sameToken(url.searchParams.get('t'), token)) return send(res, 403, 'application/json', '{"error":"This setup link is old or wrong."}');
      if (!handlers.api) return send(res, 503, 'application/json', '{"error":"no setup here"}');
      return handlers.api(req, res, url);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain', '');
    const path = url.pathname;
    if (path === '/') return page(res, 'index.html');
    if (path === '/app.html') return page(res, 'app.html');
    if (path === '/host') {
      if (!sameToken(url.searchParams.get('t'), token)) return send(res, 403, 'text/plain', 'This host console link is old or wrong. `bin/vmstream status` prints the current one (it stays the same until the computer restarts).\n');
      return page(res, 'host.html');
    }
    if (path === '/setup') {
      if (!sameToken(url.searchParams.get('t'), token)) return send(res, 403, 'text/html; charset=utf-8', NO_KEY);
      return page(res, 'setup.html');
    }
    if (path === '/icons.json') return send(res, 200, TYPES['.json'], JSON.stringify(icons));
    if (path === '/theme.css') return send(res, 200, 'text/css; charset=utf-8', themeCss());
    const sys = /^\/sys\/([a-z][a-z0-9_-]{0,23})\.png$/.exec(path);
    if (sys) {
      for (const f of ['picture.png', 'base.state.png']) {
        const body = await readFile(join(DATA_DIR, sys[1], f)).catch(() => null);
        if (body) { res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=300', 'X-Content-Type-Options': 'nosniff' }); return res.end(body); }
      }
      return send(res, 404, 'text/plain', '');
    }
    const img = /^\/img\/([a-z0-9_-]+)$/i.exec(path);
    if (img) {
      const it = state.image(img[1]);
      if (!it) return send(res, 404, 'text/plain', '');
      const body = it.data ?? (await readFile(it.path).catch(() => null));
      if (!body) return send(res, 404, 'text/plain', '');
      res.writeHead(200, { 'Content-Type': it.type, 'Cache-Control': 'max-age=86400', 'Content-Length': body.length });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    if (path.startsWith('/vendor/')) return file(res, under(VENDOR_DIR, path.slice('/vendor'.length)));
    const versioned = /^\/v[0-9a-z]+(\/.*)$/.exec(path);
    if (versioned) return file(res, under(PAGE_DIR, versioned[1]));
    return send(res, 404, 'text/plain', 'not found');
  }

  async function page(res, name) {
    const html = (await readFile(join(PAGE_DIR, name), 'utf8')).replaceAll('{{v}}', version);
    send(res, 200, TYPES['.html'], html);
  }

  async function file(res, full) {
    if (!full) return send(res, 404, 'text/plain', '');
    const body = await readFile(full).catch(() => null);
    if (!body) return send(res, 404, 'text/plain', 'not found');
    send(res, 200, TYPES[extname(full)] ?? 'application/octet-stream', body);
  }

  function send(res, status, type, body) {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(body);
  }

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    if (!hostOk(req.headers.host)) return refuse(socket, 403, 'Forbidden');
    const origin = req.headers.origin;
    if (origin && !originOk(origin)) return refuse(socket, 403, 'Forbidden');
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/audio') {
      if (!handlers.audio) return refuse(socket, 404, 'Not Found');
      const ws = upgrade(req, socket, head, { maxPayload: 1024 });
      if (!ws) return;
      return handlers.audio(ws);
    }
    if (url.pathname === '/api/setup/vnc') {
      const path = sameToken(url.searchParams.get('t'), token) ? handlers.setupVnc?.() : null;
      if (!path) return refuse(socket, 403, 'Forbidden');
      const ws = upgrade(req, socket, head, { protocols: ['binary'], maxPayload: 1024 * 1024 });
      if (!ws) return;
      vncConns.add(ws);
      ws.on('close', () => vncConns.delete(ws));
      return bridgeVnc(ws, path);
    }
    const vnc = /^\/vnc\/([1-4])$/.exec(url.pathname);
    if (vnc) {
      const ws = upgrade(req, socket, head, { protocols: ['binary'], maxPayload: 1024 * 1024 });
      if (!ws) return;
      vncConns.add(ws);
      ws.on('close', () => vncConns.delete(ws));
      const hub = vncHub ? hubFor(Number(vnc[1])) : null;
      if (!hub || (hub.failedAt && Date.now() - hub.failedAt < HUB_RETRY_MS)) bridgeVnc(ws, socketPath(Number(vnc[1])));
      else hub.add(ws, { lead: url.searchParams.get('lead') === '1' });
      return;
    }
    if (url.pathname !== '/ws') return refuse(socket, 404, 'Not Found');
    const isHost = url.searchParams.has('t') && sameToken(url.searchParams.get('t'), token);
    if (url.searchParams.has('t') && !isHost) return refuse(socket, 403, 'Forbidden');
    const ws = upgrade(req, socket, head, { maxPayload: 64 * 1024 });
    if (!ws) return;
    const client = { ws, host: isHost, shell: url.searchParams.get('shell') === '1' };
    const snap = state.snapshot({ host: isHost });
    ws.send(JSON.stringify({ t: 'hello', v: version, now: Date.now(), host: isHost }));
    ws.send(JSON.stringify({ t: 'snap', rev: snap.rev, now: Date.now(), state: snap.state }));
    clients.add(client);
    ws.on('close', () => clients.delete(client));
    ws.on('message', (text, binary) => {
      if (binary) return;
      let m;
      try { m = JSON.parse(text); } catch { return; }
      if (m?.t === 'ping') return ws.send(JSON.stringify({ t: 'pong', now: Date.now() }));
      if (m?.t === 'perf' && !isHost) return notePerf(m);
      if (isHost) hostOp(m);
    });
  });

  const perfSaid = new Map();
  const vncSaid = new Map();
  function notePerf(m) {
    const page = String(m.page ?? '').slice(0, 16);
    const again = [Number(m.vnc?.stale) || 0, Number(m.vnc?.quiet) || 0];
    const was = vncSaid.get(page) ?? [0, 0];
    if (again[0] > was[0] || again[1] > was[1]) log(`stage: the ${page} page connected its VNC again: ${again[0]} for a stale picture, ${again[1]} for silence, since it loaded`);
    vncSaid.set(page, again);
    const [fps, over, worst] = [m.fps, m.over, m.worst].map((v) => Math.max(0, Math.round(Number(v) || 0)));
    if (over <= 2 && worst < 100 && perfSaid.has(page)) return;
    if (Date.now() - (perfSaid.get(page) ?? 0) < 60_000) return;
    perfSaid.set(page, Date.now());
    const l = m.long && typeof m.long === 'object' ? m.long : null;
    const why = l ? `; longest ${Math.round(Number(l.ms) || 0)} ms: script ${Math.round(Number(l.js) || 0)}, layout ${Math.round(Number(l.layout) || 0)}, ${String(l.top ?? '').replace(/[^\w .:\-#/]/g, '').slice(0, 120)}` : '';
    const tiles = Array.isArray(m.tiles) ? m.tiles.slice(0, 4).map((v) => Math.max(0, Math.round(Number(v) || 0))) : [];
    const tileSay = tiles.length ? `, its VM pictures ${tiles.join(' and ')} a second` : '';
    log(`stage: the ${page} page drew ${fps} fps over 10 s${tileSay}, ${over} frames late, the worst ${worst} ms${why}`);
  }

  const HOST_OPS = {
    take: (m) => handlers.take?.(vmOf(m)),
    release: (m) => handlers.release?.(vmOf(m)),
    run: (m) => handlers.run?.(vmOf(m), String(m.text ?? '').slice(0, 500)),
    pause: (m) => handlers.pauseChat?.(!!m.on),
    timeout: (m) => handlers.timeOut?.(String(m.name ?? '').slice(0, 40)),
    input: (m) => handlers.input?.(vmOf(m), cleanInput(m.ev)),
    gesture: (m) => { const g = cleanGesture(m.g); if (g) handlers.gesture?.(g); },
    view: (m) => state.view({ ...(('cinema' in m) && { cinema: !!m.cinema }), ...(('brb' in m) && { brb: !!m.brb }) }),
  };
  const warned = new Set();
  function hostOp(m) {
    const op = HOST_OPS[m?.t];
    if (!op) return;
    if (m.t !== 'view' && !handlers[{ take: 'take', release: 'release', run: 'run', pause: 'pauseChat', timeout: 'timeOut', input: 'input', gesture: 'gesture' }[m.t]] && !warned.has(m.t)) {
      warned.add(m.t);
      log(`stage: host console "${m.t}" has no handler`);
    }
    try {
      const r = op(m);
      if (r?.catch) r.catch((e) => log(`stage: host ${m.t}: ${e.message}`));
    } catch (e) {
      log(`stage: host ${m.t}: ${e.message}`);
    }
  }

  const beat = setInterval(() => {
    const now = Date.now();
    for (const c of clients) {
      if (now - c.ws.lastPong > 45_000) c.ws.terminate();
      else c.ws.ping();
    }
  }, 15_000);
  const sweep = setInterval(() => state.sweep(), 1000);
  beat.unref();
  sweep.unref();

  function swap() {
    version = Date.now().toString(36);
    const msg = JSON.stringify({ t: 'swap', v: version });
    for (const c of clients) c.ws.send(msg);
    return version;
  }

  let watcher = null;
  let timer = null;
  let newest = watchFiles ? await newestMtime(PAGE_DIR).catch(() => 0) : 0;
  if (watchFiles) {
    try {
      watcher = watch(PAGE_DIR, { recursive: true }, () => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          newest = Math.max(newest, await newestMtime(PAGE_DIR).catch(() => 0));
          const v = swap();
          log(`stage: page changed, now version ${v}`);
        }, 200);
      });
      const iconWatch = watch(join(VENDOR_DIR, 'lucide'), async () => { icons = await readIcons().catch(() => icons); });
      const poll = setInterval(async () => {
        const now = await newestMtime(PAGE_DIR).catch(() => newest);
        if (now <= newest) return;
        newest = now;
        clearTimeout(timer);
        const v = swap();
        log(`stage: page changed, now version ${v}`);
      }, 2000);
      poll.unref?.();
      watcher.on('close', () => { iconWatch.close(); clearInterval(poll); });
    } catch (e) {
      log(`stage: not watching page files: ${e.message}`);
    }
  }

  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, process.env.VMSTREAM_BIND || '127.0.0.1', ok);
  });
  boundPort = server.address().port;
  const url = `http://127.0.0.1:${boundPort}/`;

  return {
    state, token, url, port: boundPort,
    hostUrl: `${url}host?t=${token}`,
    get version() { return version; },
    swap,
    clients: () => clients.size,
    streamPages: () => [...clients].filter((c) => c.shell).length,
    moveVnc() {
      for (const hub of hubs.values()) hub.close(1012, 'moved');
      for (const ws of vncConns) ws.close(1012, 'moved');
    },
    close({ graceMs = 500 } = {}) {
      clearInterval(beat);
      clearInterval(sweep);
      clearTimeout(timer);
      watcher?.close();
      unsubscribe();
      for (const hub of hubs.values()) hub.close(1001, 'stage closing');
      for (const ws of [...[...clients].map((c) => c.ws), ...vncConns]) ws.close(1001, 'stage closing');
      const closed = new Promise((ok) => server.close(() => ok()));
      server.closeIdleConnections();
      const force = setTimeout(() => { for (const sock of sockets) sock.destroy(); }, graceMs);
      return closed.finally(() => clearTimeout(force));
    },
  };
}

function vmOf(m) {
  return m?.vm === 2 ? 2 : 1;
}

function cleanGesture(g) {
  if (!g || typeof g !== 'object') return null;
  const kinds = ['click', 'dclick', 'rclick', 'drag', 'hold', 'scroll', 'hover'];
  if (!kinds.includes(g.kind)) return null;
  const f = (v) => Math.max(0, Math.min(1, Number(v) || 0));
  const out = { kind: g.kind, x: f(g.x), y: f(g.y) };
  if (g.kind === 'drag') {
    Object.assign(out, { x2: f(g.x2), y2: f(g.y2), ms: Math.max(0, Math.min(10_000, Math.round(Number(g.ms) || 0))) });
    if (Array.isArray(g.path)) out.path = g.path.slice(0, 64).map((p) => [f(p?.[0]), f(p?.[1])]);
  }
  if (g.kind === 'hold') out.ms = Math.max(0, Math.min(10_000, Math.round(Number(g.ms) || 0)));
  if (g.kind === 'scroll') out.n = Math.max(-20, Math.min(20, Math.trunc(Number(g.n) || 0)));
  return out;
}

function cleanInput(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const n = (v) => Math.max(0, Math.min(8192, Math.round(Number(v) || 0)));
  switch (ev.type) {
    case 'move': return { type: 'move', x: n(ev.x), y: n(ev.y) };
    case 'button': return { type: 'button', button: ['left', 'right', 'middle'].includes(ev.button) ? ev.button : 'left', down: !!ev.down, x: n(ev.x), y: n(ev.y) };
    case 'wheel': return { type: 'wheel', n: Math.max(-20, Math.min(20, Math.round(Number(ev.n) || 0))) };
    case 'key': return { type: 'key', code: String(ev.code ?? '').slice(0, 32), down: !!ev.down };
    default: return null;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const portArg = args.indexOf('--port');
  const port = portArg >= 0 ? Number(args[portArg + 1]) : Number(process.env.STAGE_PORT ?? 8420);
  let demo = null;
  const state = new StageState();
  if (args.includes('--demo')) demo = await (await import('./demo.js')).setupDemo(state);
  const stage = await startStage({ port, state, ...(demo && { handlers: demo.handlers, socketPath: demo.socketPath }) });
  console.log(`stage:        ${stage.url}`);
  console.log(`host console: ${stage.hostUrl}`);
  if (demo) {
    demo.start();
    console.log('demo: the bot is running a scripted chat, with fake guests');
  }
  const stop = () => Promise.all([stage.close(), demo?.close()]).then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
