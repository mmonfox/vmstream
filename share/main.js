import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { CatalogueStore, driveSystems, makeView } from './catalogue.js';
import { Cache } from './cache.js';
import { LocalFiles } from './localfiles.js';
import { socketFetcher } from './fetcher.js';
import { Share, APPS_IP, CONTROL_PORT, DATA_PORTS } from './ftp.js';

export function parsePorts(s) {
  const out = [];
  for (const part of s.split(',')) {
    const [a, b = a] = part.split('-').map(Number);
    for (let p = a; p <= b; p++) out.push(p);
  }
  if (!out.length || !out.every((p) => Number.isInteger(p) && p > 0 && p < 65536)) throw new Error(`bad ports: ${s}`);
  return out;
}

export async function start(opts, log = (m) => console.error(`apps-share: ${m}`)) {
  const catalogue = new CatalogueStore(opts.catalogue, { log, dropped: opts.local ? join(opts.local, 'catalogue.json') : null });
  await catalogue.load();
  const local = new LocalFiles(opts.local ?? null, { log });
  const cache = await new Cache({
    dir: opts.cache,
    fetcher: opts.fetch ?? socketFetcher(opts.fetcher),
    settings: () => catalogue.current.settings,
    log,
    local,
  }).init();
  const built = catalogue.current.entries.filter((e) => e.local);
  const good = await local.check(built);
  for (const n of await local.strays(built)) log(`local file ${n}: in no entry, not served`);
  const [controlPort, ...dataPorts] = opts.ports ?? [CONTROL_PORT, ...DATA_PORTS];
  const share = new Share({ catalogue, cache, ip: opts.ip ?? APPS_IP, controlPort, dataPorts, timing: opts.timing, log });
  if (opts.flat !== false) await share.listen(makeView(null), opts.sockets);
  const open = new Set();
  const listenNew = async () => {
    for (const sys of opts.systems ?? driveSystems()) {
      if (open.has(sys)) continue;
      open.add(sys);
      await share.listen(makeView(sys), join(opts.sockets, sys));
    }
  };
  await listenNew();
  const newer = opts.systems ? null : setInterval(() => listenNew().catch((e) => log(`drives: ${e.message}`)), 5000);
  newer?.unref();
  const builtNote = built.length ? ` (${good} of ${built.length} built here match)` : '';
  log(`${catalogue.current.entries.length} entries${builtNote}, cache ${Math.round(cache.usedBytes / 1048576)} MB`);
  return { share, cache, catalogue, local };
}

if (import.meta.main) {
  const { values: v } = parseArgs({
    allowNegative: true,
    options: {
      sockets: { type: 'string' }, cache: { type: 'string' }, fetcher: { type: 'string' }, catalogue: { type: 'string' }, local: { type: 'string' },
      systems: { type: 'string' }, flat: { type: 'boolean', default: true }, ip: { type: 'string' }, ports: { type: 'string' },
    },
  });
  for (const k of ['sockets', 'cache', 'fetcher', 'catalogue']) if (!v[k]) throw new Error(`--${k} is needed`);
  const { share } = await start({
    ...v,
    systems: v.systems?.split(',').filter(Boolean),
    ports: v.ports ? parsePorts(v.ports) : undefined,
  });
  const stop = async () => { await share.close(); process.exit(0); };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
