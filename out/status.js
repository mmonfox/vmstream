import http from 'node:http';
import { rmSync, chmodSync } from 'node:fs';

const n = (v, d = 0) => (v === null || v === undefined || Number.isNaN(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

export function kbpsOf(s) {
  const m = /([\d.]+)\s*kbits\/s/.exec(String(s ?? ''));
  return m ? Math.round(Number(m[1])) : null;
}

export function assemble({ cfg, version, configError, renderer, relay, relaySnap, encoders, destinations, previews, pathKbps = {} }) {
  const paths = relaySnap?.paths ?? {};
  const readers = relaySnap?.readers ?? {};
  const profiles = {};
  for (const [name, p] of Object.entries(cfg.profiles)) {
    const e = encoders.get(name);
    const s = e?.snapshot();
    profiles[name] = {
      running: !!e,
      source: p.from ? `scaled from ${p.from}` : 'renderer',
      size: `${p.width}x${p.height}@${p.fps}`, codec: p.codec, bitrate: p.bitrate,
      state: s ? (paths[name]?.online ? 'live' : s.state) : 'off',
      fps: n(s?.fps, 1), kbps: s?.kbps ?? pathKbps[name] ?? null, speed: s?.speed ?? null,
      restarts: s?.restarts ?? 0, lastError: s?.lastError ?? null, cpuPct: s?.cpuPct ?? null,
      relay: paths[name] ? { online: paths[name].online, readers: paths[name].readers, tracks: paths[name].tracks } : null,
      preview: previews(name),
    };
  }
  const dests = destinations.snapshot();
  for (const [name, d] of Object.entries(dests)) {
    const r = readers[`dest:${name}`];
    d.relayDiscardedPackets = r?.discardedPackets ?? null;
    d.up = d.state === 'live';
  }
  return {
    at: Date.now(),
    configVersion: version,
    configError: configError ?? null,
    renderer: renderer.snapshot(),
    relay: { state: relay.proc.state, up: !!relaySnap?.up, ports: relay.ports, restarts: relay.proc.restarts, lastError: relay.proc.lastError, cpuPct: relay.proc.cpuPct() },
    profiles,
    destinations: dests,
  };
}

export async function serveStatus(socketPath, { status, reloadStage }) {
  rmSync(socketPath, { force: true });
  const server = http.createServer(async (req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === 'GET' && req.url === '/status') return send(200, await status());
      if (req.method === 'POST' && req.url === '/stage/reload') { await reloadStage(); return send(200, { ok: true }); }
      send(404, { error: 'GET /status or POST /stage/reload' });
    } catch (e) {
      send(500, { error: e.message });
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  chmodSync(socketPath, 0o600);
  return () => new Promise((r) => server.close(() => { rmSync(socketPath, { force: true }); r(); }));
}

export function fetchStatus(socketPath, path = '/status', method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path, method, timeout: 3000 }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { s += d; });
      res.on('end', () => { try { resolve(JSON.parse(s)); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('status timed out')));
    req.on('error', reject);
    req.end();
  });
}
