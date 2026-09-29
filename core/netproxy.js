import net from 'node:net';
import { Resolver } from 'node:dns/promises';
import { existsSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

export const DNS = Object.freeze({
  'cloudflare-family': ['1.1.1.3', '1.0.0.3'],
  'cleanbrowsing-family': ['185.228.168.168', '185.228.169.168'],
  'adguard-family': ['94.140.14.15', '94.140.15.16'],
  quad9: ['9.9.9.9', '149.112.112.112'],
  cloudflare: ['1.1.1.1', '1.0.0.1'],
});
const PORTS = new Set([80, 443]);
const HEAD_MAX = 16 * 1024;
const MAX_OPEN = 64;

export function publicIp(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((x) => !(x >= 0 && x <= 255))) return false;
  const [a, b] = p;
  return !(a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224);
}

export function allowed(host, list) {
  const h = host.toLowerCase().replace(/\.$/, '');
  return (list ?? []).some((e) => {
    const d = String(e).toLowerCase().trim().replace(/^\*\./, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    return d && (h === d || h.endsWith(`.${d}`));
  });
}

export async function decide(host, port, rules, { resolve = resolveWith } = {}) {
  if (rules.mode !== 'allowlist' && rules.mode !== 'filtered') return { refuse: 'the internet is off here' };
  if (!PORTS.has(port)) return { refuse: `only the web (ports 80 and 443), not ${port}` };
  if (!/^[a-z0-9.-]{1,253}$/i.test(host) || net.isIP(host)) return { refuse: 'by name only' };
  if (rules.mode === 'allowlist' && !allowed(host, rules.allow)) return { refuse: `${host} isn't on the list` };
  const servers = DNS[rules.dns] ?? DNS['cloudflare-family'];
  let ips;
  try {
    ips = await resolve(host, servers);
  } catch (e) {
    return { refuse: e.code === 'ENOTFOUND' || e.code === 'ENODATA' ? `the filter has no ${host}` : `no answer for ${host}` };
  }
  const ip = ips.find(publicIp);
  return ip ? { ip } : { refuse: `the filter blocks ${host}` };
}

async function resolveWith(host, servers) {
  const r = new Resolver({ timeout: 3000, tries: 2 });
  r.setServers(servers);
  return r.resolve4(host);
}

export function sniOf(buf) {
  if (buf.length < 5) return { more: true };
  if (buf[0] !== 0x16 || buf[1] !== 3) return { bad: true };
  const end = 5 + buf.readUInt16BE(3);
  if (buf.length < end) return end > HEAD_MAX ? { bad: true } : { more: true };
  try {
    let i = 5;
    if (buf[i] !== 1) return { bad: true };
    i += 4 + 2 + 32;
    i += 1 + buf[i];
    i += 2 + buf.readUInt16BE(i);
    i += 1 + buf[i];
    const extEnd = Math.min(end, i + 2 + buf.readUInt16BE(i));
    i += 2;
    while (i + 4 <= extEnd) {
      const type = buf.readUInt16BE(i), len = buf.readUInt16BE(i + 2);
      if (type === 0 && len >= 5 && buf[i + 6] === 0) return { sni: buf.toString('latin1', i + 9, i + 9 + buf.readUInt16BE(i + 7)).toLowerCase() };
      i += 4 + len;
    }
    return { sni: null };
  } catch {
    return { bad: true };
  }
}

function parseHead(buf) {
  const end = buf.indexOf('\r\n\r\n');
  if (end < 0) return null;
  const text = buf.toString('latin1', 0, end);
  const [line, ...headers] = text.split('\r\n');
  const [method, target, version] = line.split(' ');
  if (method === 'CONNECT') {
    const m = /^([^:]+):(\d+)$/.exec(target ?? '');
    return m && { method, host: m[1], port: Number(m[2]), rest: buf.subarray(end + 4) };
  }
  let u;
  try { u = new URL(target); } catch { return null; }
  if (u.protocol !== 'http:') return null;
  const kept = headers.filter((h) => !/^(proxy-connection|proxy-authorization|connection|keep-alive):/i.test(h));
  const head = `${method} ${u.pathname}${u.search} ${version}\r\n${kept.join('\r\n')}\r\nConnection: close\r\n\r\n`;
  return { method, host: u.hostname, port: Number(u.port || 80), head: Buffer.from(head, 'latin1'), rest: buf.subarray(end + 4) };
}

export function startProxy({ paths, rules, log = () => {}, resolve, connect = (port, ip) => net.connect(port, ip) }) {
  const servers = new Map();
  const said = new Map();
  const note = (why) => { if (Date.now() - (said.get(why) ?? 0) > 60_000) { said.set(why, Date.now()); log(`internet: ${why}`); } };
  const serve = (sock, server) => {
    if (server.open >= MAX_OPEN) return sock.destroy();
    server.open++;
    sock.on('close', () => { server.open--; });
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    const onData = async (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length > HEAD_MAX) return sock.destroy();
      const req = parseHead(buf);
      if (!req) return;
      sock.off('data', onData);
      sock.pause();
      const refuse = (why) => {
        note(`refused: ${why}`);
        sock.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nvmstream: ${why}\n`);
      };
      const d = req.method === 'CONNECT' && req.port !== 443 ? { refuse: 'a tunnel goes to port 443 only' } : await decide(req.host, req.port, rules(), { resolve });
      if (d.refuse) return refuse(d.refuse);
      if (req.method === 'CONNECT') {
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const got = await new Promise((resolve) => {
          let b = req.rest;
          let seen = sniOf(b);
          if (!seen.more) return resolve([b, seen]);
          const on = (c) => {
            b = Buffer.concat([b, c]);
            seen = sniOf(b);
            if (seen.more) return;
            sock.pause();
            sock.off('data', on);
            resolve([b, seen]);
          };
          sock.on('data', on);
          sock.once('close', () => resolve(null));
          sock.resume();
        });
        if (!got) return;
        const [hello, seen] = got;
        const host = req.host.toLowerCase().replace(/\.$/, '');
        if (seen.bad || seen.sni !== host) {
          note(`refused: a tunnel to ${host} spoke to ${seen.sni ?? 'no name'}`);
          return sock.destroy();
        }
        req.rest = hello;
      }
      const up = connect(req.port, d.ip);
      up.setTimeout(120_000, () => up.destroy());
      up.on('error', () => sock.destroy());
      up.on('connect', () => {
        if (req.method !== 'CONNECT') up.write(req.head);
        if (req.rest.length) up.write(req.rest);
        sock.pipe(up).pipe(sock);
        sock.resume();
      });
      sock.on('close', () => up.destroy());
    };
    sock.on('data', onData);
  };
  const ensure = () => {
    for (const path of paths()) {
      if (servers.has(path) && existsSync(path)) continue;
      if (!existsSync(dirname(path))) continue;
      servers.get(path)?.close();
      try { rmSync(path, { force: true }); } catch {}
      const server = net.createServer((s) => serve(s, server));
      server.open = 0;
      server.on('error', (e) => note(`${path}: ${e.message}`));
      server.listen(path);
      servers.set(path, server);
    }
  };
  ensure();
  const timer = setInterval(ensure, 10_000);
  timer.unref?.();
  return { close() { clearInterval(timer); for (const s of servers.values()) s.close(); servers.clear(); } };
}
