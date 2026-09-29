#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { parseArgs } from 'node:util';

export async function check(path, algo, want) {
  const h = createHash(algo);
  for await (const chunk of createReadStream(path)) h.update(chunk);
  const got = h.digest('hex');
  if (got !== want) throw new Error(`${path}: ${algo} ${got}, expected ${want}`);
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { apk: { type: 'string' }, 'apk-sha256': { type: 'string' }, from: { type: 'string' } } });
  const os = positionals[0];
  const t0 = Date.now();
  const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s] ${m}`);
  let result;
  if (os === 'templeos') {
    result = await (await import('./templeos.js')).build({ log, check });
  } else if (os === 'tinycore') {
    result = await (await import('./tinycore.js')).build({ log, check });
  } else if (os === 'ubuntu') {
    result = await (await import('./ubuntu.js')).build({ log, check, from: values.from });
  } else if (os === 'android') {
    result = await (await import('./android.js')).build({ log, check, apk: values.apk, apkSha256: values['apk-sha256'] });
  } else {
    console.error('usage: build.mjs templeos | tinycore | ubuntu | android [--apk PATH --apk-sha256 HEX]   (Windows: images/windows/build.mjs)');
    process.exit(2);
  }
  log(`done: ${JSON.stringify(result)}`);
}
